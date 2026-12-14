import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { writeConfigFile } from "../src/core/config.js";
import { createFollowerServer } from "../src/service/server.js";

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST_PKG = join(PLUGIN_ROOT, "dist", "chat-follower");

test("build output contains Botmux installable package layout and CLI manifest", () => {
  const manifestPath = join(DIST_PKG, "package.json");
  const cliManifestPath = join(DIST_PKG, "dist", "cli", "commands.json");
  assert.equal(existsSync(manifestPath), true, "run scripts/build.mjs before tests");
  assert.equal(existsSync(cliManifestPath), true);
  assert.equal(existsSync(join(DIST_PKG, "dist", "service", "index.js")), true);
  assert.equal(existsSync(join(DIST_PKG, "dist", "service", "server.js")), true);
  assert.equal(existsSync(join(DIST_PKG, "dist", "server", "settings.js")), true);
  assert.equal(existsSync(join(DIST_PKG, "dist", "dashboard", "index.js")), true);

  const pkg = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.equal(pkg.botmux.id, "chat-follower");
  assert.equal(pkg.botmux.schemaVersion, 1);

  const cliManifest = JSON.parse(readFileSync(cliManifestPath, "utf8"));
  assert.equal(cliManifest.schemaVersion, 1);
  const names = cliManifest.commands.map((c) => c.name);
  assert.deepEqual(names, [
    "chat-follower:status",
    "chat-follower:configure",
    "chat-follower:rules",
    "chat-follower:rule-add",
    "chat-follower:rule-remove",
    "chat-follower:seed",
    "chat-follower:poll",
    "chat-follower:retry",
    "chat-follower:exclude",
    "chat-follower:unexclude",
  ]);
});

test("HTTP host service serves /health, /status, /poll with Bearer guard and live config reload", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "chat-follower-srv-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const configPath = join(dir, "config.json");
  const statePath = join(dir, "state.json");
  const invited = [];
  const fakeClient = {
    async listAllChats() {
      return [{ chat_id: "oc_seed0001", name: "Existing", chat_mode: "group", external: false }];
    },
    async listChatsPage() {
      return {
        chats: [
          { chat_id: "oc_seed0001", name: "Existing", chat_mode: "group", external: false },
          { chat_id: "oc_fresh001", name: "Fresh Group", chat_mode: "group", external: false },
        ],
        hasMore: false,
        pageToken: "",
      };
    },
    async listChatBots() {
      return new Set();
    },
    async inviteBot(chatId, botAppId, { dryRun }) {
      invited.push({ chatId, botAppId, dryRun });
      return { ok: true, data: {} };
    },
  };

  const { server, stopLoop } = createFollowerServer({
    configPath,
    statePath,
    token: "secret-test-token",
    clientFactory: () => fakeClient,
    autoLoop: false,
  });

  await new Promise((res) => server.listen(0, "127.0.0.1", res));
  t.after(() => {
    stopLoop();
    return new Promise((res) => server.close(res));
  });

  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  // /health does not require auth and shows safe-by-default paused/idle config.
  const h1 = await fetch(`${base}/health`).then((r) => r.json());
  assert.equal(h1.ok, true);
  assert.equal(h1.enabled, false);

  // /status requires Bearer token when configured.
  const unauth = await fetch(`${base}/status`);
  assert.equal(unauth.status, 401);

  const authHeaders = { authorization: "Bearer secret-test-token" };
  const s1 = await fetch(`${base}/status`, { headers: authHeaders }).then((r) => r.json());
  assert.equal(s1.ok, true);
  assert.equal(s1.store.baselineSeeded, false);

  // Live-update config.json without restarting the HTTP server.
  await writeConfigFile(configPath, {
    enabled: true,
    dryRun: false,
    botAppId: "cli_a1b2c3d4e5f60001",
  });

  // Trigger manual dry-run poll first.
  const pDry = await fetch(`${base}/poll?dryRun=1`, {
    method: "POST",
    headers: authHeaders,
  }).then((r) => r.json());
  assert.equal(pDry.ok, true);
  assert.equal(pDry.outcome.invitesDone, 1);
  assert.equal(invited[0].dryRun, true);

  // Trigger live poll -> invites Fresh Group and persists state.
  const pLive = await fetch(`${base}/poll`, {
    method: "POST",
    headers: authHeaders,
  }).then((r) => r.json());
  assert.equal(pLive.ok, true);
  assert.equal(pLive.outcome.invitesDone, 1);
  assert.equal(invited[1].dryRun, false);
  assert.equal(invited[1].chatId, "oc_fresh001");

  const s2 = await fetch(`${base}/status`, { headers: authHeaders }).then((r) => r.json());
  assert.equal(s2.config.enabled, true);
  assert.equal(s2.config.effectiveRulesCount, 1);
  assert.deepEqual(s2.config.activeBots, ["cli_a1b2c3d4e5f60001"]);
  assert.equal(s2.store.baselineSeeded, true);
  assert.equal(s2.store.counts.baseline, 1);
  assert.equal(s2.store.counts.invited, 1);
  assert.equal(s2.store.botCounts["cli_a1b2c3d4e5f60001"].invited, 1);

  // Cross-origin requests are rejected even with valid Bearer token (CSRF defense).
  const crossOrigin = await fetch(`${base}/poll`, {
    method: "POST",
    headers: { ...authHeaders, origin: "https://evil.example" },
  });
  assert.equal(crossOrigin.status, 403);
});

test("HTTP host service fails closed on /status and /poll when token is unconfigured", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "chat-follower-notoken-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let polled = false;
  const { server, stopLoop } = createFollowerServer({
    configPath: join(dir, "config.json"),
    statePath: join(dir, "state.json"),
    token: "",
    clientFactory: () => ({
      async listAllChats() {
        polled = true;
        return [];
      },
      async listChatsPage() {
        polled = true;
        return { chats: [], hasMore: false, pageToken: "" };
      },
    }),
    autoLoop: false,
  });

  await new Promise((res) => server.listen(0, "127.0.0.1", res));
  t.after(() => {
    stopLoop();
    return new Promise((res) => server.close(res));
  });

  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  const health = await fetch(`${base}/health`).then((r) => r.json());
  assert.equal(health.ok, true);
  assert.equal(health.authConfigured, false);

  const st = await fetch(`${base}/status`);
  assert.equal(st.status, 503);
  const poll = await fetch(`${base}/poll`, { method: "POST" });
  assert.equal(poll.status, 503);
  assert.equal(polled, false);
});
