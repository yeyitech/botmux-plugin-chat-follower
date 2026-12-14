import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { normalizeConfig } from "../src/core/config.js";
import { FollowerStore } from "../src/core/store.js";
import { LarkAuthError, LarkCliAdapter, extractJsonObject } from "../src/core/lark-cli.js";
import { ChatFollower } from "../src/core/follower.js";

const BOT_ID = "cli_a1b2c3d4e5f60001";
const OWNER_ID = "ou_1234567890abcdef";

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "chat-follower-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

class FakeLarkClient {
  constructor() {
    this.allChats = [];
    this.recentPages = [];
    this.chatBots = new Map();
    this.membersErrors = new Map();
    this.inviteResponses = new Map();
    this.inviteCalls = [];
    this.dmCalls = [];
  }

  async listAllChats() {
    return [...this.allChats];
  }

  async listChatsPage({ pageToken = "" } = {}) {
    const idx = pageToken ? Number(pageToken) : 0;
    const page = this.recentPages[idx] || [];
    const nextIdx = idx + 1;
    const hasMore = nextIdx < this.recentPages.length;
    return {
      chats: page,
      hasMore,
      pageToken: hasMore ? String(nextIdx) : "",
    };
  }

  async listChatBots(chatId) {
    if (this.membersErrors.has(chatId)) {
      throw this.membersErrors.get(chatId);
    }
    return new Set(this.chatBots.get(chatId) || []);
  }

  async inviteBot(chatId, botAppId, { dryRun = false } = {}) {
    this.inviteCalls.push({ chatId, botAppId, dryRun });
    if (this.inviteResponses.has(chatId)) {
      return this.inviteResponses.get(chatId);
    }
    return { ok: true, data: {} };
  }

  async notifyOwnerBotDm(ownerOpenId, text) {
    this.dmCalls.push({ ownerOpenId, text });
    return true;
  }
}

test("extractJsonObject handles noisy prefix/suffix and nested braces", () => {
  const raw = 'Notice: updating cache...\n{"ok": true, "data": {"msg": "a {b} c"}}\ndone.';
  const parsed = extractJsonObject(raw);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.msg, "a {b} c");
});

test("LarkCliAdapter classifies auth errors and forwards --profile", async () => {
  const calls = [];
  const adapter = new LarkCliAdapter({
    larkCli: "/usr/local/bin/lark-cli",
    profile: "work",
    pageDelayMs: 0,
    runner: async (bin, argv) => {
      calls.push({ bin, argv });
      return {
        status: 1,
        stdout: JSON.stringify({
          ok: false,
          error: { type: "authentication", subtype: "token_expired", message: "session expired" },
        }),
        stderr: "",
        timedOut: false,
      };
    },
  });

  await assert.rejects(
    () => adapter.listChatsPage({ sort: "active_time", pageSize: 20 }),
    (err) => err instanceof LarkAuthError && err.message.includes("token_expired")
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].bin, "/usr/local/bin/lark-cli");
  assert.deepEqual(calls[0].argv.slice(0, 4), ["--profile", "work", "im", "+chat-list"]);
});

test("seedBaseline records historical chats once and never retroactively invites them", async (t) => {
  const dir = makeTempDir(t);
  const store = new FollowerStore(join(dir, "state.json"));
  const client = new FakeLarkClient();
  client.allChats = [
    { chat_id: "oc_old0001", name: "Historical Group 1", chat_mode: "group", external: false },
    { chat_id: "oc_old0002", name: "Historical External", chat_mode: "group", external: true },
  ];
  client.recentPages = [client.allChats];

  const cfg = normalizeConfig({ enabled: true, botAppId: BOT_ID });
  const follower = new ChatFollower({ store, client, config: cfg, nowFn: () => 1000 });

  await assert.rejects(() => follower.pollOnce(), /baseline_not_seeded/);

  const seeded = await follower.seedBaseline();
  assert.equal(seeded.totalChats, 2);
  assert.equal(seeded.newlyRecorded, 2);

  // Re-seeding is idempotent.
  const seededAgain = await follower.seedBaseline();
  assert.equal(seededAgain.newlyRecorded, 0);

  // Polling sees only historical chats -> zero invites.
  const outcome = await follower.pollOnce();
  assert.equal(outcome.invitesDone, 0);
  assert.equal(outcome.actions.length, 0);
  assert.equal(client.inviteCalls.length, 0);
});

