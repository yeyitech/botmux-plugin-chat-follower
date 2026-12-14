import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import cliCommands from "../src/cli/index.js";

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST_RUNTIME = join(PLUGIN_ROOT, "dist", "chat-follower", "dist");

/**
 * Mirrors Botmux host `collectPluginCliCommands` + `runPluginCommandByName` dispatch
 * (`src/core/plugins/runtime.ts` & `src/cli.ts`), without `ctx.pluginHome` or
 * `BOTMUX_PLUGIN_HOME`, using only `pluginDir` (`<pluginHome>/dist`) and `api.settingsPath`.
 */
async function dispatchHostCli(mod, homeDir, api, commandName, args = [], extraCtx = {}) {
  const exported = mod.default ?? mod;
  const handler = exported?.[commandName];
  const handlerCtx = {
    runtime: "cli",
    pluginId: "chat-follower",
    pluginDir: join(homeDir, "dist"),
    packageName: "@yeyitech/botmux-plugin-chat-follower",
    version: "0.2.1",
    manifest: { schemaVersion: 1, id: "chat-follower" },
    args,
    api,
    ...extraCtx,
  };
  if (typeof handler === "function") return handler(handlerCtx, api);
  if (handler && typeof handler.run === "function") return handler.run(handlerCtx, api);
  throw new Error(`plugin_cli_handler_not_found:chat-follower:${commandName}`);
}

function makeHostApi(homeDir) {
  let cfg = {};
  return {
    runtime: "cli",
    settingsPath: join(homeDir, "settings.json"),
    config: {
      get: () => cfg,
      replace: (next) => {
        cfg = next;
      },
    },
  };
}

test("built CLI manifest and exports satisfy Botmux host run(ctx, api) contract", async () => {
  const manifest = JSON.parse(readFileSync(join(DIST_RUNTIME, "cli", "commands.json"), "utf8"));
  const builtMod = await import(pathToFileURL(join(DIST_RUNTIME, "cli", "index.js")).href);
  const exported = builtMod.default ?? builtMod;

  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.commands.length, 10);
  for (const entry of manifest.commands) {
    const handler = exported[entry.name];
    const valid = typeof handler === "function" || (handler && typeof handler.run === "function");
    assert.equal(valid, true, `command ${entry.name} must export function or { run(ctx, api) }`);
  }
});

