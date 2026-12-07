/**
 * Botmux Dashboard settings adapter for chat-follower.
 *
 * Reads and writes plugin-private `config.json` via `api.config`. The background
 * service reloads `config.json` on every cycle, so changes take effect immediately
 * without restarting Botmux.
 */
import {
  APP_ID_RE,
  CHAT_ID_RE,
  OPEN_ID_RE,
  normalizeConfig,
  validateConfig,
} from "../core/config.js";

function readRaw(api) {
  return normalizeConfig(api.config.get() || {});
}

function parseLines(raw) {
  return String(raw ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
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
    interval_seconds: cfg.intervalSeconds,
    max_invites_per_poll: cfg.maxInvitesPerPoll,
  };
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

  const chatModes = String(input.chat_modes ?? current.chatModes.join(","))
    .split(/[,\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  const next = normalizeConfig({
    ...current,
    enabled: Boolean(input.enabled),
    dryRun: Boolean(input.dry_run),
    botAppId,
    larkCli,
    larkProfile,
    ownerOpenId,
    includeExternal: Boolean(input.include_external),
    chatModes: chatModes.length ? chatModes : ["group", "topic"],
    excludeChatIds,
    excludeNamePatterns: parseLines(
      input.exclude_name_patterns ?? current.excludeNamePatterns.join("\n")
    ),
    includeNamePatterns: parseLines(
      input.include_name_patterns ?? current.includeNamePatterns.join("\n")
    ),
    intervalSeconds: input.interval_seconds ?? current.intervalSeconds,
    maxInvitesPerPoll: input.max_invites_per_poll ?? current.maxInvitesPerPoll,
  });

  if (botAppId && !APP_ID_RE.test(botAppId)) {
    rejected.push(`invalid bot_app_id: ${botAppId}`);
    next.botAppId = current.botAppId;
    next.enabled = false;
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
