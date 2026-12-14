/**
 * Core auto-follow engine for Botmux Chat Follower plugin (v0.2.1).
 *
 * Guarantees:
 * 1. Baseline-first: first run seeds all pre-existing chats as `baseline` and never
 *    retroactively invites any bot into historical groups.
 * 2. Multi-bot rule routing: route different new groups to different bots by chat name,
 *    mode, external flag, and ID filters (with full v0.1.0 single-bot compatibility).
 *    Multiple rules targeting the same `botAppId` use OR-semantics (any matching rule
 *    invites that bot once). Global `excludeChatIds` & `excludeNamePatterns` act as a
 *    universal safety denylist across all rules.
 * 3. Permanent vs retryable failure handling: terminal outcomes (external, filtered,
 *    unsupported, pending-approval, permission-denied, invalid bot) are recorded once per
 *    `(chatId, botAppId)`. Transient failures (429 rate limits, 5xx, timeouts, network
 *    hiccups, concurrent op 232019) enter bounded exponential backoff before promoting to
 *    terminal skip, and operators can clear any non-baseline record via `chat-follower:retry`.
 * 4. Bounded blast radius: `maxInvitesPerPoll` caps total `inviteBot` attempts per poll
 *    (including failed attempts), caches `listChatBots(chatId)` once per chat per poll,
 *    persists a pagination cursor across polls to avoid fixed-window starvation, and
 *    supports non-destructive `dryRun`.
 * 5. Throttled auth alert: optionally DMs `ownerOpenId` at most once per cooldown window
 *    when user-scoped `lark-cli` auth expires.
 */
import { APP_ID_RE, resolveEffectiveRules } from "./config.js";
import { LarkAuthError } from "./lark-cli.js";

const DEFAULT_MAX_TRANSIENT_RETRIES = 3;
const DEFAULT_RETRY_BACKOFF_SECONDS = [60, 300, 900];

const PERMANENT_ERROR_CODES = new Set([
  "403",
  "404",
  "230002",
  "232002",
  "232003",
  "232004",
  "232011",
  "232025",
]);

const PERMANENT_ERROR_RE =
  /\b(forbidden|permission|no permission|not in chat|chat not found|dissolved|disbanded|invalid_id|not_existed|member limit|exceed(?:ed)? limit|external chat|bot not installed)\b/i;

const TRANSIENT_ERROR_CODES = new Set([
  "429",
  "500",
  "502",
  "503",
  "504",
  "232019",
  "99991400",
]);

const TRANSIENT_ERROR_RE =
  /\b(429|500|502|503|504|99991400|232019|rate[- ]?limit|too many requests|temporar(?:y|ily)|unavailable|timeout|timed out|lark_cli_timeout|econnreset|econnrefused|etimedout|enotfound|eai_again|socket|network|internal error|server error|busy|concurrent)\b/i;

export function isTransientInviteFailure(res) {
  const code = String(res?.errorCode || "").trim();
  const message = String(res?.errorMessage || "");
  if (TRANSIENT_ERROR_CODES.has(code) || TRANSIENT_ERROR_RE.test(`${code} ${message}`)) {
    return true;
  }
  if (PERMANENT_ERROR_CODES.has(code) || PERMANENT_ERROR_RE.test(message)) {
    return false;
  }
  // Unknown non-permission failures are bounded-retryable up to maxTransientRetries.
  return true;
}

export function isTransientMembersError(err) {
  const text = `${err?.code || ""} ${err?.name || ""} ${err?.message || err || ""}`;
  if (TRANSIENT_ERROR_RE.test(text)) {
    return true;
  }
  if (PERMANENT_ERROR_RE.test(text)) {
    return false;
  }
  return true;
}

function matchesAnyPattern(text, patterns) {
  if (!Array.isArray(patterns) || !patterns.length) return "";
  const lower = String(text || "").toLowerCase();
  for (const pat of patterns) {
    const p = String(pat || "").trim();
    if (!p) continue;
    if (lower.includes(p.toLowerCase())) return p;
  }
  return "";
}

