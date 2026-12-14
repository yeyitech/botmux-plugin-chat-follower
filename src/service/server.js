/**
 * Host service for Botmux Chat Follower plugin.
 *
 * Exposes loopback-only HTTP endpoints:
 *   GET  /health  -> liveness & high-level state (no secrets)
 *   GET  /status  -> detailed config summary + baseline + status counts (fail-closed Bearer auth)
 *   POST /poll    -> trigger an immediate poll (fail-closed Bearer auth)
 *
 * Security invariants:
 * - Binds strictly to 127.0.0.1.
 * - Rejects non-loopback `Host` headers (DNS-rebinding defense) and any browser `Origin`
 *   header on privileged endpoints (CSRF defense).
 * - Fails closed (`503 auth_token_unconfigured`) when `BOTMUX_PLUGIN_CARD_ACTION_TOKEN` is
 *   unset, and compares Bearer tokens with `crypto.timingSafeEqual`.
 *
 * Reloads `config.json` on every cycle so Dashboard or CLI changes take effect
 * immediately without restarting the service.
 */
import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readConfigFile, resolveEffectiveRules, validateConfig } from "../core/config.js";
import { FollowerStore } from "../core/store.js";
import { LarkAuthError, LarkCliAdapter } from "../core/lark-cli.js";
import { ChatFollower } from "../core/follower.js";

const PORT = Number(process.env.PORT || 9362);
const TOKEN = process.env.BOTMUX_PLUGIN_CARD_ACTION_TOKEN || "";
const HOME = process.env.BOTMUX_PLUGIN_HOME || ".";
const CONFIG_PATH = join(HOME, "config.json");
const STATE_PATH = join(HOME, "state.json");

const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;

function log(event, fields = {}) {
  process.stdout.write(
    JSON.stringify({ ts: new Date().toISOString(), plugin: "chat-follower", event, ...fields }) + "\n"
  );
}

