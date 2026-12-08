/**
 * Configuration schema, multi-bot rule validation, and atomic 0600 persistence for chat-follower.
 *
 * Safe by default: `enabled: false` and `includeExternal: false`, so installing the
 * plugin never modifies any Feishu/Lark group until explicitly configured by the owner.
 *
 * Supports both:
 * - Multi-bot routing via `rules: [{ id, name, enabled, botAppId, ... }]` (v0.2.0+)
 * - Legacy single-bot config via top-level `botAppId` + `includeNamePatterns` (v0.1.0),
 *   automatically wrapped into a single effective rule when `rules` is empty.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

export const APP_ID_RE = /^cli_[a-zA-Z0-9]{4,64}$/;
export const CHAT_ID_RE = /^oc_[a-zA-Z0-9]{4,128}$/;
export const OPEN_ID_RE = /^ou_[a-zA-Z0-9_-]{6,128}$/;
export const RULE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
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
  rules: [],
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

function normalizeModes(raw, fallback = ["group", "topic"]) {
  const modes = uniqueStrings(raw ?? fallback, {
    maxLen: 32,
    validator: (m) => ALLOWED_CHAT_MODES.has(m.toLowerCase()),
  }).map((m) => m.toLowerCase());
  return modes.length ? modes : [...fallback];
}

export function normalizeRule(raw, index = 0) {
  const src = raw && typeof raw === "object" ? raw : {};
  const rawId = String(src.id ?? "").trim();
  const id = RULE_ID_RE.test(rawId) ? rawId : `rule-${index + 1}`;
  const name = String(src.name ?? "").trim().slice(0, 80) || id;
  const botAppId = String(src.botAppId ?? src.bot_app_id ?? "").trim();
  return {
    id,
    name,
    enabled: src.enabled === undefined ? true : Boolean(src.enabled),
    botAppId,
    includeExternal: Boolean(src.includeExternal ?? src.include_external),
    chatModes: normalizeModes(src.chatModes ?? src.chat_modes),
    excludeChatIds: uniqueStrings(src.excludeChatIds ?? src.exclude_chat_ids, {
      maxLen: 128,
      validator: (cid) => CHAT_ID_RE.test(cid),
    }),
    excludeNamePatterns: uniqueStrings(src.excludeNamePatterns ?? src.exclude_name_patterns, {
      maxLen: 160,
    }),
    includeNamePatterns: uniqueStrings(src.includeNamePatterns ?? src.include_name_patterns, {
      maxLen: 160,
    }),
  };
}

function normalizeRules(rawRules) {
  if (!Array.isArray(rawRules)) return [];
  const out = [];
  const usedIds = new Set();
  for (let i = 0; i < rawRules.length; i += 1) {
    const item = rawRules[i];
    if (!item || typeof item !== "object") continue;
    const rule = normalizeRule(item, i);
    let uniqueId = rule.id;
    let suffix = 2;
    while (usedIds.has(uniqueId)) {
      uniqueId = `${rule.id}-${suffix}`;
      suffix += 1;
    }
    rule.id = uniqueId;
    usedIds.add(uniqueId);
    out.push(rule);
  }
  return out;
}

export function normalizeConfig(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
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
    chatModes: normalizeModes(src.chatModes),
    excludeChatIds: uniqueStrings(src.excludeChatIds, {
      maxLen: 128,
      validator: (cid) => CHAT_ID_RE.test(cid),
    }),
    excludeNamePatterns: uniqueStrings(src.excludeNamePatterns, { maxLen: 160 }),
    includeNamePatterns: uniqueStrings(src.includeNamePatterns, { maxLen: 160 }),
    rules: normalizeRules(src.rules),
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

/**
 * Resolve active routing rules.
 *
 * - If `cfg.rules` is non-empty, it is the authoritative rule table.
 * - If `cfg.rules` is empty and legacy `cfg.botAppId` is set, synthesize a single
 *   `"default"` rule from the top-level fields for 100% v0.1.0 compatibility.
 */
export function resolveEffectiveRules(cfg) {
  if (Array.isArray(cfg.rules) && cfg.rules.length > 0) {
    return cfg.rules.map((r) => ({ ...r }));
  }
  if (cfg.botAppId) {
    return [
      {
        id: "default",
        name: "Default",
        enabled: true,
        botAppId: cfg.botAppId,
        includeExternal: Boolean(cfg.includeExternal),
        chatModes: normalizeModes(cfg.chatModes),
        excludeChatIds: [],
        excludeNamePatterns: [],
        includeNamePatterns: [...(cfg.includeNamePatterns || [])],
      },
    ];
  }
  return [];
}

export function validateConfig(cfg) {
  const errors = [];
  if (cfg.botAppId && !APP_ID_RE.test(cfg.botAppId)) {
    errors.push("botAppId must match cli_...");
  }
  if (cfg.ownerOpenId && !OPEN_ID_RE.test(cfg.ownerOpenId)) {
    errors.push("ownerOpenId must match ou_...");
  }

  const rules = Array.isArray(cfg.rules) ? cfg.rules : [];
  for (const rule of rules) {
    if (rule.botAppId && !APP_ID_RE.test(rule.botAppId)) {
      errors.push(`rule "${rule.id}": botAppId must match cli_...`);
    } else if (rule.enabled && !rule.botAppId) {
      errors.push(`rule "${rule.id}": botAppId (cli_...) is required when rule is enabled`);
    }
  }

  if (cfg.enabled) {
    const effective = resolveEffectiveRules(cfg);
    const activeValid = effective.filter((r) => r.enabled && APP_ID_RE.test(r.botAppId));
    if (activeValid.length === 0) {
      errors.push(
        rules.length > 0
          ? "at least one enabled rule with a valid botAppId (cli_...) is required when enabled=true"
          : "botAppId (cli_...) is required when enabled=true"
      );
    }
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
