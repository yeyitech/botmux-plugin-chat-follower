import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import cliCommands from "../src/cli/index.js";

function makeContext(t, client) {
  const dir = mkdtempSync(join(tmpdir(), "chat-follower-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let cfg = {};
  return {
    pluginHome: dir,
    client,
    api: {
      config: {
        get: () => cfg,
        replace: (next) => { cfg = next; },
      },
    },
  };
}

test("CLI configure, exclude/unexclude, seed, poll, and status work end-to-end", async (t) => {
  const invited = [];
  const fakeClient = {
    allChats: [
      { chat_id: "oc_hist0001", name: "Old Group", chat_mode: "group", external: false },
    ],
    recentChats: [
      { chat_id: "oc_hist0001", name: "Old Group", chat_mode: "group", external: false },
      { chat_id: "oc_skip0001", name: "Excluded Group", chat_mode: "group", external: false },
      { chat_id: "oc_live0001", name: "New Project Group", chat_mode: "group", external: false },
    ],
    async listAllChats() {
      return this.allChats;
    },
    async listChatsPage() {
      return { chats: this.recentChats, hasMore: false, pageToken: "" };
    },
    async listChatBots() {
      return new Set();
    },
    async inviteBot(chatId, botAppId, { dryRun }) {
      invited.push({ chatId, botAppId, dryRun });
      return { ok: true, data: {} };
    },
  };

  const ctx = makeContext(t, fakeClient);

  // Invalid bot rejected
  const bad = await cliCommands["chat-follower:configure"].handler(ctx, ["--bot", "wrong"]);
  assert.match(bad, /无效的 --bot/);

  // Configure valid bot + enable
  const configured = await cliCommands["chat-follower:configure"].handler(ctx, [
    "--bot", "cli_a1b2c3d4e5f60001",
    "--owner", "ou_1234567890abcdef",
    "--interval", "45",
    "--max-invites", "3",
    "--enable",
  ]);
  assert.match(configured, /enabled=true/);
  assert.match(configured, /interval=45s/);

  // Exclude & unexclude
  const ex1 = await cliCommands["chat-follower:exclude"].handler(ctx, ["oc_skip0001"]);
  assert.match(ex1, /已排除 oc_skip0001/);
  const ex2 = await cliCommands["chat-follower:exclude"].handler(ctx, ["oc_temp0002"]);
  assert.match(ex2, /共 2 个/);
  const unex = await cliCommands["chat-follower:unexclude"].handler(ctx, ["oc_temp0002"]);
  assert.match(unex, /已移除排除 oc_temp0002/);

  // Seed baseline
  const seedOut = JSON.parse(await cliCommands["chat-follower:seed"].handler(ctx, []));
  assert.equal(seedOut.totalChats, 1);
  assert.equal(seedOut.newlyRecorded, 1);

  // Dry-run poll
  const dryOut = JSON.parse(await cliCommands["chat-follower:poll"].handler(ctx, ["--dry-run"]));
  assert.equal(dryOut.invitesDone, 1);
  assert.equal(invited[0].dryRun, true);
  assert.equal(invited[0].chatId, "oc_live0001");

  // Live poll
  const liveOut = JSON.parse(await cliCommands["chat-follower:poll"].handler(ctx, []));
  assert.equal(liveOut.invitesDone, 1);
  assert.equal(invited[1].dryRun, false);
  assert.equal(invited[1].chatId, "oc_live0001");

  // Status summary
  const status = JSON.parse(await cliCommands["chat-follower:status"].handler(ctx, []));
  assert.equal(status.config.enabled, true);
  assert.equal(status.config.excludeChatIdsCount, 1);
  assert.equal(status.store.baselineSeeded, true);
  assert.equal(status.store.counts.baseline, 1);
  assert.equal(status.store.counts.skipped_filtered, 1);
  assert.equal(status.store.counts.invited, 1);

  // Rule management CLI commands: rule-add, rules, rule-remove
  const add1 = await cliCommands["chat-follower:rule-add"].handler(ctx, [
    "--id", "rd-ops",
    "--name", "R&D Ops",
    "--bot", "cli_rd000000000001",
    "--include", "研发,排障",
    "--exclude", "HR",
  ]);
  assert.match(add1, /已新增规则 rd-ops/);

  const add2 = await cliCommands["chat-follower:rule-add"].handler(ctx, [
    "--id", "ops-bot",
    "--bot", "cli_ops00000000002",
    "--include", "运营",
  ]);
  assert.match(add2, /共 2 条规则/);

  const rulesJson = JSON.parse(await cliCommands["chat-follower:rules"].handler(ctx, []));
  assert.equal(rulesJson.mode, "multi-rule");
  assert.equal(rulesJson.rules.length, 2);

  const rem = await cliCommands["chat-follower:rule-remove"].handler(ctx, ["ops-bot"]);
  assert.match(rem, /已删除规则 ops-bot/);
  const rulesAfter = JSON.parse(await cliCommands["chat-follower:rules"].handler(ctx, []));
  assert.equal(rulesAfter.rules.length, 1);
});