function sendJson(res, code, body) {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function tokensEqual(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function isAllowedLoopbackHost(hostHeader) {
  if (!hostHeader) return true;
  return LOOPBACK_HOST_RE.test(String(hostHeader).trim());
}

function parseBearerToken(authHeader) {
  const raw = String(authHeader || "");
  if (!raw.startsWith("Bearer ")) return "";
  return raw.slice(7);
}

export function createFollowerServer({
  configPath = CONFIG_PATH,
  statePath = STATE_PATH,
  token = TOKEN,
  clientFactory = (cfg) => new LarkCliAdapter({ larkCli: cfg.larkCli, profile: cfg.larkProfile }),
  autoLoop = true,
} = {}) {
  const expectedToken = String(token || "").trim();
  const store = new FollowerStore(statePath);
  const runtime = {
    state: "idle",
    lastError: "",
    lastAuthError: "",
    lastOutcome: null,
    pollInFlight: false,
  };
  let stopped = false;
  let timer = null;

  async function runCycle({ manual = false, dryRunOverride = null } = {}) {
    if (runtime.pollInFlight) {
      return { ok: false, skipped: true, reason: "poll_in_flight" };
    }
    runtime.pollInFlight = true;
    try {
      const cfg = await readConfigFile(configPath, { createIfMissing: true });
      if (!cfg.enabled && !manual) {
        runtime.state = "paused";
        runtime.lastError = "";
        return { ok: true, paused: true, nextDelaySeconds: cfg.intervalSeconds };
      }
      const errors = validateConfig(manual ? { ...cfg, enabled: true } : cfg);
      if (errors.length) {
        runtime.state = "misconfigured";
        runtime.lastError = errors.join("; ");
        return { ok: false, reason: runtime.lastError, nextDelaySeconds: Math.max(cfg.intervalSeconds, 60) };
      }

      const client = clientFactory(cfg);
      const follower = new ChatFollower({ store, client, config: cfg, logFn: log });
      const seeded = Boolean(await store.getMeta("baselineSeeded", false));
      if (!seeded) {
        await follower.seedBaseline();
      }
      const outcome = await follower.pollOnce({ dryRunOverride });
      runtime.state = cfg.dryRun ? "dry_run" : "running";
      runtime.lastError = "";
      runtime.lastAuthError = "";
      runtime.lastOutcome = outcome;
      return { ok: true, outcome, nextDelaySeconds: cfg.intervalSeconds };
    } catch (err) {
      if (err instanceof LarkAuthError) {
        runtime.state = "auth_error";
        runtime.lastAuthError = err.message;
        runtime.lastError = err.message;
        log("auth_error", { error: err.message });
        try {
          const cfg = await readConfigFile(configPath);
          const follower = new ChatFollower({ store, client: clientFactory(cfg), config: cfg, logFn: log });
          await follower.maybeNotifyAuthFailure(err.message);
        } catch {
          // Best-effort DM notification only.
        }
        return { ok: false, authError: true, reason: err.message, nextDelaySeconds: 300 };
      }
      const msg = `${err?.name || "Error"}:${String(err?.message || err).slice(0, 200)}`;
      runtime.state = "error";
      runtime.lastError = msg;
      log("poll_error", { error: msg });
      return { ok: false, reason: msg, nextDelaySeconds: 60 };
    } finally {
      runtime.pollInFlight = false;
    }
  }

  function scheduleNext(delaySeconds) {
    if (stopped || !autoLoop) return;
    const ms = Math.max(1000, Math.round(Number(delaySeconds || 30) * 1000));
    timer = setTimeout(async () => {
      if (stopped) return;
      const res = await runCycle();
      scheduleNext(res.nextDelaySeconds || 30);
    }, ms);
    timer.unref?.();
  }

  const server = createServer(async (req, res) => {
    if (!isAllowedLoopbackHost(req.headers.host)) {
      return sendJson(res, 403, { error: "forbidden_host" });
    }

    let url;
    try {
      url = new URL(req.url || "/", "http://127.0.0.1");
    } catch {
      return sendJson(res, 400, { error: "invalid_url" });
    }

    if (req.method === "GET" && url.pathname === "/health") {
      const cfg = await readConfigFile(configPath, { createIfMissing: true });
      return sendJson(res, 200, {
        ok: true,
        enabled: cfg.enabled,
        dryRun: cfg.dryRun,
        state: runtime.state,
        authConfigured: Boolean(expectedToken),
        lastError: runtime.lastError || null,
      });
    }

    if (req.headers.origin) {
      return sendJson(res, 403, { error: "forbidden_origin" });
    }

    if (!expectedToken) {
      return sendJson(res, 503, { error: "auth_token_unconfigured" });
    }

    const presented = parseBearerToken(req.headers.authorization);
    if (!tokensEqual(presented, expectedToken)) {
      return sendJson(res, 401, { error: "unauthorized" });
    }

    if (req.method === "GET" && url.pathname === "/status") {
      const cfg = await readConfigFile(configPath, { createIfMissing: true });
      const summary = await store.summary();
      const effectiveRules = resolveEffectiveRules(cfg);
      const activeBots = [...new Set(effectiveRules.filter((r) => r.enabled && r.botAppId).map((r) => r.botAppId))];
      return sendJson(res, 200, {
        ok: true,
        runtime: { ...runtime },
        config: {
          enabled: cfg.enabled,
          dryRun: cfg.dryRun,
          botAppId: cfg.botAppId,
          rulesCount: cfg.rules.length,
          effectiveRulesCount: effectiveRules.length,
          activeBots,
          rules: effectiveRules.map((r) => ({
            id: r.id,
            name: r.name,
            enabled: r.enabled,
            botAppId: r.botAppId,
            includeExternal: r.includeExternal,
            chatModes: r.chatModes,
            excludeChatIdsCount: r.excludeChatIds.length,
            excludeNamePatterns: r.excludeNamePatterns,
            includeNamePatterns: r.includeNamePatterns,
          })),
          larkCli: cfg.larkCli,
          larkProfile: cfg.larkProfile,
          includeExternal: cfg.includeExternal,
          chatModes: cfg.chatModes,
          excludeChatIdsCount: cfg.excludeChatIds.length,
          excludeNamePatterns: cfg.excludeNamePatterns,
          includeNamePatterns: cfg.includeNamePatterns,
          intervalSeconds: cfg.intervalSeconds,
          maxInvitesPerPoll: cfg.maxInvitesPerPoll,
        },
        store: summary,
      });
    }

    if (req.method === "POST" && url.pathname === "/poll") {
      const dryRunOverride = url.searchParams.get("dryRun") === "1" ? true : null;
      const result = await runCycle({ manual: true, dryRunOverride });
      return sendJson(res, result.ok ? 200 : 400, result);
    }

    return sendJson(res, 404, { error: "not_found" });
  });

  function startLoop() {
    if (!autoLoop || stopped) return;
    runCycle().then((res) => scheduleNext(res.nextDelaySeconds || 30));
  }

  function stopLoop() {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  return { server, store, runCycle, startLoop, stopLoop };
}

const isMain = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { server, startLoop, stopLoop } = createFollowerServer();
  const shutdown = (sig) => {
    log("shutdown_signal", { signal: sig });
    stopLoop();
    server.close(() => process.exit(0));
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  server.listen(PORT, "127.0.0.1", () => {
    log("listening", { host: "127.0.0.1", port: PORT });
    startLoop();
  });
}