test("CLI resolves pluginHome from pluginDir/settingsPath instead of cwd and runs all 10 commands via host contract", async (t) => {
  const sandbox = mkdtempSync(join(tmpdir(), "chat-follower-cli-host-"));
  const pluginHome = join(sandbox, "plugins", "chat-follower");
  const unrelatedCwd = join(sandbox, "unrelated-cwd");
  mkdirSync(join(pluginHome, "dist"), { recursive: true });
  mkdirSync(unrelatedCwd, { recursive: true });
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));

  const prevEnvHome = process.env.BOTMUX_PLUGIN_HOME;
  delete process.env.BOTMUX_PLUGIN_HOME;
  t.after(() => {
    if (prevEnvHome === undefined) delete process.env.BOTMUX_PLUGIN_HOME;
    else process.env.BOTMUX_PLUGIN_HOME = prevEnvHome;
  });

  const invited = [];
  const fakeClient = {
    allChats: [{ chat_id: "oc_hist0001", name: "Old Group", chat_mode: "group", external: false }],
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

  const api = makeHostApi(pluginHome);
  const run = (cmd, args = []) =>
    dispatchHostCli({ default: cliCommands }, pluginHome, api, cmd, args, { client: fakeClient });

  // Invalid bot rejected
  const bad = await run("chat-follower:configure", ["--bot", "wrong"]);
  assert.match(bad, /无效的 --bot/);

  // Configure valid bot + enable
  const configured = await run("chat-follower:configure", [
    "--bot", "cli_a1b2c3d4e5f60001",
    "--owner", "ou_1234567890abcdef",
    "--interval", "45",
    "--max-invites", "3",
    "--enable",
  ]);
  assert.match(configured, /enabled=true/);
  assert.match(configured, /interval=45s/);

  // Exclude & unexclude
  const ex1 = await run("chat-follower:exclude", ["oc_skip0001"]);
  assert.match(ex1, /已排除 oc_skip0001/);
  const ex2 = await run("chat-follower:exclude", ["oc_temp0002"]);
  assert.match(ex2, /共 2 个/);
  const unex = await run("chat-follower:unexclude", ["oc_temp0002"]);
  assert.match(unex, /已移除排除 oc_temp0002/);

  // Seed baseline -> state.json MUST land inside pluginHome, never cwd!
  const seedOut = JSON.parse(await run("chat-follower:seed"));
  assert.equal(seedOut.totalChats, 1);
  assert.equal(seedOut.newlyRecorded, 1);
  assert.equal(existsSync(join(pluginHome, "state.json")), true);
  assert.equal(existsSync(join(unrelatedCwd, "state.json")), false);

  // Dry-run poll
  const dryOut = JSON.parse(await run("chat-follower:poll", ["--dry-run"]));
  assert.equal(dryOut.invitesDone, 1);
  assert.equal(invited[0].dryRun, true);
  assert.equal(invited[0].chatId, "oc_live0001");

  // Live poll
  const liveOut = JSON.parse(await run("chat-follower:poll"));
  assert.equal(liveOut.invitesDone, 1);
  assert.equal(invited[1].dryRun, false);
  assert.equal(invited[1].chatId, "oc_live0001");

  // Retry refuses baseline chats, allows non-baseline chat reset
  const retryBase = await run("chat-follower:retry", ["oc_hist0001"]);
  assert.match(retryBase, /baseline_protected/);
  const retryLive = await run("chat-follower:retry", ["oc_live0001", "--bot", "cli_a1b2c3d4e5f60001"]);
  assert.match(retryLive, /已重置 oc_live0001/);

  // Re-poll invites oc_live0001 again after explicit retry reset
  const liveAgain = JSON.parse(await run("chat-follower:poll"));
  assert.equal(liveAgain.invitesDone, 1);

  // Status summary
  const status = JSON.parse(await run("chat-follower:status"));
  assert.equal(status.config.enabled, true);
  assert.equal(status.config.excludeChatIdsCount, 1);
  assert.equal(status.store.baselineSeeded, true);
  assert.equal(status.store.counts.baseline, 1);
  assert.equal(status.store.counts.skipped_filtered, 1);
  assert.equal(status.store.counts.invited, 1);

  // Rule management CLI commands: rule-add, rules, rule-remove
  const add1 = await run("chat-follower:rule-add", [
    "--id", "rd-ops",
    "--name", "R&D Ops",
    "--bot", "cli_rd000000000001",
    "--include", "研发,排障",
    "--exclude", "HR",
  ]);
  assert.match(add1, /已新增规则 rd-ops/);

  const add2 = await run("chat-follower:rule-add", [
    "--id", "ops-bot",
    "--bot", "cli_ops00000000002",
    "--include", "运营",
  ]);
  assert.match(add2, /共 2 条规则/);

  const rulesJson = JSON.parse(await run("chat-follower:rules"));
  assert.equal(rulesJson.mode, "multi-rule");
  assert.equal(rulesJson.rules.length, 2);

  const rem = await run("chat-follower:rule-remove", ["ops-bot"]);
  assert.match(rem, /已删除规则 ops-bot/);
  const rulesAfter = JSON.parse(await run("chat-follower:rules"));
  assert.equal(rulesAfter.rules.length, 1);
});

test("CLI resolves pluginHome from pluginDir alone when api.settingsPath is absent", async (t) => {
  const sandbox = mkdtempSync(join(tmpdir(), "chat-follower-cli-pdir-"));
  const pluginHome = join(sandbox, "plugins", "chat-follower");
  mkdirSync(join(pluginHome, "dist"), { recursive: true });
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));

  const prevEnvHome = process.env.BOTMUX_PLUGIN_HOME;
  delete process.env.BOTMUX_PLUGIN_HOME;
  t.after(() => {
    if (prevEnvHome === undefined) delete process.env.BOTMUX_PLUGIN_HOME;
    else process.env.BOTMUX_PLUGIN_HOME = prevEnvHome;
  });

  const api = {
    config: { get: () => ({}), replace: () => {} },
  };
  const fakeClient = {
    async listAllChats() {
      return [{ chat_id: "oc_only0001", name: "Only", chat_mode: "group", external: false }];
    },
  };
  const out = JSON.parse(
    await dispatchHostCli({ default: cliCommands }, pluginHome, api, "chat-follower:seed", [], {
      client: fakeClient,
    })
  );
  assert.equal(out.totalChats, 1);
  assert.equal(existsSync(join(pluginHome, "state.json")), true);
});
