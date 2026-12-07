/**
 * Configuration schema, validation, and atomic 0600 persistence for chat-follower.
 *
 * Safe by default: `enabled: false` and `includeExternal: false`, so installing the
 * plugin never modifies any Feishu/Lark group until explicitly configured by the owner.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

export const APP_ID_RE = /^cli_[a-zA-Z0-9]{4,64}$/;
export const CHAT_ID_RE = /^oc_[a-zA-Z0-9]{4,128}$/;
export const OPEN_ID_RE = /^ou_[a-zA-Z0-9_-]{6,128}$/;
export const ALLOWED_CHAT_MODES = new Set(["group", "topic"]);

export const DEFAULTS = Object.freeze({
  enabled: false,
  dryRun: false,
  botAppId: "",
  larkCli: "lark-cli",
  larkProfile: "",
  ownerOpenId: "",
  includeExternal: false,
  chatModes: ["group", "topic"],
  excludeChatIds: [],
  excludeNamePatterns: [],
  includeNamePatterns: [],
  intervalSeconds: 30,
  pollPageSize: 50,
  pollPages: 2,
  maxInvitesPerPoll: 5,
  authAlertCooldownSeconds: 12 * 3600,
});

function clampInt(raw, fallback, min, max) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function uniqueStrings(raw, { maxLen = 200, validator = null } = {}) {
  const items = Array.isArray(raw) ? raw : [];
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const val = String(item ?? "").trim().slice(0, maxLen);
    if (!val || seen.has(val)) continue;
    if (validator && !validator(val)) continue;
    seen.add(val);
    out.push(val);
  }
  return out;
}

export function normalizeConfig(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const modes = uniqueStrings(src.chatModes ?? DEFAULTS.chatModes, {
    maxLen: 32,
    validator: (m) => ALLOWED_CHAT_MODES.has(m.toLowerCase()),
  }).map((m) => m.toLowerCase());

  const botAppId = String(src.botAppId ?? "").trim();
  const ownerOpenId = String(src.ownerOpenId ?? "").trim();
  const larkCli = String(src.larkCli ?? DEFAULTS.larkCli).trim() || DEFAULTS.larkCli;
  const larkProfile = String(src.larkProfile ?? "").trim();

  return {
    enabled: Boolean(src.enabled),
    dryRun: Boolean(src.dryRun),
    botAppId,
    larkCli,
    larkProfile,
    ownerOpenId,
    includeExternal: Boolean(src.includeExternal),
    chatModes: modes.length ? modes : ["group", "topic"],
    excludeChatIds: uniqueStrings(src.excludeChatIds, {
      maxLen: 128,
      validator: (cid) => CHAT_ID_RE.test(cid),
    }),
    excludeNamePatterns: uniqueStrings(src.excludeNamePatterns, { maxLen: 160 }),
    includeNamePatterns: uniqueStrings(src.includeNamePatterns, { maxLen: 160 }),
    intervalSeconds: clampInt(src.intervalSeconds, DEFAULTS.intervalSeconds, 10, 3600),
    pollPageSize: clampInt(src.pollPageSize, DEFAULTS.pollPageSize, 10, 100),
    pollPages: clampInt(src.pollPages, DEFAULTS.pollPages, 1, 10),
    maxInvitesPerPoll: clampInt(src.maxInvitesPerPoll, DEFAULTS.maxInvitesPerPoll, 1, 20),
    authAlertCooldownSeconds: clampInt(
      src.authAlertCooldownSeconds,
      DEFAULTS.authAlertCooldownSeconds,
      300,
      7 * 86400
    ),
  };
}

export function validateConfig(cfg) {
  const errors = [];
  if (cfg.botAppId && !APP_ID_RE.test(cfg.botAppId)) {
    errors.push("botAppId must match cli_...");
  }
  if (cfg.enabled && !APP_ID_RE.test(cfg.botAppId)) {
    errors.push("botAppId (cli_...) is required when enabled=true");
  }
  if (cfg.ownerOpenId && !OPEN_ID_RE.test(cfg.ownerOpenId)) {
    errors.push("ownerOpenId must match ou_...");
  }
  return errors;
}

export async function readConfigFile(configPath, { createIfMissing = false } = {}) {
  try {
    const raw = JSON.parse(await readFile(configPath, "utf8"));
    return normalizeConfig(raw);
  } catch (err) {
    if (err && err.code === "ENOENT" && createIfMissing) {
      const initial = normalizeConfig(DEFAULTS);
      await writeConfigFile(configPath, initial);
      return initial;
    }
    return normalizeConfig(DEFAULTS);
  }
}

export async function writeConfigFile(configPath, cfg) {
  const normalized = normalizeConfig(cfg);
  await mkdir(dirname(configPath), { recursive: true, mode: 0o700 });
  const tmp = `${configPath}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(normalized, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  await rename(tmp, configPath);
  return normalized;
}
