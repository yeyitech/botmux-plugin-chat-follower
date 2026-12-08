/**
 * Botmux Dashboard settings adapter for chat-follower (v0.2.0 multi-bot rules).
 *
 * Reads and writes plugin-private `config.json` via `api.config`. The background
 * service reloads `config.json` on every cycle, so changes take effect immediately
 * without restarting Botmux.
 */
import {
  APP_ID_RE,
  CHAT_ID_RE,
  OPEN_ID_RE,
  RULE_ID_RE,
  normalizeConfig,
  validateConfig,
} from "../core/config.js";

function readRaw(api) {
  return normalizeConfig(api.config.get() || {});
}

function parseLines(raw) {
  if (Array.isArray(raw)) {
    return raw.map((line) => String(line ?? "").trim()).filter((line) => line && !line.startsWith("#"));
  }
  return String(raw ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
}

function parseModes(raw, fallback = ["group", "topic"]) {
  const list = Array.isArray(raw)
    ? raw.map((s) => String(s ?? "").trim().toLowerCase()).filter(Boolean)
    : String(raw ?? "")
        .split(/[,\s]+/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
  return list.length ? list : [...fallback];
}

function serializeRuleForUi(rule) {
  return {
    id: rule.id,
    name: rule.name,
    enabled: Boolean(rule.enabled),
    bot_app_id: rule.botAppId,
    include_external: Boolean(rule.includeExternal),
    chat_modes: (rule.chatModes || ["group", "topic"]).join(", "),
    exclude_chat_ids: (rule.excludeChatIds || []).join("\n"),
    exclude_name_patterns: (rule.excludeNamePatterns || []).join("\n"),
    include_name_patterns: (rule.includeNamePatterns || []).join("\n"),
  };
}

export function getSettings(api) {
  const cfg = readRaw(api);
  return {
    enabled: cfg.enabled,
    dry_run: cfg.dryRun,
    bot_app_id: cfg.botAppId,
    lark_cli: cfg.larkCli,
    lark_profile: cfg.larkProfile,
    owner_open_id: cfg.ownerOpenId,
    include_external: cfg.includeExternal,
    chat_modes: cfg.chatModes.join(", "),
    exclude_chat_ids: cfg.excludeChatIds.join("\n"),
    exclude_name_patterns: cfg.excludeNamePatterns.join("\n"),
    include_name_patterns: cfg.includeNamePatterns.join("\n"),
    rules: cfg.rules.map(serializeRuleForUi),
    interval_seconds: cfg.intervalSeconds,
    max_invites_per_poll: cfg.maxInvitesPerPoll,
  };
}

function parseIncomingRules(rawRules, currentRules, rejected) {
  if (rawRules === undefined) return currentRules;
  let arr = rawRules;
  if (typeof rawRules === "string") {
    const trimmed = rawRules.trim();
    if (!trimmed) return [];
    try {
      arr = JSON.parse(trimmed);
    } catch {
      rejected.push("invalid rules JSON");
      return currentRules;
    }
  }
  if (!Array.isArray(arr)) {
    rejected.push("rules must be an array");
    return currentRules;
  }

  const parsed = [];
  for (let i = 0; i < arr.length; i += 1) {
    const item = arr[i];
    if (!item || typeof item !== "object") {
      rejected.push(`rule[${i}]: must be an object`);
      continue;
    }
    const rawId = String(item.id ?? "").trim();
    if (rawId && !RULE_ID_RE.test(rawId)) {
      rejected.push(`rule[${i}]: invalid id "${rawId}" (fallback assigned)`);
    }
    const ruleLabel = RULE_ID_RE.test(rawId) ? rawId : `rule-${i + 1}`;
    const rawBot = String(item.bot_app_id ?? item.botAppId ?? "").trim();
    let botAppId = rawBot;
    let enabled = item.enabled === undefined ? true : Boolean(item.enabled);
    if (rawBot && !APP_ID_RE.test(rawBot)) {
      rejected.push(`rule "${ruleLabel}": invalid bot_app_id: ${rawBot}`);
      botAppId = "";
      enabled = false;
    }

    const rawExcludeCids = parseLines(item.exclude_chat_ids ?? item.excludeChatIds ?? "");
    const excludeChatIds = [];
    for (const cid of rawExcludeCids) {
      if (!CHAT_ID_RE.test(cid)) {
        rejected.push(`rule "${ruleLabel}": invalid chat_id: ${cid}`);
        continue;
      }
      excludeChatIds.push(cid);
    }

    parsed.push({
      id: ruleLabel,
      name: String(item.name ?? "").trim() || ruleLabel,
      enabled,
      botAppId,
      includeExternal: Boolean(item.include_external ?? item.includeExternal),
      chatModes: parseModes(item.chat_modes ?? item.chatModes ?? "group, topic"),
      excludeChatIds,
      excludeNamePatterns: parseLines(item.exclude_name_patterns ?? item.excludeNamePatterns ?? ""),
      includeNamePatterns: parseLines(item.include_name_patterns ?? item.includeNamePatterns ?? ""),
    });
  }
  return parsed;
}

export function saveSettings(api, value) {
  const input = value && typeof value === "object" ? value : {};
  const current = readRaw(api);
  const rejected = [];

  const botAppId = String(input.bot_app_id ?? current.botAppId).trim();
  const ownerOpenId = String(input.owner_open_id ?? current.ownerOpenId).trim();
  const larkCli = String(input.lark_cli ?? current.larkCli).trim() || "lark-cli";
  const larkProfile = String(input.lark_profile ?? current.larkProfile).trim();

  const rawChatIds = parseLines(input.exclude_chat_ids ?? current.excludeChatIds.join("\n"));
  const excludeChatIds = [];
  for (const cid of rawChatIds) {
    if (!CHAT_ID_RE.test(cid)) {
      rejected.push(`invalid chat_id: ${cid}`);
      continue;
    }
    excludeChatIds.push(cid);
  }

  const rules = parseIncomingRules(input.rules, current.rules, rejected);

  const next = normalizeConfig({
    ...current,
    enabled: Boolean(input.enabled),
    dryRun: Boolean(input.dry_run),
    botAppId,
    larkCli,
    larkProfile,
    ownerOpenId,
    includeExternal: Boolean(input.include_external),
    chatModes: parseModes(input.chat_modes ?? current.chatModes),
    excludeChatIds,
    excludeNamePatterns: parseLines(
      input.exclude_name_patterns ?? current.excludeNamePatterns.join("\n")
    ),
    includeNamePatterns: parseLines(
      input.include_name_patterns ?? current.includeNamePatterns.join("\n")
    ),
    rules,
    intervalSeconds: input.interval_seconds ?? current.intervalSeconds,
    maxInvitesPerPoll: input.max_invites_per_poll ?? current.maxInvitesPerPoll,
  });

  if (botAppId && !APP_ID_RE.test(botAppId)) {
    rejected.push(`invalid bot_app_id: ${botAppId}`);
    next.botAppId = current.botAppId;
    if (next.rules.length === 0) {
      next.enabled = false;
    }
  }
  if (ownerOpenId && !OPEN_ID_RE.test(ownerOpenId)) {
    rejected.push(`invalid owner_open_id: ${ownerOpenId}`);
    next.ownerOpenId = current.ownerOpenId;
  }

  const errors = validateConfig(next);
  if (errors.length) {
    next.enabled = false;
    rejected.push(...errors);
  }

  api.config.replace(next);
  const saved = getSettings(api);
  return rejected.length ? { ...saved, rejected } : saved;
}