test("pollOnce applies external, mode, ID/name filters and records permanent skips", async (t) => {
  const dir = makeTempDir(t);
  const store = new FollowerStore(join(dir, "state.json"));
  const client = new FakeLarkClient();
  client.allChats = [
    { chat_id: "oc_base0001", name: "Base", chat_mode: "group", external: false },
  ];
  const cfg = normalizeConfig({
    enabled: true,
    botAppId: BOT_ID,
    includeExternal: false,
    excludeChatIds: ["oc_excl0001"],
    excludeNamePatterns: ["Secret", "HR"],
    includeNamePatterns: ["Ops", "Eng"],
  });
  const follower = new ChatFollower({ store, client, config: cfg, nowFn: () => 2000 });
  await follower.seedBaseline();

  client.recentPages = [[
    { chat_id: "oc_base0001", name: "Base", chat_mode: "group", chat_status: "normal", external: false },
    { chat_id: "oc_ext0001", name: "Ops Partner", chat_mode: "group", chat_status: "normal", external: true },
    { chat_id: "oc_p2p0001", name: "Ops DM", chat_mode: "p2p", chat_status: "normal", external: false },
    { chat_id: "oc_dis0001", name: "Ops Archived", chat_mode: "group", chat_status: "dissolved", external: false },
    { chat_id: "oc_excl0001", name: "Ops Excluded ID", chat_mode: "group", chat_status: "normal", external: false },
    { chat_id: "oc_exname01", name: "Ops HR Sync", chat_mode: "group", chat_status: "normal", external: false },
    { chat_id: "oc_nomatch1", name: "Lunch Chat", chat_mode: "group", chat_status: "normal", external: false },
    { chat_id: "oc_match001", name: "Eng Incident #42", chat_mode: "topic", chat_status: "normal", external: false },
  ]];

  const res = await follower.pollOnce();
  assert.equal(res.invitesDone, 1);
  assert.deepEqual(client.inviteCalls, [{ chatId: "oc_match001", botAppId: BOT_ID, dryRun: false }]);

  const counts = await store.statusCounts();
  assert.equal(counts.baseline, 1);
  assert.equal(counts.skipped_external, 1);
  assert.equal(counts.skipped_unsupported, 2);
  assert.equal(counts.skipped_filtered, 3);
  assert.equal(counts.invited, 1);

  // Second poll with same data performs zero work due to permanent skip memory.
  const res2 = await follower.pollOnce();
  assert.equal(res2.invitesDone, 0);
  assert.equal(res2.actions.length, 0);
});

test("pollOnce handles includeExternal=true, already_in, pending_approval, invalid_bot, and errors", async (t) => {
  const dir = makeTempDir(t);
  const store = new FollowerStore(join(dir, "state.json"));
  const client = new FakeLarkClient();
  const cfg = normalizeConfig({
    enabled: true,
    botAppId: BOT_ID,
    includeExternal: true,
    maxInvitesPerPoll: 10,
  });
  const follower = new ChatFollower({ store, client, config: cfg, nowFn: () => 3000 });
  await follower.seedBaseline();

  client.chatBots.set("oc_already1", [BOT_ID]);
  client.membersErrors.set("oc_memerr01", new Error("forbidden"));
  client.inviteResponses.set("oc_pending1", { ok: true, data: { pending_approval_id_list: [BOT_ID] } });
  client.inviteResponses.set("oc_invalid1", { ok: true, data: { invalid_id_list: [BOT_ID] } });
  client.inviteResponses.set("oc_failed01", { ok: false, errorCode: "232002", errorMessage: "no permission" });

  client.recentPages = [[
    { chat_id: "oc_already1", name: "Already In", chat_mode: "group", external: false },
    { chat_id: "oc_memerr01", name: "No Read Perm", chat_mode: "group", external: false },
    { chat_id: "oc_pending1", name: "Needs Approval", chat_mode: "group", external: true },
    { chat_id: "oc_invalid1", name: "Invalid Bot Scope", chat_mode: "group", external: false },
    { chat_id: "oc_failed01", name: "Invite Denied", chat_mode: "group", external: false },
  ]];

  const res = await follower.pollOnce();
  assert.equal(res.invitesDone, 1); // pending_approval counts as an invite attempt

  assert.equal((await store.getChat("oc_already1")).status, "already_in");
  assert.equal((await store.getChat("oc_memerr01")).status, "skipped_members_error");
  assert.equal((await store.getChat("oc_pending1")).status, "pending_approval");
  assert.equal((await store.getChat("oc_invalid1")).status, "skipped_invalid_bot");
  assert.equal((await store.getChat("oc_failed01")).status, "skipped_invite_failed");
});