function evaluateRuleForChat(chat, rule, globalExcludedIds, globalExcludePatterns) {
  const cid = String(chat?.chat_id || "").trim();
  const name = String(chat?.name || "").trim();
  const mode = String(chat?.chat_mode || "").trim().toLowerCase();
  const chatStatus = String(chat?.chat_status || "normal").trim().toLowerCase();
  const external = Boolean(chat?.external);

  if (external && !rule.includeExternal) {
    return { matched: false, status: "skipped_external", reason: "external_chat_excluded" };
  }

  const allowedModes = new Set((rule.chatModes || ["group", "topic"]).map((m) => String(m).toLowerCase()));
  if (!allowedModes.has(mode) || chatStatus !== "normal") {
    return {
      matched: false,
      status: "skipped_unsupported",
      reason: `unsupported_mode_or_status:${mode}/${chatStatus}`,
    };
  }

  if (globalExcludedIds.has(cid)) {
    return { matched: false, status: "skipped_filtered", reason: "global_excluded_chat_id" };
  }
  const globalExcludedName = matchesAnyPattern(name, globalExcludePatterns);
  if (globalExcludedName) {
    return { matched: false, status: "skipped_filtered", reason: `global_excluded_name:${globalExcludedName}` };
  }

  const ruleExcludedIds = new Set(rule.excludeChatIds || []);
  if (ruleExcludedIds.has(cid)) {
    return { matched: false, status: "skipped_filtered", reason: "excluded_chat_id" };
  }
  const matchedExclude = matchesAnyPattern(name, rule.excludeNamePatterns);
  if (matchedExclude) {
    return { matched: false, status: "skipped_filtered", reason: `excluded_name:${matchedExclude}` };
  }

  if (Array.isArray(rule.includeNamePatterns) && rule.includeNamePatterns.length > 0) {
    const matchedInclude = matchesAnyPattern(name, rule.includeNamePatterns);
    if (!matchedInclude) {
      return { matched: false, status: "skipped_filtered", reason: "include_name_not_matched" };
    }
  }

  return { matched: true, rule };
}

export class ChatFollower {
  constructor({
    store,
    client,
    config,
    nowFn = () => Date.now() / 1000,
    logFn = () => {},
    maxTransientRetries = DEFAULT_MAX_TRANSIENT_RETRIES,
    retryBackoffSeconds = DEFAULT_RETRY_BACKOFF_SECONDS,
  }) {
    this.store = store;
    this.client = client;
    this.config = config;
    this.nowFn = nowFn;
    this.log = logFn;
    this.maxTransientRetries = Math.max(1, Math.round(Number(maxTransientRetries) || DEFAULT_MAX_TRANSIENT_RETRIES));
    this.retryBackoffSeconds =
      Array.isArray(retryBackoffSeconds) && retryBackoffSeconds.length > 0
        ? retryBackoffSeconds.map((v) => Math.max(0, Number(v) || 0))
        : DEFAULT_RETRY_BACKOFF_SECONDS;
  }

  _backoffForAttempt(attemptNumber) {
    const idx = Math.min(Math.max(0, attemptNumber - 1), this.retryBackoffSeconds.length - 1);
    return this.retryBackoffSeconds[idx];
  }

  async seedBaseline() {
    const chats = await this.client.listAllChats({ pageSize: 100 });
    const now = this.nowFn();
    const inserted = await this.store.recordBaselineBatch(chats, { now });
    await this.store.setMeta("baselineSeeded", true);
    await this.store.setMeta("baselineSeededAt", Math.floor(now));
    await this.store.setMeta("baselineCount", chats.length);
    await this.store.setMeta("pollCursor", "");
    const summary = {
      totalChats: chats.length,
      newlyRecorded: inserted,
      counts: await this.store.statusCounts(),
    };
    this.log("baseline_seeded", summary);
    return summary;
  }

