/**
 * Safe subprocess wrapper around the official `lark-cli` binary.
 *
 * Uses `--as user` (owner UAT with auto-refresh) to list joined chats, inspect bot
 * membership, and invite the configured bot by `app_id`. Optionally uses `--as bot`
 * to send a throttled DM alert to the owner if user auth expires.
 */
import { spawn } from "node:child_process";

export class LarkAuthError extends Error {
  constructor(message) {
    super(message);
    this.name = "LarkAuthError";
  }
}

export function extractJsonObject(raw) {
  const text = String(raw ?? "").trim();
  if (!text) throw new Error("empty_cli_output");
  const idx = text.indexOf("{");
  if (idx < 0) throw new Error(`non_json_cli_output:${text.slice(0, 120)}`);
  // Walk balanced JSON object in case lark-cli appends progress/notice text.
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = idx; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        const parsed = JSON.parse(text.slice(idx, i + 1));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("cli_output_not_object");
        }
        return parsed;
      }
    }
  }
  const parsed = JSON.parse(text.slice(idx));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("cli_output_not_object");
  }
  return parsed;
}

function defaultRunProcess(bin, argv, { env, timeoutMs }) {
  return new Promise((resolve) => {
    const child = spawn(bin, argv, { stdio: ["ignore", "pipe", "pipe"], env });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ status: -1, stdout, stderr: err.message, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ status: code ?? -1, stdout, stderr, timedOut });
    });
  });
}

export class LarkCliAdapter {
  constructor({
    larkCli = "lark-cli",
    profile = "",
    runner = defaultRunProcess,
    timeoutMs = 30_000,
    pageDelayMs = 150,
  } = {}) {
    this.larkCli = String(larkCli || "lark-cli").trim() || "lark-cli";
    this.profile = String(profile || "").trim();
    this.runner = runner;
    this.timeoutMs = Number(timeoutMs) || 30_000;
    this.pageDelayMs = Math.max(0, Number(pageDelayMs) || 0);
  }

  async _run(args, { timeoutMs = this.timeoutMs } = {}) {
    const argv = [];
    if (this.profile) argv.push("--profile", this.profile);
    argv.push(...args);
    const env = {
      ...process.env,
      LARKSUITE_CLI_NO_UPDATE_NOTIFIER: "1",
      LARKSUITE_CLI_NO_SKILLS_NOTIFIER: "1",
    };
    const proc = await this.runner(this.larkCli, argv, { env, timeoutMs });
    if (proc.timedOut) {
      throw new Error(`lark_cli_timeout:${args.slice(0, 2).join(" ")}`);
    }
    const raw = proc.stdout || proc.stderr || "";
    const payload = extractJsonObject(raw);
    if (!payload.ok) {
      const err = payload.error && typeof payload.error === "object" ? payload.error : {};
      const etype = String(err.type || "");
      const subtype = String(err.subtype || "");
      const msg = String(err.message || `exit_${proc.status}`);
      const code = String(err.code || "");
      if (
        etype === "authorization" ||
        etype === "authentication" ||
        subtype === "missing_scope" ||
        subtype === "token_expired" ||
        subtype === "not_logged_in"
      ) {
        throw new LarkAuthError(`${etype}/${subtype}:${msg.slice(0, 180)}`);
      }
      return { ok: false, errorCode: code, errorType: etype, errorMessage: msg, raw: payload };
    }
    return payload;
  }

  async listChatsPage({ sort = "active_time", pageSize = 50, pageToken = "" } = {}) {
    const clamped = Math.max(1, Math.min(100, Math.round(Number(pageSize) || 50)));
    const args = [
      "im", "+chat-list",
      "--as", "user",
      "--sort", sort,
      "--page-size", String(clamped),
      "--format", "json",
    ];
    if (pageToken) args.push("--page-token", pageToken);
    const res = await this._run(args);
    if (!res.ok) {
      throw new Error(`chat_list_failed:${res.errorCode}:${res.errorMessage}`);
    }
    const data = res.data || {};
    return {
      chats: Array.isArray(data.chats) ? data.chats : [],
      hasMore: Boolean(data.has_more),
      pageToken: String(data.page_token || ""),
    };
  }

  async listAllChats({ pageSize = 100, maxPages = 200 } = {}) {
    const all = [];
    const seen = new Set();
    let token = "";
    for (let page = 0; page < maxPages; page += 1) {
      const { chats, hasMore, pageToken } = await this.listChatsPage({
        sort: "create_time",
        pageSize,
        pageToken: token,
      });
      for (const c of chats) {
        const cid = String(c?.chat_id || "").trim();
        if (cid && !seen.has(cid)) {
          seen.add(cid);
          all.push(c);
        }
      }
      if (!hasMore || !pageToken) return all;
      token = pageToken;
      if (this.pageDelayMs > 0) {
        await new Promise((r) => setTimeout(r, this.pageDelayMs));
      }
    }
    throw new Error(`baseline_pagination_exceeded_max_pages:${maxPages}`);
  }

  async listChatBots(chatId) {
    const res = await this._run([
      "im", "+chat-members-list",
      "--chat-id", chatId,
      "--as", "user",
      "--member-types", "bot",
      "--page-all",
      "--format", "json",
    ]);
    if (!res.ok) {
      throw new Error(`members_list_failed:${res.errorCode}:${res.errorMessage}`);
    }
    const bots = Array.isArray(res.data?.bots) ? res.data.bots : [];
    return new Set(
      bots.map((b) => String(b?.app_id || "").trim()).filter(Boolean)
    );
  }

  async inviteBot(chatId, botAppId, { dryRun = false } = {}) {
    const args = [
      "im", "chat.members", "create",
      "--as", "user",
      "--params", JSON.stringify({ chat_id: chatId, member_id_type: "app_id", succeed_type: 0 }),
      "--data", JSON.stringify({ id_list: [botAppId] }),
      "--format", "json",
    ];
    if (dryRun) args.push("--dry-run");
    return this._run(args);
  }

  async notifyOwnerBotDm(ownerOpenId, text) {
    try {
      const res = await this._run([
        "im", "+messages-send",
        "--as", "bot",
        "--user-id", ownerOpenId,
        "--text", text,
        "--format", "json",
      ]);
      return Boolean(res.ok);
    } catch {
      return false;
    }
  }
}