test("pollOnce enforces maxInvitesPerPoll and dryRun does not mark chats as seen", async (t) => {
  const dir = makeTempDir(t);
  const store = new FollowerStore(join(dir, "state.json"));
  const client = new FakeLarkClient();
  const cfg = normalizeConfig({
    enabled: true,
    botAppId: BOT_ID,
    dryRun: true,
    maxInvitesPerPoll: 2,
  });
  const follower = new ChatFollower({ store, client, config: cfg, nowFn: () => 4000 });
  await follower.seedBaseline();

  client.recentPages = [[
    { chat_id: "oc_new00001", name: "G1", chat_mode: "group", external: false },
    { chat_id: "oc_new00002", name: "G2", chat_mode: "group", external: false },
    { chat_id: "oc_new00003", name: "G3", chat_mode: "group", external: false },
  ]];

  const dryRes = await follower.pollOnce();
  assert.equal(dryRes.invitesDone, 2);
  assert.equal(dryRes.actions.every((a) => a.action === "dry_run_would_invite"), true);
  assert.equal(client.inviteCalls.every((c) => c.dryRun === true), true);
  // Dry-run must NOT persist invited chats as seen.
  assert.equal(await store.hasChat("oc_new00001"), false);
  assert.equal(await store.hasChat("oc_new00002"), false);

  // Live override invites up to cap (2), deferring G3 to next poll.
  const live1 = await follower.pollOnce({ dryRunOverride: false });
  assert.equal(live1.invitesDone, 2);
  assert.equal(await store.hasChat("oc_new00001"), true);
  assert.equal(await store.hasChat("oc_new00002"), true);
  assert.equal(await store.hasChat("oc_new00003"), false);

  const live2 = await follower.pollOnce({ dryRunOverride: false });
  assert.equal(live2.invitesDone, 1);
  assert.equal(await store.hasChat("oc_new00003"), true);
});

test("maybeNotifyAuthFailure respects cooldown window", async (t) => {
  const dir = makeTempDir(t);
  const store = new FollowerStore(join(dir, "state.json"));
  const client = new FakeLarkClient();
  let now = 10_000;
  const cfg = normalizeConfig({
    enabled: true,
    botAppId: BOT_ID,
    ownerOpenId: OWNER_ID,
    authAlertCooldownSeconds: 3600,
  });
  const follower = new ChatFollower({ store, client, config: cfg, nowFn: () => now });

  assert.equal(await follower.maybeNotifyAuthFailure("token_expired"), true);
  assert.equal(client.dmCalls.length, 1);

  // Within cooldown -> suppressed.
  now += 1200;
  assert.equal(await follower.maybeNotifyAuthFailure("token_expired"), false);
  assert.equal(client.dmCalls.length, 1);

  // After cooldown -> notified again.
  now += 2500;
  assert.equal(await follower.maybeNotifyAuthFailure("token_expired"), true);
  assert.equal(client.dmCalls.length, 2);
});