  async maybeNotifyAuthFailure(errText) {
    const ownerOpenId = String(this.config.ownerOpenId || "").trim();
    if (!ownerOpenId) return false;
    const now = this.nowFn();
    const lastAlert = Number(await this.store.getMeta("lastAuthAlertTs", 0)) || 0;
    const cooldown = Number(this.config.authAlertCooldownSeconds || 43200);
    if (now - lastAlert < cooldown) return false;
    const sent = await this.client.notifyOwnerBotDm(
      ownerOpenId,
      `[chat-follower] User-scoped lark-cli authentication failed; auto-follow paused: ${String(errText).slice(0, 140)}\n` +
      "Run `lark-cli auth login` to restore user session."
    );
    if (sent) {
      await this.store.setMeta("lastAuthAlertTs", now);
      this.log("auth_failure_notified", { ownerOpenId });
    }
    return sent;
  }

  async _fetchPollWindow(cfg, startCursor) {
    const recentChats = [];
    const seenInBatch = new Set();
    const seenCursors = new Set();
    let token = startCursor;
    let reachedEnd = false;
    let nextCursor = "";

    for (let page = 0; page < cfg.pollPages; page += 1) {
      if (token) {
        if (seenCursors.has(token)) {
          reachedEnd = true;
          nextCursor = "";
          break;
        }
        seenCursors.add(token);
      }

      let pageRes;
      try {
        pageRes = await this.client.listChatsPage({
          sort: "active_time",
          pageSize: cfg.pollPageSize,
          pageToken: token,
        });
      } catch (err) {
        if (err instanceof LarkAuthError) throw err;
        // If a saved pagination cursor expired or became invalid on the first page,
        // reset to the beginning of the list once before failing the cycle.
        if (page === 0 && token) {
          this.log("poll_cursor_reset", { reason: String(err?.message || err).slice(0, 140) });
          token = "";
          seenCursors.clear();
          pageRes = await this.client.listChatsPage({
            sort: "active_time",
            pageSize: cfg.pollPageSize,
            pageToken: "",
          });
        } else {
          throw err;
        }
      }

      const { chats, hasMore, pageToken } = pageRes;
      for (const chat of chats || []) {
        const cid = String(chat?.chat_id || "").trim();
        if (cid && !seenInBatch.has(cid)) {
          seenInBatch.add(cid);
          recentChats.push(chat);
        }
      }
      if (!hasMore || !pageToken) {
        reachedEnd = true;
        nextCursor = "";
        break;
      }
      token = pageToken;
      nextCursor = pageToken;
    }

    return { recentChats, reachedEnd, nextCursor };
  }

  async _recordFailure({
    chatId,
    botAppId,
    ruleId,
    name,
    chatMode,
    external,
    transient,
    retryableStatus,
    terminalStatus,
    detail,
    now,
  }) {
    const existing = await this.store.getChatBot(chatId, botAppId);
    const prevAttempts = Number(existing?.attempts || 0);
    const attempts = prevAttempts + 1;
    const shouldRetry = transient && attempts < this.maxTransientRetries;
    const status = shouldRetry ? retryableStatus : terminalStatus;
    const nextRetryAt = shouldRetry ? now + this._backoffForAttempt(attempts) : 0;

    await this.store.recordChatBot({
      chatId,
      botAppId,
      ruleId,
      name,
      chatMode,
      external,
      status,
      detail,
      attempts,
      nextRetryAt,
      now,
    });
    return { status, attempts, nextRetryAt };
  }

