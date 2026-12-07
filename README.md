# Chat Follower — Botmux 社区插件

当你加入一个新的飞书 / Lark 群聊时，自动把你的个人助理 Bot 拉进该群。

本插件完全独立、**默认关闭**、**不回溯历史群**、**默认不拉入外部群**，基于官方 `lark-cli --as user` 运行，零第三方运行时依赖，可直接作为社区插件安装、配置并在 Botmux Dashboard 中开关与调参。

---

## 适用场景与边界

- **适用**：你在公司内部高频加入新项目群 / 排障群 / 协作群，希望自己的个人 Bot 自动入群旁听或随时可 `@` 呼出，而不必每次手动拉机器人。
- **不适用 / 边界**：
  - 本插件需要**用户态飞书授权**（`lark-cli auth login`），因为它必须查询「当前用户新加入了哪些群」并以用户身份邀请机器人入群。
  - 这与 `agent-router`（单入口 Bot 通过斜杠命令转发给多个 headless Agent）是正交能力：本插件负责「把 Bot 自动带进新群」，不拦截群消息、也不改变 Botmux 消息消费机制。
  - **强烈建议将目标 Bot 的群聊回复策略设为「仅被 @ 时回复」**，避免自动入群后产生噪音。

---

## 安全与克制默认项

| 护栏 | 默认值 | 说明 |
| --- | --- | --- |
| 默认关闭 | `enabled: false` | 安装后不会执行任何群操作，直到你显式填入 `botAppId` 并开启。 |
| 首次建基线 | 自动执行 | 首次启动前先扫描现有全部群聊并记为 `baseline`，**绝不对历史老群补拉**。 |
| 排除外部群 | `includeExternal: false` | 跨租户 / 外部群默认永久跳过，防止把内部 Bot 拉入客户或外部合作群。 |
| 群模式限制 | `["group", "topic"]` | 仅对 `chat_status == "normal"` 的普通群 / 话题群生效。 |
| 黑白名单过滤 | `excludeChatIds` / `excludeNamePatterns` / `includeNamePatterns` | 支持按群 ID 排除、按群名关键词排除、或仅跟随匹配关键词的群。 |
| 永久跳过记忆 | `state.json` (0600) | 外部群、命中过滤、无拉人权限、需群主审批、无效 Bot 等结果均只记录一次，不反复重试骚扰。 |
| 单次限流 | `maxInvitesPerPoll: 5` | 每次轮询最多邀请 5 个新群，防止异常场景瞬间批量拉群。 |
| Dry-Run 演练 | `dryRun: false` | 开启后仅预览将会邀请哪些群，不真正拉人也不写入 `invited` 状态。 |
| 鉴权失效提醒 | 12 小时冷却 | 可选配置 `ownerOpenId`；当用户态 `lark-cli` token 过期时，通过 Bot 私信提醒一次。 |

---

## 前置条件

1. Botmux `>= 3.59.0`，Node.js `>= 22`。
2. 本机已安装飞书官方 `lark-cli`，并已完成用户态登录且具备以下 **User Scope**：
   - `im:chat:read`（列出当前用户所在群）
   - `im:chat.members:read`（检查群内是否已有目标 Bot）
   - `im:chat.members:write_only`（将目标 Bot 邀请进群）
3. 如需启用「用户态授权失效时 Bot 私信提醒」，`lark-cli` 还需配置可用 Bot 身份（`im:message:send_as_bot`）。

检查登录状态：

```bash
lark-cli auth status
```

---

## 安装与构建

### 从 Botmux 插件市场安装

```bash
botmux plugin install chat-follower
botmux plugin enable chat-follower
```

### 从源码构建并本地安装

```bash
git clone https://github.com/yeyitech/botmux-plugin-chat-follower.git
cd botmux-plugin-chat-follower
npm run build
botmux plugin install ./dist/chat-follower
botmux plugin enable chat-follower
```

---

## 配置方式

配置保存在插件私有目录 `${BOTMUX_PLUGIN_HOME}/config.json`（权限 `0600`），状态保存在 `${BOTMUX_PLUGIN_HOME}/state.json`（权限 `0600`）。后台服务每轮自动热读取 `config.json`，修改后无需重启 Botmux。

### 方式一：Botmux Dashboard

打开 Botmux Dashboard → 插件 → **Chat Follower（自动跟群）**，填写：

1. **目标 Bot App ID**（如 `cli_a1b2c3d4e5f60001`）
2. 可选填写排除群 ID、排除群名关键词、仅包含群名关键词、授权失效提醒 `owner_open_id`
3. 建议先勾选 **Dry-Run 演练模式** 并开启 **启用自动跟群**，观察 `/status` 或 CLI 输出确认符合预期后再切回正式模式。

### 方式二：CLI 子命令

```bash
# 1. 配置目标 Bot 并先开 dry-run
botmux chat-follower:configure --bot cli_a1b2c3d4e5f60001 --dry-run --enable

# 2. 手动建立一次基线（首次 poll 也会自动建基线）
botmux chat-follower:seed

# 3. 演练一次轮询
botmux chat-follower:poll --dry-run

# 4. 确认无误后切为正式模式
botmux chat-follower:configure --live --enable

# 5. 管理排除群
botmux chat-follower:exclude oc_1234567890abcdef
botmux chat-follower:unexclude oc_1234567890abcdef

# 6. 查看当前配置与状态统计
botmux chat-follower:status
```

### 方式三：直接编辑 `config.json`

参考 [config.example.json](./config.example.json)：

```json
{
  "enabled": false,
  "dryRun": true,
  "botAppId": "cli_a1b2c3d4e5f60001",
  "larkCli": "lark-cli",
  "larkProfile": "",
  "ownerOpenId": "",
  "includeExternal": false,
  "chatModes": ["group", "topic"],
  "excludeChatIds": [],
  "excludeNamePatterns": ["外部", "客户", "HR"],
  "includeNamePatterns": [],
  "intervalSeconds": 30,
  "pollPageSize": 50,
  "pollPages": 2,
  "maxInvitesPerPoll": 5,
  "authAlertCooldownSeconds": 43200
}
```

---

## 本地 HTTP 观测端点

Host Service 仅监听 `127.0.0.1:9362`（可通过环境变量 `PORT` 覆盖）：

- `GET /health`：返回存活状态、`enabled`、`dryRun`、`state`、`lastError`（不含凭据）。
- `GET /status`：返回脱敏配置摘要、基线状态、各动作计数与最近 50 条动作记录（当注入 `BOTMUX_PLUGIN_CARD_ACTION_TOKEN` 时校验 Bearer token）。
- `POST /poll`（可选 `?dryRun=1`）：手动立即触发一次轮询（校验 Bearer token）。

---

## 本地测试

```bash
npm test
```

测试完全离线，不依赖真实飞书账号或网络，覆盖：

- 首次建基线幂等与历史群不补拉；
- 内部新群自动拉入、外部群默认跳过与显式允许；
- 不支持的群模式/状态、群 ID 排除、群名排除/仅包含过滤；
- Bot 已在群、需群主审批、无效 Bot ID、无权限/接口失败的永久跳过记忆；
- 单次邀请上限与 Dry-Run 不落库语义；
- 用户态鉴权异常时的冷却期私信告警；
- Dashboard Settings 读写与非法输入校验；
- CLI 全部 6 个子命令；
- 构建产物结构校验与真实回环 HTTP 服务（`/health`、`/status`、`/poll`、Bearer 鉴权、配置热重载）。

---

## License

[MIT](./LICENSE)