test("multi-bot rules route groups to different bots, cache member lookups, and honor global denylist", async (t) => {
  const dir = makeTempDir(t);
  const store = new FollowerStore(join(dir, "state.json"));
  const client = new FakeLarkClient();
  let membersLookups = 0;
  const origListChatBots = client.listChatBots.bind(client);
  client.listChatBots = async (cid) => {
    membersLookups += 1;
    return origListChatBots(cid);
  };

  const BOT_RD = "cli_rd000000000001";
  const BOT_OPS = "cli_ops00000000002";

  client.allChats = [
    { chat_id: "oc_base0001", name: "研发历史老群", chat_mode: "group", external: false },
  ];
  const cfg = normalizeConfig({
    enabled: true,
    excludeNamePatterns: ["绝密"],
    excludeChatIds: ["oc_globaldeny1"],
    rules: [
      {
        id: "rd-main",
        name: "R&D Primary",
        enabled: true,
        botAppId: BOT_RD,
        includeNamePatterns: ["研发"],
      },
      {
        // Second rule targeting the SAME bot -> OR semantics with rd-main!
        id: "rd-oncall",
        name: "R&D Oncall",
        enabled: true,
        botAppId: BOT_RD,
        includeNamePatterns: ["排障"],
      },
      {
        id: "ops-main",
        name: "Ops Bot",
        enabled: true,
        botAppId: BOT_OPS,
        includeNamePatterns: ["运营", "排障"],
      },
    ],
  });

  const follower = new ChatFollower({ store, client, config: cfg, nowFn: () => 5000 });
  await follower.seedBaseline();

  client.recentPages = [[
    { chat_id: "oc_base0001", name: "研发历史老群", chat_mode: "group", external: false },
    { chat_id: "oc_rd_only", name: "后端研发同步", chat_mode: "group", external: false },
    { chat_id: "oc_ops_only", name: "用户运营群", chat_mode: "group", external: false },
    { chat_id: "oc_both_01", name: "线上排障应急群", chat_mode: "group", external: false },
    { chat_id: "oc_secret1", name: "研发绝密群", chat_mode: "group", external: false },
    { chat_id: "oc_globaldeny1", name: "运营排障群", chat_mode: "group", external: false },
  ]];

  const res = await follower.pollOnce();
  assert.equal(res.invitesDone, 4);
  assert.deepEqual(client.inviteCalls, [
    { chatId: "oc_rd_only", botAppId: BOT_RD, dryRun: false },
    { chatId: "oc_ops_only", botAppId: BOT_OPS, dryRun: false },
    { chatId: "oc_both_01", botAppId: BOT_RD, dryRun: false },
    { chatId: "oc_both_01", botAppId: BOT_OPS, dryRun: false },
  ]);
  // oc_both_01 matched BOTH bots, yet listChatBots must only be called once per chat (3 total)!
  assert.equal(membersLookups, 3);

  assert.equal((await store.getChatBot("oc_both_01", BOT_RD)).ruleId, "rd-oncall");
  assert.equal((await store.getChatBot("oc_both_01", BOT_OPS)).ruleId, "ops-main");
  assert.equal((await store.getChatBot("oc_secret1", BOT_RD)).status, "skipped_filtered");
  assert.equal((await store.getChatBot("oc_globaldeny1", BOT_OPS)).status, "skipped_filtered");

  const botCounts = await store.botStatusCounts();
  assert.equal(botCounts[BOT_RD].invited, 2);
  assert.equal(botCounts[BOT_OPS].invited, 2);

  // Subsequent poll does zero work due to per-bot permanent memory.
  const res2 = await follower.pollOnce();
  assert.equal(res2.invitesDone, 0);
  assert.equal(res2.actions.length, 0);
});

test("FollowerStore migrates v1 state.json cleanly and keeps historical chats immune", async (t) => {
  const dir = makeTempDir(t);
  const statePath = join(dir, "state.json");
  const { writeFileSync } = await import("node:fs");
  writeFileSync(
    statePath,
    JSON.stringify({
      schemaVersion: 1,
      meta: { baselineSeeded: true, baselineSeededAt: 100, baselineCount: 1 },
      seenChats: {
        oc_hist_v1: { chatId: "oc_hist_v1", status: "baseline", detail: "initial_baseline" },
        oc_done_v1: { chatId: "oc_done_v1", status: "invited", detail: "auto_followed_owner" },
      },
      recentActions: [],
    }),
    "utf8"
  );

  const store = new FollowerStore(statePath);
  const client = new FakeLarkClient();
  client.recentPages = [[
    { chat_id: "oc_hist_v1", name: "Old V1 Base", chat_mode: "group", external: false },
    { chat_id: "oc_done_v1", name: "Old V1 Invited", chat_mode: "group", external: false },
    { chat_id: "oc_new_v2", name: "New V2 Group", chat_mode: "group", external: false },
  ]];

  const cfg = normalizeConfig({
    enabled: true,
    rules: [{ id: "r1", botAppId: BOT_ID, enabled: true }],
  });
  const follower = new ChatFollower({ store, client, config: cfg, nowFn: () => 6000 });
  const res = await follower.pollOnce();
  assert.equal(res.invitesDone, 1);
  assert.deepEqual(client.inviteCalls, [{ chatId: "oc_new_v2", botAppId: BOT_ID, dryRun: false }]);
});

