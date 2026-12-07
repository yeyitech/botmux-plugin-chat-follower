/**
 * Durable atomic JSON state store for chat-follower (pure Node stdlib, mode 0600).
 *
 * Persists:
 * - baseline metadata (`baselineSeeded`, `baselineSeededAt`, `baselineCount`, `lastAuthAlertTs`)
 * - permanently seen chats (`seenChats[chatId]`) so historical, external, filtered,
 *   or failed chats are never retried noisily across restarts
 * - bounded ring buffer of recent actions for observability (`recentActions`)
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

const SCHEMA_VERSION = 1;
const MAX_RECENT_ACTIONS = 50;

function emptyState() {
  return {
    schemaVersion: SCHEMA_VERSION,
    meta: {
      baselineSeeded: false,
      baselineSeededAt: 0,
      baselineCount: 0,
      lastAuthAlertTs: 0,
      lastPollAt: 0,
    },
    seenChats: {},
    recentActions: [],
  };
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
      this._state = {
        schemaVersion: SCHEMA_VERSION,
        meta: { ...base.meta, ...(parsed.meta && typeof parsed.meta === "object" ? parsed.meta : {}) },
        seenChats: parsed.seenChats && typeof parsed.seenChats === "object" ? parsed.seenChats : {},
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

  async getChat(chatId) {
    const state = await this.load();
    return state.seenChats[chatId] ? { ...state.seenChats[chatId] } : null;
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
      firstSeenAt: existing?.firstSeenAt ?? now,
      updatedAt: now,
    };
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
      const key = String(entry?.status || "unknown");
      counts[key] = (counts[key] || 0) + 1;
    }
    return counts;
  }

  async summary() {
    const state = await this.load();
    return {
      baselineSeeded: Boolean(state.meta.baselineSeeded),
      baselineSeededAt: Number(state.meta.baselineSeededAt || 0),
      baselineCount: Number(state.meta.baselineCount || 0),
      lastPollAt: Number(state.meta.lastPollAt || 0),
      totalSeenChats: Object.keys(state.seenChats).length,
      counts: await this.statusCounts(),
      recentActions: state.recentActions.slice(-10),
    };
  }
}