  async pollOnce({ dryRunOverride = null } = {}) {
    const cfg = this.config;
    const effectiveRules = resolveEffectiveRules(cfg).filter(
      (r) => r.enabled && APP_ID_RE.test(String(r.botAppId || ""))
    );
    if (!effectiveRules.length) {
      throw new Error("invalid_or_missing_bot_app_id");
    }
    const seeded = Boolean(await this.store.getMeta("baselineSeeded", false));
    if (!seeded) {
      throw new Error("baseline_not_seeded");
    }

    // Group active rules by target botAppId so multiple rules targeting the same bot
    // behave with clean OR-semantics and never duplicate invites or premature skips.
    const rulesByBot = new Map();
    for (const rule of effectiveRules) {
      const list = rulesByBot.get(rule.botAppId) || [];
      list.push(rule);
      rulesByBot.set(rule.botAppId, list);
    }

    const dryRun = dryRunOverride === null ? Boolean(cfg.dryRun) : Boolean(dryRunOverride);
    const globalExcludedIds = new Set(cfg.excludeChatIds || []);
    const globalExcludePatterns = Array.isArray(cfg.excludeNamePatterns) ? cfg.excludeNamePatterns : [];
    const startCursor = String((await this.store.getMeta("pollCursor", "")) || "");
    const { recentChats, reachedEnd, nextCursor } = await this._fetchPollWindow(cfg, startCursor);

    let invitesDone = 0;
    let inviteAttempts = 0;
    let capReached = false;
    const actions = [];
    const now = this.nowFn();
    const chatBotsCache = new Map();

    for (const chat of recentChats) {
      if (capReached) break;
      const cid = String(chat?.chat_id || "").trim();
      if (!cid || (await this.store.isBaselineChat(cid))) continue;

      const name = String(chat?.name || "").trim();
      const mode = String(chat?.chat_mode || "").trim().toLowerCase();
      const external = Boolean(chat?.external);

      for (const [botAppId, botRules] of rulesByBot.entries()) {
        if (await this.store.hasChatBot(cid, botAppId, { now })) continue;

        let matchedRule = null;
        let lastSkip = null;
        for (const rule of botRules) {
          const verdict = evaluateRuleForChat(chat, rule, globalExcludedIds, globalExcludePatterns);
          if (verdict.matched) {
            matchedRule = rule;
            break;
          }
          lastSkip = { ...verdict, ruleId: rule.id };
        }

        if (!matchedRule) {
          const skipStatus = lastSkip?.status || "skipped_filtered";
          const skipReason = lastSkip?.reason || "rule_not_matched";
          const skipRuleId = lastSkip?.ruleId || botRules[0]?.id || "";
          await this.store.recordChatBot({
            chatId: cid,
            botAppId,
            ruleId: skipRuleId,
            name,
            chatMode: mode,
            external,
            status: skipStatus,
            detail: skipReason,
            now,
          });
          actions.push({
            chatId: cid,
            name,
            botAppId,
            ruleId: skipRuleId,
            action: skipStatus,
            reason: skipReason,
          });
          continue;
        }

        if (inviteAttempts >= cfg.maxInvitesPerPoll) {
          this.log("poll_invite_cap_reached", {
            cap: cfg.maxInvitesPerPoll,
            inviteAttempts,
            invitesDone,
            deferredChatId: cid,
            deferredBotAppId: botAppId,
          });
          capReached = true;
          break;
        }

        let botAppIds;
        if (chatBotsCache.has(cid)) {
          const cached = chatBotsCache.get(cid);
          if (cached.error) {
            const recorded = await this._recordFailure({
              chatId: cid,
              botAppId,
              ruleId: matchedRule.id,
              name,
              chatMode: mode,
              external,
              transient: cached.transient,
              retryableStatus: "retryable_members_error",
              terminalStatus: "skipped_members_error",
              detail: cached.error,
              now,
            });
            actions.push({
              chatId: cid,
              name,
              botAppId,
              ruleId: matchedRule.id,
              action: recorded.status,
              attempts: recorded.attempts,
              detail: cached.error,
            });
            continue;
          }
          botAppIds = cached.bots;
        } else {
          try {
            botAppIds = await this.client.listChatBots(cid);
            chatBotsCache.set(cid, { bots: botAppIds });
          } catch (err) {
            if (err instanceof LarkAuthError) throw err;
            const detail = `${err?.name || "Error"}:${String(err?.message || err).slice(0, 180)}`;
            const transient = isTransientMembersError(err);
            chatBotsCache.set(cid, { error: detail, transient });
            const recorded = await this._recordFailure({
              chatId: cid,
              botAppId,
              ruleId: matchedRule.id,
              name,
              chatMode: mode,
              external,
              transient,
              retryableStatus: "retryable_members_error",
              terminalStatus: "skipped_members_error",
              detail,
              now,
            });
            actions.push({
              chatId: cid,
              name,
              botAppId,
              ruleId: matchedRule.id,
              action: recorded.status,
              attempts: recorded.attempts,
              detail,
            });
            continue;
          }
        }

        if (botAppIds.has(botAppId)) {
          await this.store.recordChatBot({
            chatId: cid,
            botAppId,
            ruleId: matchedRule.id,
            name,
            chatMode: mode,
            external,
            status: "already_in",
            detail: "bot_already_present",
            now,
          });
          actions.push({
            chatId: cid,
            name,
            botAppId,
            ruleId: matchedRule.id,
            action: "already_in",
          });
          continue;
        }

        // Every actual inviteBot call consumes one unit of the per-poll cap so
        // sustained failures (e.g. 429 rate limits) cannot bypass throttling.
        inviteAttempts += 1;
        const res = await this.client.inviteBot(cid, botAppId, { dryRun });
        if (dryRun) {
          actions.push({
            chatId: cid,
            name,
            botAppId,
            ruleId: matchedRule.id,
            action: "dry_run_would_invite",
            ok: Boolean(res?.ok),
          });
          invitesDone += 1;
          continue;
        }

        if (res?.ok) {
          const data = res.data || {};
          const invalidIds = Array.isArray(data.invalid_id_list) ? data.invalid_id_list : [];
          const notExisted = Array.isArray(data.not_existed_id_list) ? data.not_existed_id_list : [];
          const pendingApproval = Array.isArray(data.pending_approval_id_list)
            ? data.pending_approval_id_list
            : [];

          if (invalidIds.includes(botAppId) || notExisted.includes(botAppId)) {
            await this.store.recordChatBot({
              chatId: cid,
              botAppId,
              ruleId: matchedRule.id,
              name,
              chatMode: mode,
              external,
              status: "skipped_invalid_bot",
              detail: "bot_id_invalid_or_unavailable",
              now,
            });
            actions.push({
              chatId: cid,
              name,
              botAppId,
              ruleId: matchedRule.id,
              action: "skipped_invalid_bot",
            });
          } else if (pendingApproval.includes(botAppId)) {
            await this.store.recordChatBot({
              chatId: cid,
              botAppId,
              ruleId: matchedRule.id,
              name,
              chatMode: mode,
              external,
              status: "pending_approval",
              detail: "group_approval_required",
              now,
            });
            invitesDone += 1;
            actions.push({
              chatId: cid,
              name,
              botAppId,
              ruleId: matchedRule.id,
              action: "pending_approval",
            });
          } else {
            await this.store.recordChatBot({
              chatId: cid,
              botAppId,
              ruleId: matchedRule.id,
              name,
              chatMode: mode,
              external,
              status: "invited",
              detail: `auto_followed_owner:${matchedRule.id}`,
              now,
            });
            invitesDone += 1;
            actions.push({
              chatId: cid,
              name,
              botAppId,
              ruleId: matchedRule.id,
              action: "invited",
            });
          }
        } else {
          const detail = `${res?.errorCode || ""}:${res?.errorMessage || "invite_failed"}`.slice(0, 240);
          const transient = isTransientInviteFailure(res);
          const recorded = await this._recordFailure({
            chatId: cid,
            botAppId,
            ruleId: matchedRule.id,
            name,
            chatMode: mode,
            external,
            transient,
            retryableStatus: "retryable_invite_failed",
            terminalStatus: "skipped_invite_failed",
            detail,
            now,
          });
          actions.push({
            chatId: cid,
            name,
            botAppId,
            ruleId: matchedRule.id,
            action: recorded.status,
            attempts: recorded.attempts,
            detail,
          });
        }
      }
    }

    if (!dryRun && !capReached) {
      await this.store.setMeta("pollCursor", reachedEnd ? "" : nextCursor);
    }
    await this.store.setMeta("lastPollAt", Math.floor(now));
    if (actions.length) {
      await this.store.appendActions(actions, { now });
      this.log("poll_actions", { scanned: recentChats.length, invitesDone, inviteAttempts, capReached, actions });
    }
    return { scanned: recentChats.length, invitesDone, inviteAttempts, capReached, actions };
  }
}