test("transient 429 invite and 503 members failures retry with backoff and promote to terminal after budget", async (t) => {
  const dir = makeTempDir(t);
  const store = new FollowerStore(join(dir, "state.json"));
  const client = new FakeLarkClient();
  let now = 10_000;
  const cfg = normalizeConfig({ enabled: true, botAppId: BOT_ID, maxInvitesPerPoll: 10 });
  const follower = new ChatFollower({
    store,
    client,
    config: cfg,
    nowFn: () => now,
    maxTransientRetries: 3,
    retryBackoffSeconds: [60, 300, 900],
  });
  await follower.seedBaseline();

  client.inviteResponses.set("oc_rate0001", { ok: false, errorCode: "429", errorMessage: "too many requests" });
  client.membersErrors.set("oc_m5030001", new Error("503 service unavailable"));
  client.recentPages = [[
    { chat_id: "oc_rate0001", name: "Rate Limited", chat_mode: "group", external: false },
    { chat_id: "oc_m5030001", name: "Members 503", chat_mode: "group", external: false },
  ]];

  // Poll 1: transient failures recorded as retryable, not permanent.
  const r1 = await follower.pollOnce();
  assert.equal(r1.invitesDone, 0);
  assert.equal(r1.inviteAttempts, 1);
  assert.equal((await store.getChatBot("oc_rate0001", BOT_ID)).status, "retryable_invite_failed");
  assert.equal((await store.getChatBot("oc_m5030001", BOT_ID)).status, "retryable_members_error");

  // Within 60s backoff -> skipped without extra calls.
  now += 30;
  const rBackoff = await follower.pollOnce();
  assert.equal(rBackoff.actions.length, 0);
  assert.equal(client.inviteCalls.length, 1);

  // After backoff: oc_m5030001 recovers, oc_rate0001 fails a 2nd time.
  now += 40;
  client.membersErrors.delete("oc_m5030001");
  const r2 = await follower.pollOnce();
  assert.equal(r2.invitesDone, 1);
  assert.equal((await store.getChatBot("oc_m5030001", BOT_ID)).status, "invited");
  assert.equal((await store.getChatBot("oc_rate0001", BOT_ID)).status, "retryable_invite_failed");
  assert.equal((await store.getChatBot("oc_rate0001", BOT_ID)).attempts, 2);

  // After 2nd backoff (300s): 3rd failure exhausts budget -> terminal skipped_invite_failed.
  now += 301;
  const r3 = await follower.pollOnce();
  assert.equal(r3.invitesDone, 0);
  assert.equal((await store.getChatBot("oc_rate0001", BOT_ID)).status, "skipped_invite_failed");
  assert.equal((await store.getChatBot("oc_rate0001", BOT_ID)).attempts, 3);

  // Subsequent poll does NOT retry exhausted terminal skip.
  now += 10_000;
  const r4 = await follower.pollOnce();
  assert.equal(r4.actions.length, 0);
});

