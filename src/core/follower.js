/**
 * Core auto-follow engine for Botmux Chat Follower plugin.
 *
 * Guarantees:
 * 1. Baseline-first: first run seeds all pre-existing chats as `baseline` and never
 *    retroactively invites the bot into historical groups.
 * 2. Safe filtering: external chats excluded by default; supports chat mode filter,
 *    explicit `excludeChatIds`, `excludeNamePatterns`, and optional `includeNamePatterns`.
 * 3. Permanent skip memory: external, filtered, unsupported, pending-approval, or
 *    permission-denied chats are recorded once so they are never retried noisily.
 * 4. Bounded blast radius: caps invites per poll (`maxInvitesPerPoll`) and supports
 *    non-destructive `dryRun` previews.
 * 5. Throttled auth alert: optionally DMs `ownerOpenId` at most once per cooldown window
 *    when user-scoped `lark-cli` auth expires.
 */
import { APP_ID_RE } from "./config.js";
import { LarkAuthError } from "./lark-cli.js";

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

export class ChatFollower {
  constructor({
    store,
    client,
    config,
    nowFn = () => Date.now() / 1000,
    logFn = () => {},
  }) {
    this.store = store;
    this.client = client;
    this.config = config;
    this.nowFn = nowFn;
    this.log = logFn;
  }

