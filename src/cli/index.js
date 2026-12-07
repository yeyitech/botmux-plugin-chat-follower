/**
 * Operational CLI subcommands for Botmux Chat Follower plugin.
 */
import { join } from "node:path";
import {
  APP_ID_RE,
  CHAT_ID_RE,
  OPEN_ID_RE,
  normalizeConfig,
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
    description: "查看自动跟随配置、基线状态与历史动作计数",
    async handler(ctx) {
      const cfg = getConfig(ctx);
      const { store } = createFollower(ctx, cfg);
      const summary = await store.summary();
      return JSON.stringify(
        {
          config: {
            enabled: cfg.enabled,
            dryRun: cfg.dryRun,
            botAppId: cfg.botAppId || "(unset)",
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
      return `已更新配置：enabled=${normalized.enabled}, dryRun=${normalized.dryRun}, botAppId=${normalized.botAppId || "(unset)"}, interval=${normalized.intervalSeconds}s`;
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
    description: "将群 ID 加入排除名单：chat-follower:exclude <chat_id>",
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
      return `已排除 ${chatId}（当前共 ${next.excludeChatIds.length} 个排除群）。`;
    },
  },

  "chat-follower:unexclude": {
    description: "从排除名单移除群 ID：chat-follower:unexclude <chat_id>",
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
      return `已移除排除 ${chatId}（当前共 ${next.excludeChatIds.length} 个排除群）。`;
    },
  },
};