test("failed invites count against maxInvitesPerPoll so sustained failures cannot bypass cap", async (t) => {
  const dir = makeTempDir(t);
  const store = new FollowerStore(join(dir, "state.json"));
  const client = new FakeLarkClient();
  const cfg = normalizeConfig({ enabled: true, botAppId: BOT_ID, maxInvitesPerPoll: 5 });
  const follower = new ChatFollower({ store, client, config: cfg, nowFn: () => 20_000 });
  await follower.seedBaseline();

  const chats = [];
  for (let i = 1; i <= 12; i += 1) {
    const cid = `oc_fail${String(i).padStart(4, "0")}`;
    chats.push({ chat_id: cid, name: `Group ${i}`, chat_mode: "group", external: false });
    client.inviteResponses.set(cid, { ok: false, errorCode: "429", errorMessage: "rate limited" });
  }
  client.recentPages = [chats];

  const res = await follower.pollOnce();
  assert.equal(res.invitesDone, 0);
  assert.equal(res.inviteAttempts, 5);
  assert.equal(res.capReached, true);
  assert.equal(client.inviteCalls.length, 5);
});

test("persistent pollCursor prevents fixed-window starvation across active chats", async (t) => {
  const dir = makeTempDir(t);
  const store = new FollowerStore(join(dir, "state.json"));
  const client = new FakeLarkClient();

  // Construct 120 chats where the first 105 are baseline and #106 is a brand-new group.
  const all120 = [];
  for (let i = 1; i <= 120; i += 1) {
    all120.push({
      chat_id: `oc_act${String(i).padStart(4, "0")}`,
      name: `Active ${i}`,
      chat_mode: "group",
      external: false,
    });
  }
  client.allChats = all120.filter((_, idx) => idx !== 105);
  client.recentPages = [all120.slice(0, 50), all120.slice(50, 100), all120.slice(100, 120)];

  const cfg = normalizeConfig({
    enabled: true,
    botAppId: BOT_ID,
    pollPageSize: 50,
    pollPages: 2,
    maxInvitesPerPoll: 5,
  });
  const follower = new ChatFollower({ store, client, config: cfg, nowFn: () => 30_000 });
  await follower.seedBaseline();

  // Poll 1 scans pages 0..1 (chats 1..100) and saves cursor "2".
  const p1 = await follower.pollOnce();
  assert.equal(p1.scanned, 100);
  assert.equal(p1.invitesDone, 0);
  assert.equal(await store.getMeta("pollCursor"), "2");

  // Poll 2 resumes from cursor "2" (chats 101..120), discovers & invites #106, and resets cursor.
  const p2 = await follower.pollOnce();
  assert.equal(p2.scanned, 20);
  assert.equal(p2.invitesDone, 1);
  assert.deepEqual(client.inviteCalls, [{ chatId: "oc_act0106", botAppId: BOT_ID, dryRun: false }]);
  assert.equal(await store.getMeta("pollCursor"), "");
});

test("capReached mid-window preserves pollCursor so deferred chats are not skipped", async (t) => {
  const dir = makeTempDir(t);
  const store = new FollowerStore(join(dir, "state.json"));
  const client = new FakeLarkClient();

  const chats = [];
  for (let i = 1; i <= 11; i += 1) {
    chats.push({
      chat_id: `oc_win${String(i).padStart(4, "0")}`,
      name: `Win ${i}`,
      chat_mode: "group",
      external: false,
    });
  }
  client.recentPages = [chats.slice(0, 10), chats.slice(10, 11)];

  const cfg = normalizeConfig({
    enabled: true,
    botAppId: BOT_ID,
    pollPageSize: 10,
    pollPages: 1,
    maxInvitesPerPoll: 5,
  });
  const follower = new ChatFollower({ store, client, config: cfg, nowFn: () => 40_000 });
  await follower.seedBaseline();

  // Poll 1 invites 1..5 and hits cap -> cursor stays at "".
  const p1 = await follower.pollOnce();
  assert.equal(p1.invitesDone, 5);
  assert.equal(p1.capReached, true);
  assert.equal(await store.getMeta("pollCursor"), "");

  // Poll 2 invites 6..10 and finishes page 0 -> cursor advances to "1".
  const p2 = await follower.pollOnce();
  assert.equal(p2.invitesDone, 5);
  assert.equal(p2.capReached, false);
  assert.equal(await store.getMeta("pollCursor"), "1");

  // Poll 3 resumes at page 1, invites #11, resets cursor.
  const p3 = await follower.pollOnce();
  assert.equal(p3.invitesDone, 1);
  assert.equal(client.inviteCalls.length, 11);
  assert.equal(await store.getMeta("pollCursor"), "");
});