  async seedBaseline() {
    const chats = await this.client.listAllChats({ pageSize: 100 });
    const now = this.nowFn();
    const inserted = await this.store.recordBaselineBatch(chats, { now });
    await this.store.setMeta("baselineSeeded", true);
    await this.store.setMeta("baselineSeededAt", Math.floor(now));
    await this.store.setMeta("baselineCount", chats.length);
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

  async pollOnce({ dryRunOverride = null } = {}) {
    const cfg = this.config;
    if (!APP_ID_RE.test(String(cfg.botAppId || ""))) {
      throw new Error("invalid_or_missing_bot_app_id");
    }
    const seeded = Boolean(await this.store.getMeta("baselineSeeded", false));
    if (!seeded) {
      throw new Error("baseline_not_seeded");
    }

    const dryRun = dryRunOverride === null ? Boolean(cfg.dryRun) : Boolean(dryRunOverride);
    const allowedModes = new Set((cfg.chatModes || ["group", "topic"]).map((m) => String(m).toLowerCase()));
    const excludedIds = new Set(cfg.excludeChatIds || []);
    const recentChats = [];
    const seenInBatch = new Set();
    let token = "";

    for (let page = 0; page < cfg.pollPages; page += 1) {
      const { chats, hasMore, pageToken } = await this.client.listChatsPage({
        sort: "active_time",
        pageSize: cfg.pollPageSize,
        pageToken: token,
      });
      for (const chat of chats) {
        const cid = String(chat?.chat_id || "").trim();
        if (cid && !seenInBatch.has(cid)) {
          seenInBatch.add(cid);
          recentChats.push(chat);
        }
      }
      if (!hasMore || !pageToken) break;
      token = pageToken;
    }

    let invitesDone = 0;
    const actions = [];
    const now = this.nowFn();

    for (const chat of recentChats) {
      const cid = String(chat?.chat_id || "").trim();
      if (!cid || (await this.store.hasChat(cid))) continue;

      const name = String(chat?.name || "").trim();
      const mode = String(chat?.chat_mode || "").trim().toLowerCase();
      const chatStatus = String(chat?.chat_status || "normal").trim().toLowerCase();
      const external = Boolean(chat?.external);

      if (external && !cfg.includeExternal) {
        await this.store.recordChat({
          chatId: cid, name, chatMode: mode, external: true,
          status: "skipped_external", detail: "external_chat_excluded", now,
        });
        actions.push({ chatId: cid, name, action: "skipped_external" });
        continue;
      }

      if (!allowedModes.has(mode) || chatStatus !== "normal") {
        const reason = `unsupported_mode_or_status:${mode}/${chatStatus}`;
        await this.store.recordChat({
          chatId: cid, name, chatMode: mode, external,
          status: "skipped_unsupported", detail: reason, now,
        });
        actions.push({ chatId: cid, name, action: "skipped_unsupported", reason });
        continue;
      }

      if (excludedIds.has(cid)) {
        await this.store.recordChat({
          chatId: cid, name, chatMode: mode, external,
          status: "skipped_filtered", detail: "excluded_chat_id", now,
        });
        actions.push({ chatId: cid, name, action: "skipped_filtered", reason: "excluded_chat_id" });
        continue;
      }

      const matchedExclude = matchesAnyPattern(name, cfg.excludeNamePatterns);
      if (matchedExclude) {
        const reason = `excluded_name:${matchedExclude}`;
        await this.store.recordChat({
          chatId: cid, name, chatMode: mode, external,
          status: "skipped_filtered", detail: reason, now,
        });
        actions.push({ chatId: cid, name, action: "skipped_filtered", reason });
        continue;
      }

      if (Array.isArray(cfg.includeNamePatterns) && cfg.includeNamePatterns.length > 0) {
        const matchedInclude = matchesAnyPattern(name, cfg.includeNamePatterns);
        if (!matchedInclude) {
          await this.store.recordChat({
            chatId: cid, name, chatMode: mode, external,
            status: "skipped_filtered", detail: "include_name_not_matched", now,
          });
          actions.push({ chatId: cid, name, action: "skipped_filtered", reason: "include_name_not_matched" });
          continue;
        }
      }

      if (invitesDone >= cfg.maxInvitesPerPoll) {
        this.log("poll_invite_cap_reached", { cap: cfg.maxInvitesPerPoll, deferredChatId: cid });
        break;
      }

      let botAppIds;
      try {
        botAppIds = await this.client.listChatBots(cid);
      } catch (err) {
        if (err instanceof LarkAuthError) throw err;
        const detail = `${err?.name || "Error"}:${String(err?.message || err).slice(0, 180)}`;
        await this.store.recordChat({
          chatId: cid, name, chatMode: mode, external,
          status: "skipped_members_error", detail, now,
        });
        actions.push({ chatId: cid, name, action: "skipped_members_error", detail });
        continue;
      }

      if (botAppIds.has(cfg.botAppId)) {
        await this.store.recordChat({
          chatId: cid, name, chatMode: mode, external,
          status: "already_in", detail: "bot_already_present", now,
        });
        actions.push({ chatId: cid, name, action: "already_in" });
        continue;
      }

      const res = await this.client.inviteBot(cid, cfg.botAppId, { dryRun });
      if (dryRun) {
        actions.push({ chatId: cid, name, action: "dry_run_would_invite", ok: Boolean(res?.ok) });
        invitesDone += 1;
        continue;
      }

      if (res?.ok) {
        const data = res.data || {};
        const invalidIds = Array.isArray(data.invalid_id_list) ? data.invalid_id_list : [];
        const notExisted = Array.isArray(data.not_existed_id_list) ? data.not_existed_id_list : [];
        const pendingApproval = Array.isArray(data.pending_approval_id_list) ? data.pending_approval_id_list : [];

        if (invalidIds.includes(cfg.botAppId) || notExisted.includes(cfg.botAppId)) {
          await this.store.recordChat({
            chatId: cid, name, chatMode: mode, external,
            status: "skipped_invalid_bot", detail: "bot_id_invalid_or_unavailable", now,
          });
          actions.push({ chatId: cid, name, action: "skipped_invalid_bot" });
        } else if (pendingApproval.includes(cfg.botAppId)) {
          await this.store.recordChat({
            chatId: cid, name, chatMode: mode, external,
            status: "pending_approval", detail: "group_approval_required", now,
          });
          invitesDone += 1;
          actions.push({ chatId: cid, name, action: "pending_approval" });
        } else {
          await this.store.recordChat({
            chatId: cid, name, chatMode: mode, external,
            status: "invited", detail: "auto_followed_owner", now,
          });
          invitesDone += 1;
          actions.push({ chatId: cid, name, action: "invited" });
        }
      } else {
        const detail = `${res?.errorCode || ""}:${res?.errorMessage || "invite_failed"}`.slice(0, 240);
        await this.store.recordChat({
          chatId: cid, name, chatMode: mode, external,
          status: "skipped_invite_failed", detail, now,
        });
        actions.push({ chatId: cid, name, action: "skipped_invite_failed", detail });
      }
    }

    await this.store.setMeta("lastPollAt", Math.floor(now));
    if (actions.length) {
      await this.store.appendActions(actions, { now });
      this.log("poll_actions", { scanned: recentChats.length, invitesDone, actions });
    }
    return { scanned: recentChats.length, invitesDone, actions };
  }
}
