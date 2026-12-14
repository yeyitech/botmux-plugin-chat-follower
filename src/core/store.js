/**
 * Durable atomic JSON state store for chat-follower (pure Node stdlib, mode 0600).
 *
 * Schema v2 (auto-migrates v1 state files on load):
 * - baseline metadata (`baselineSeeded`, `baselineSeededAt`, `baselineCount`, `lastAuthAlertTs`)
 * - `seenChats[chatId]`:
 *     - `status === "baseline"` -> pre-existing chat, immune to ALL rules/bots forever
 *     - `bots[botAppId]` -> independent per-bot permanent outcome & skip memory
 * - bounded ring buffer of recent actions for observability (`recentActions`)
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

const SCHEMA_VERSION = 2;
const MAX_RECENT_ACTIONS = 50;

const STATUS_PRIORITY = {
  baseline: 100,
  invited: 90,
  pending_approval: 80,
  already_in: 70,
  retryable_invite_failed: 55,
  retryable_members_error: 52,
  skipped_invalid_bot: 50,
  skipped_invite_failed: 45,
  skipped_members_error: 40,
  skipped_external: 30,
  skipped_unsupported: 25,
  skipped_filtered: 20,
};

const RETRYABLE_STATUSES = new Set([
  "retryable_invite_failed",
  "retryable_members_error",
]);

function emptyState() {
  return {
    schemaVersion: SCHEMA_VERSION,
    meta: {
      baselineSeeded: false,
      baselineSeededAt: 0,
      baselineCount: 0,
      lastAuthAlertTs: 0,
      lastPollAt: 0,
      pollCursor: "",
    },
    seenChats: {},
    recentActions: [],
  };
}

function summarizeChatStatus(entry) {
  if (entry.status === "baseline") return "baseline";
  const bots = entry.bots && typeof entry.bots === "object" ? Object.values(entry.bots) : [];
  if (!bots.length) return entry.status || "unknown";
  let best = bots[0].status || "unknown";
  let bestScore = STATUS_PRIORITY[best] ?? 0;
  for (let i = 1; i < bots.length; i += 1) {
    const st = bots[i].status || "unknown";
    const sc = STATUS_PRIORITY[st] ?? 0;
    if (sc > bestScore) {
      best = st;
      bestScore = sc;
    }
  }
  return best;
}

export class FollowerStore {
  constructor(statePath) {
    this.statePath = statePath;
    this._state = null;
  }

  async load() {
    if (this._state) return this._state;
    try {
      const parsed = JSON.parse(await readFile(this.statePath, "utf8"));
      const base = emptyState();
      const rawSeen = parsed.seenChats && typeof parsed.seenChats === "object" ? parsed.seenChats : {};
      const seenChats = {};
      for (const [cid, entry] of Object.entries(rawSeen)) {
        if (!entry || typeof entry !== "object") continue;
        const hasBots = entry.bots && typeof entry.bots === "object";
        seenChats[cid] = {
          ...entry,
          bots: hasBots ? entry.bots : {},
          // Preserve v1 single-bot handled chats so upgrading to v2 never retro-invites them.
          legacyHandled: Boolean(
            entry.legacyHandled || (!hasBots && entry.status && entry.status !== "baseline")
          ),
        };
      }
      this._state = {
        schemaVersion: SCHEMA_VERSION,
        meta: { ...base.meta, ...(parsed.meta && typeof parsed.meta === "object" ? parsed.meta : {}) },
        seenChats,
        recentActions: Array.isArray(parsed.recentActions)
          ? parsed.recentActions.slice(-MAX_RECENT_ACTIONS)
          : [],
      };
    } catch {
      this._state = emptyState();
    }
    return this._state;
  }

  async save() {
    const state = await this.load();
    await mkdir(dirname(this.statePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.statePath}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    await rename(tmp, this.statePath);
  }

  async getMeta(key, fallback = "") {
    const state = await this.load();
    return key in state.meta ? state.meta[key] : fallback;
  }

  async setMeta(key, value) {
    const state = await this.load();
    state.meta[key] = value;
    await this.save();
  }

  async hasChat(chatId) {
    const state = await this.load();
    return Object.prototype.hasOwnProperty.call(state.seenChats, chatId);
  }

  async isBaselineChat(chatId) {
    const state = await this.load();
    return state.seenChats[chatId]?.status === "baseline";
  }

  async hasChatBot(chatId, botAppId, { now = null } = {}) {
    const state = await this.load();
    const entry = state.seenChats[chatId];
    if (!entry) return false;
    if (entry.status === "baseline" || entry.legacyHandled) return true;
    if (!entry.bots || !Object.prototype.hasOwnProperty.call(entry.bots, botAppId)) {
      return false;
    }
    const botEntry = entry.bots[botAppId];
    if (botEntry && RETRYABLE_STATUSES.has(botEntry.status)) {
      const nextRetryAt = Number(botEntry.nextRetryAt || 0);
      if (now !== null && now >= nextRetryAt) {
        return false;
      }
      return true;
    }
    return true;
  }

  async clearChatBot(chatId, botAppId = "") {
    const state = await this.load();
    const entry = state.seenChats[chatId];
    if (!entry) {
      return { cleared: false, reason: "chat_not_found" };
    }
    if (entry.status === "baseline") {
      return { cleared: false, reason: "baseline_protected" };
    }
    if (botAppId) {
      if (!entry.bots || !Object.prototype.hasOwnProperty.call(entry.bots, botAppId)) {
        return { cleared: false, reason: "bot_record_not_found" };
      }
      delete entry.bots[botAppId];
      entry.legacyHandled = false;
      if (Object.keys(entry.bots).length === 0) {
        delete state.seenChats[chatId];
      } else {
        entry.status = summarizeChatStatus(entry);
        entry.updatedAt = Date.now() / 1000;
      }
      await this.save();
      return { cleared: true, chatId, botAppId };
    }
    delete state.seenChats[chatId];
    await this.save();
    return { cleared: true, chatId, botAppId: "*" };
  }

  async getChat(chatId) {
    const state = await this.load();
    const entry = state.seenChats[chatId];
    return entry ? { ...entry, bots: { ...(entry.bots || {}) } } : null;
  }

  async getChatBot(chatId, botAppId) {
    const state = await this.load();
    const botEntry = state.seenChats[chatId]?.bots?.[botAppId];
    return botEntry ? { ...botEntry } : null;
  }

  async recordChat({
    chatId,
    name = "",
    chatMode = "",
    external = false,
    status,
    detail = "",
    now = Date.now() / 1000,
  }) {
    const state = await this.load();
    const existing = state.seenChats[chatId];
    state.seenChats[chatId] = {
      chatId,
      name: String(name || existing?.name || "").slice(0, 200),
      chatMode: String(chatMode || existing?.chatMode || "").slice(0, 32),
      external: Boolean(external),
      status: String(status || "").slice(0, 40),
      detail: String(detail || "").slice(0, 300),
      bots: { ...(existing?.bots || {}) },
      legacyHandled: Boolean(existing?.legacyHandled),
      firstSeenAt: existing?.firstSeenAt ?? now,
      updatedAt: now,
    };
    await this.save();
  }

  async recordChatBot({
    chatId,
    botAppId,
    ruleId = "",
    name = "",
    chatMode = "",
    external = false,
    status,
    detail = "",
    attempts = 0,
    nextRetryAt = 0,
    now = Date.now() / 1000,
  }) {
    const state = await this.load();
    const existing = state.seenChats[chatId];
    const bots = { ...(existing?.bots || {}) };
    const botRecord = {
      botAppId: String(botAppId || "").slice(0, 80),
      ruleId: String(ruleId || "").slice(0, 80),
      status: String(status || "").slice(0, 40),
      detail: String(detail || "").slice(0, 300),
      updatedAt: now,
    };
    if (attempts > 0) {
      botRecord.attempts = attempts;
    }
    if (nextRetryAt > 0) {
      botRecord.nextRetryAt = nextRetryAt;
    }
    bots[botAppId] = botRecord;
    const next = {
      chatId,
      name: String(name || existing?.name || "").slice(0, 200),
      chatMode: String(chatMode || existing?.chatMode || "").slice(0, 32),
      external: Boolean(external),
      status: "",
      detail: String(detail || existing?.detail || "").slice(0, 300),
      bots,
      legacyHandled: false,
      firstSeenAt: existing?.firstSeenAt ?? now,
      updatedAt: now,
    };
    next.status = summarizeChatStatus(next);
    state.seenChats[chatId] = next;
    await this.save();
  }

  async recordBaselineBatch(chats, { now = Date.now() / 1000 } = {}) {
    const state = await this.load();
    let inserted = 0;
    for (const chat of chats || []) {
      const cid = String(chat?.chat_id || "").trim();
      if (!cid || Object.prototype.hasOwnProperty.call(state.seenChats, cid)) continue;
      state.seenChats[cid] = {
        chatId: cid,
        name: String(chat?.name || "").slice(0, 200),
        chatMode: String(chat?.chat_mode || "").slice(0, 32),
        external: Boolean(chat?.external),
        status: "baseline",
        detail: "initial_baseline",
        bots: {},
        legacyHandled: false,
        firstSeenAt: now,
        updatedAt: now,
      };
      inserted += 1;
    }
    await this.save();
    return inserted;
  }

  async appendActions(actions, { now = Date.now() / 1000 } = {}) {
    if (!Array.isArray(actions) || !actions.length) return;
    const state = await this.load();
    for (const act of actions) {
      state.recentActions.push({ ts: now, ...act });
    }
    if (state.recentActions.length > MAX_RECENT_ACTIONS) {
      state.recentActions = state.recentActions.slice(-MAX_RECENT_ACTIONS);
    }
    await this.save();
  }

  async statusCounts() {
    const state = await this.load();
    const counts = {};
    for (const entry of Object.values(state.seenChats)) {
      if (entry?.status === "baseline") {
        counts.baseline = (counts.baseline || 0) + 1;
        continue;
      }
      const bots = entry?.bots && typeof entry.bots === "object" ? Object.values(entry.bots) : [];
      if (bots.length > 0) {
        for (const b of bots) {
          const key = String(b?.status || "unknown");
          counts[key] = (counts[key] || 0) + 1;
        }
      } else {
        const key = String(entry?.status || "unknown");
        counts[key] = (counts[key] || 0) + 1;
      }
    }
    return counts;
  }

  async botStatusCounts() {
    const state = await this.load();
    const perBot = {};
    for (const entry of Object.values(state.seenChats)) {
      const bots = entry?.bots && typeof entry.bots === "object" ? Object.entries(entry.bots) : [];
      for (const [botId, rec] of bots) {
        if (!perBot[botId]) perBot[botId] = {};
        const key = String(rec?.status || "unknown");
        perBot[botId][key] = (perBot[botId][key] || 0) + 1;
      }
    }
    return perBot;
  }

  async summary() {
    const state = await this.load();
    return {
      schemaVersion: SCHEMA_VERSION,
      baselineSeeded: Boolean(state.meta.baselineSeeded),
      baselineSeededAt: Number(state.meta.baselineSeededAt || 0),
      baselineCount: Number(state.meta.baselineCount || 0),
      lastPollAt: Number(state.meta.lastPollAt || 0),
      totalSeenChats: Object.keys(state.seenChats).length,
      counts: await this.statusCounts(),
      botCounts: await this.botStatusCounts(),
      recentActions: state.recentActions.slice(-10),
    };
  }
}
