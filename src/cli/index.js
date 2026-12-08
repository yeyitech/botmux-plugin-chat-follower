/**
 * Operational CLI subcommands for Botmux Chat Follower plugin (v0.2.0).
 */
import { join } from "node:path";
import {
  APP_ID_RE,
  CHAT_ID_RE,
  OPEN_ID_RE,
  RULE_ID_RE,
  normalizeConfig,
  normalizeRule,
  resolveEffectiveRules,
  validateConfig,
} from "../core/config.js";
import { FollowerStore } from "../core/store.js";
import { LarkCliAdapter } from "../core/lark-cli.js";
import { ChatFollower } from "../core/follower.js";

function pluginPaths(ctx) {
  const home = ctx?.pluginHome || process.env.BOTMUX_PLUGIN_HOME || ".";
  return {
    home,
    statePath: join(home, "state.json"),
  };
}

function getConfig(ctx) {
  return normalizeConfig(ctx.api.config.get() || {});
}

function parseFlags(args) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    const token = String(args[i]);
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = args[i + 1];
      if (next !== undefined && !String(next).startsWith("--")) {
        flags[key] = String(next);
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
}

function splitCsv(raw) {
  if (raw === undefined || raw === true) return [];
  return String(raw)
    .split(/[,\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function createFollower(ctx, cfg) {
  const { statePath } = pluginPaths(ctx);
  const store = new FollowerStore(statePath);
  const client = ctx.client || new LarkCliAdapter({ larkCli: cfg.larkCli, profile: cfg.larkProfile });
  return {
    store,
    follower: new ChatFollower({ store, client, config: cfg }),
  };
}

export default {
  "chat-follower:status": {
    description: "查看自动跟随配置、多 Bot 规则、基线状态与历史动作计数",
    async handler(ctx) {
      const cfg = getConfig(ctx);
      const { store } = createFollower(ctx, cfg);
      const summary = await store.summary();
      const effectiveRules = resolveEffectiveRules(cfg);
      const activeBots = [...new Set(effectiveRules.filter((r) => r.enabled && r.botAppId).map((r) => r.botAppId))];
      return JSON.stringify(
        {
          config: {
            enabled: cfg.enabled,
            dryRun: cfg.dryRun,
            botAppId: cfg.botAppId || "(unset)",
            rulesCount: cfg.rules.length,
            effectiveRulesCount: effectiveRules.length,
            activeBots,
            larkCli: cfg.larkCli,
            larkProfile: cfg.larkProfile || "(default)",
            includeExternal: cfg.includeExternal,
            chatModes: cfg.chatModes,
            excludeChatIdsCount: cfg.excludeChatIds.length,
            excludeNamePatterns: cfg.excludeNamePatterns,
            includeNamePatterns: cfg.includeNamePatterns,
            intervalSeconds: cfg.intervalSeconds,
            maxInvitesPerPoll: cfg.maxInvitesPerPoll,
          },
          store: summary,
        },
        null,
        2
      );
    },
  },

  "chat-follower:configure": {
    description:
      "配置自动跟随参数：chat-follower:configure [--bot cli_xxx] [--enable|--disable] [--dry-run|--live] [--lark-cli path] [--profile name] [--owner ou_xxx] [--interval 30] [--max-invites 5]",
    async handler(ctx, args) {
      const { flags } = parseFlags(args);
      const current = getConfig(ctx);
      const patch = { ...current };

      if (flags.bot) {
        if (!APP_ID_RE.test(String(flags.bot))) {
          return `无效的 --bot（需为 cli_...）：${flags.bot}`;
        }
        patch.botAppId = String(flags.bot);
      }
      if (flags.owner !== undefined) {
        const oid = String(flags.owner === true ? "" : flags.owner).trim();
        if (oid && !OPEN_ID_RE.test(oid)) {
          return `无效的 --owner（需为 ou_...）：${oid}`;
        }
        patch.ownerOpenId = oid;
      }
      if (flags["lark-cli"]) patch.larkCli = String(flags["lark-cli"]);
      if (flags.profile !== undefined) {
        patch.larkProfile = String(flags.profile === true ? "" : flags.profile);
      }
      if (flags.interval !== undefined) patch.intervalSeconds = Number(flags.interval);
      if (flags["max-invites"] !== undefined) patch.maxInvitesPerPoll = Number(flags["max-invites"]);
      if (flags.enable) patch.enabled = true;
      if (flags.disable) patch.enabled = false;
      if (flags["dry-run"]) patch.dryRun = true;
      if (flags.live) patch.dryRun = false;
      if (flags["include-external"]) patch.includeExternal = true;
      if (flags["internal-only"]) patch.includeExternal = false;

      const normalized = normalizeConfig(patch);
      const errors = validateConfig(normalized);
      if (errors.length) {
        return `配置校验失败：${errors.join("；")}`;
      }
      ctx.api.config.replace(normalized);
      const effective = resolveEffectiveRules(normalized);
      return `已更新配置：enabled=${normalized.enabled}, dryRun=${normalized.dryRun}, botAppId=${normalized.botAppId || "(unset)"}, rules=${effective.length}, interval=${normalized.intervalSeconds}s`;
    },
  },

  "chat-follower:rules": {
    description: "列出当前生效的多 Bot 路由规则（含单 Bot 兜底状态）",
    async handler(ctx) {
      const cfg = getConfig(ctx);
      const effective = resolveEffectiveRules(cfg);
      return JSON.stringify(
        {
          mode: cfg.rules.length > 0 ? "multi-rule" : (cfg.botAppId ? "legacy-single-bot" : "unconfigured"),
          rules: effective,
        },
        null,
        2
      );
    },
  },

  "chat-follower:rule-add": {
    description:
      "新增或更新一条 Bot 路由规则：chat-follower:rule-add --id <id> --bot <cli_xxx> [--name <名称>] [--include \"关键词1,关键词2\"] [--exclude \"排除1,排除2\"] [--exclude-chat \"oc_...\"] [--modes \"group,topic\"] [--include-external|--internal-only] [--enable|--disable]",
    async handler(ctx, args) {
      const { flags } = parseFlags(args);
      const id = String(flags.id || "").trim();
      if (!RULE_ID_RE.test(id)) {
        return "无效或缺失 --id（仅支持字母、数字、.、_、-，最多 64 字符）";
      }
      const current = getConfig(ctx);
      const existing = current.rules.find((r) => r.id === id);
      const botAppId = String(flags.bot || existing?.botAppId || "").trim();
      if (!APP_ID_RE.test(botAppId)) {
        return `无效或缺失 --bot（需为 cli_...）：${botAppId || "(empty)"}`;
      }

      const nextRule = normalizeRule({
        ...(existing || {}),
        id,
        name: flags.name ? String(flags.name) : (existing?.name || id),
        botAppId,
        enabled: flags.disable ? false : (flags.enable ? true : (existing?.enabled ?? true)),
        includeExternal: flags["include-external"]
          ? true
          : (flags["internal-only"] ? false : Boolean(existing?.includeExternal)),
        chatModes: flags.modes !== undefined ? splitCsv(flags.modes) : (existing?.chatModes || ["group", "topic"]),
        includeNamePatterns:
          flags.include !== undefined ? splitCsv(flags.include) : (existing?.includeNamePatterns || []),
        excludeNamePatterns:
          flags.exclude !== undefined ? splitCsv(flags.exclude) : (existing?.excludeNamePatterns || []),
        excludeChatIds:
          flags["exclude-chat"] !== undefined ? splitCsv(flags["exclude-chat"]) : (existing?.excludeChatIds || []),
      });

      const others = current.rules.filter((r) => r.id !== id);
      const nextCfg = normalizeConfig({ ...current, rules: [...others, nextRule] });
      const errors = validateConfig(nextCfg);
      if (errors.length) {
        return `规则校验失败：${errors.join("；")}`;
      }
      ctx.api.config.replace(nextCfg);
      return `已${existing ? "更新" : "新增"}规则 ${nextRule.id} -> ${nextRule.botAppId}（enabled=${nextRule.enabled}, include=${JSON.stringify(nextRule.includeNamePatterns)}，当前共 ${nextCfg.rules.length} 条规则）。`;
    },
  },

  "chat-follower:rule-remove": {
    description: "按规则 ID 删除一条路由规则：chat-follower:rule-remove <id>",
    async handler(ctx, args) {
      const { positional } = parseFlags(args);
      const id = String(positional[0] || "").trim();
      if (!id) {
        return "用法：chat-follower:rule-remove <rule_id>";
      }
      const current = getConfig(ctx);
      const remaining = current.rules.filter((r) => r.id !== id);
      if (remaining.length === current.rules.length) {
        return `未找到规则：${id}`;
      }
      const nextCfg = normalizeConfig({ ...current, rules: remaining });
      if (validateConfig(nextCfg).length) {
        nextCfg.enabled = false;
      }
      ctx.api.config.replace(nextCfg);
      return `已删除规则 ${id}（剩余 ${nextCfg.rules.length} 条规则，enabled=${nextCfg.enabled}）。`;
    },
  },

  "chat-follower:seed": {
    description: "立即扫描并记录现有全部群作为基线（不对历史群补拉）",
    async handler(ctx) {
      const cfg = getConfig(ctx);
      const { follower } = createFollower(ctx, cfg);
      const summary = await follower.seedBaseline();
      return JSON.stringify(summary, null, 2);
    },
  },

  "chat-follower:poll": {
    description: "立即执行一次轮询：chat-follower:poll [--dry-run]",
    async handler(ctx, args) {
      const { flags } = parseFlags(args);
      const cfg = getConfig(ctx);
      const errors = validateConfig({ ...cfg, enabled: true });
      if (errors.length) {
        return `配置未就绪：${errors.join("；")}`;
      }
      const { store, follower } = createFollower(ctx, cfg);
      const seeded = Boolean(await store.getMeta("baselineSeeded", false));
      if (!seeded) {
        await follower.seedBaseline();
      }
      const res = await follower.pollOnce({ dryRunOverride: flags["dry-run"] ? true : null });
      return JSON.stringify(res, null, 2);
    },
  },

  "chat-follower:exclude": {
    description: "将群 ID 加入全局排除名单：chat-follower:exclude <chat_id>",
    async handler(ctx, args) {
      const { positional } = parseFlags(args);
      const chatId = String(positional[0] || "").trim();
      if (!CHAT_ID_RE.test(chatId)) {
        return "用法：chat-follower:exclude <oc_...>";
      }
      const cfg = getConfig(ctx);
      const next = normalizeConfig({
        ...cfg,
        excludeChatIds: [...cfg.excludeChatIds, chatId],
      });
      ctx.api.config.replace(next);
      return `已排除 ${chatId}（当前共 ${next.excludeChatIds.length} 个全局排除群）。`;
    },
  },

  "chat-follower:unexclude": {
    description: "从全局排除名单移除群 ID：chat-follower:unexclude <chat_id>",
    async handler(ctx, args) {
      const { positional } = parseFlags(args);
      const chatId = String(positional[0] || "").trim();
      if (!CHAT_ID_RE.test(chatId)) {
        return "用法：chat-follower:unexclude <oc_...>";
      }
      const cfg = getConfig(ctx);
      const next = normalizeConfig({
        ...cfg,
        excludeChatIds: cfg.excludeChatIds.filter((id) => id !== chatId),
      });
      ctx.api.config.replace(next);
      return `已移除排除 ${chatId}（当前共 ${next.excludeChatIds.length} 个全局排除群）。`;
    },
  },
};
