# Chat Follower — Botmux 社区插件（v0.2.1）

当你加入一个新的飞书 / Lark 群聊时，按**单 Bot 兜底**或**多 Bot 路由规则**自动把对应的助理 Bot 拉进该群（例如：研发/排障群自动拉入研发 Bot，产品/运营群自动拉入运营 Bot，命中多个规则的群按 Bot 去重分别拉入）。

本插件完全独立、**默认关闭**、**不回溯历史群**、**默认不拉入外部群**，基于官方 `lark-cli --as user` 运行，零第三方运行时依赖，可直接作为社区插件安装、配置并在 Botmux Dashboard 中可视化维护规则。

---

## 适用场景与边界

- **适用**：
  - 个人单 Bot 随身跟随：任意新内部群自动拉入你的个人助理 Bot；
  - 多 Bot 分群路由（`v0.2.0`）：同一份用户态 `lark-cli` 会话，按群名关键词、群类型、外部群策略把不同 Bot 精准拉入不同新群。
- **不适用 / 边界**：
  - 本插件需要**用户态飞书授权**（`lark-cli auth login`），因为它必须查询「当前用户新加入了哪些群」并以用户身份邀请机器人入群。
  - 这与 `agent-router`（单入口 Bot 通过斜杠命令转发给多个 headless Agent）是正交能力：本插件负责「把 Bot 自动带进新群」，不拦截群消息、也不改变 Botmux 消息消费机制。
  - **强烈建议将目标 Bot 的群聊回复策略设为「仅被 @ 时回复」**，避免自动入群后产生噪音。

---

## 安全与克制默认项

| 护栏 | 默认值 | 说明 |
| --- | --- | --- |
| 默认关闭 | `enabled: false` | 安装后不会执行任何群操作，直到你显式配置规则或 `botAppId` 并开启。 |
| 首次建基线 | 自动执行 | 首次启动前先扫描现有全部群聊并记为 `baseline`，**绝不对历史老群补拉**（新增规则也不会回溯历史群）。 |
| 排除外部群 | `includeExternal: false` | 跨租户 / 外部群默认永久跳过，也可在单条规则里按需单独放行。 |
| 全局安全黑名单 | `excludeChatIds` / `excludeNamePatterns` | 顶层排除群 ID 与排除群名关键词对**所有规则**生效，防止误拉敏感群（如 HR、客户群）。 |
| 按 Bot 失败分流与记忆 | `state.json` v2 (`0600`) | 每个 `(chatId, botAppId)` 独立记录结果（自动兼容迁移 v1 状态）：外部群、未命中过滤、无权限、需审批、无效 Bot 等终态永久跳过；429/5xx/超时等瞬时故障按指数退避最多重试 3 次后转终态，也可通过 `chat-follower:retry` 手动重置非基线群；同群多 Bot 复用一次成员列表查询。 |
| 单次限流 | `maxInvitesPerPoll: 5` | 每轮轮询所有 Bot 合计最多发起 5 次 `inviteBot` 调用（含失败尝试），防止异常或限流场景批量请求。 |
| 持久化游标分页 | 自动推进 | 跨轮保存 `pollCursor` 顺序推进扫描窗口，避免活跃群超过单轮窗口时尾部新群被永久饥饿；触及单轮上限时不越过未处理项。 |
| Dry-Run 演练 | `dryRun: false` | 开启后仅预览每个新群将按哪条规则邀请哪个 Bot，不真正拉人也不写入 `invited` 状态。 |
| 鉴权失效提醒 | 12 小时冷却 | 可选配置 `ownerOpenId`；当用户态 `lark-cli` token 过期时，通过 Bot 私信提醒一次。 |

---

## 前置条件

1. Botmux `>= 3.59.38`（支持 GitHub Release 分发安装与固定端口服务回环令牌注入），Node.js `>= 22`。
2. 本机已安装飞书官方 `lark-cli`，并已完成用户态登录且具备以下 **User Scope**：
   - `im:chat:read`（列出当前用户所在群）
   - `im:chat.members:read`（检查群内是否已有目标 Bot）
   - `im:chat.members:write_only`（将目标 Bot 邀请进群）
3. 如需启用「用户态授权失效时 Bot 私信提醒」，`lark-cli` 还需配置可用 Bot 身份（`im:message:send_as_bot`）。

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

### 路由语义说明

- 当 `rules` 非空时，按 `rules` 中的启用规则执行路由；
- 当 `rules` 为空且填写了顶层 `botAppId` 时，自动兼容 `v0.1.0` 单 Bot 模式；
- 多条规则指向**同一个 `botAppId`** 时采用 **OR 语义**（命中任一条即拉入该 Bot 一次）；
- 多条规则指向**不同 `botAppId`** 且同一新群同时命中时，分别邀请对应 Bot（群成员列表仅查询一次）；
- 顶层 `excludeChatIds` 与 `excludeNamePatterns` 作为全局黑名单对所有规则兜底生效。

### 方式一：Botmux Dashboard

打开 Botmux Dashboard → 插件 → **Chat Follower（自动跟随进群）**：

1. 点击 **「+ 新增规则」** 为每个需要自动跟群的 Bot 添加一条规则（填写规则 ID、名称、目标 Bot App ID、仅匹配群名关键词、规则内排除关键词/群 ID、是否允许外部群）；
2. 或不添加规则，直接在下方填写单个 **目标 Bot App ID**（单 Bot 兼容模式）；
3. 建议先勾选 **演练模式（Dry-run）** 并开启 **启用自动跟随**，确认预览结果后再切回正式模式。

### 方式二：CLI 子命令

```bash
# 1. 新增多 Bot 路由规则
botmux chat-follower:rule-add --id rd-ops --name "研发排障 Bot" --bot cli_a1b2c3d4e5f60001 --include "研发,排障,Oncall"
botmux chat-follower:rule-add --id product --name "产品运营 Bot" --bot cli_a1b2c3d4e5f60002 --include "产品,运营" --exclude "面试"

# 2. 查看当前生效规则 / 删除规则
botmux chat-follower:rules
botmux chat-follower:rule-remove product

# 3. 先用 dry-run 模式启用并手动建基线
botmux chat-follower:configure --dry-run --enable
botmux chat-follower:seed
botmux chat-follower:poll --dry-run

# 4. 确认无误后切为正式模式
botmux chat-follower:configure --live --enable

# 5. 管理全局排除群（对所有规则生效）
botmux chat-follower:exclude oc_1234567890abcdef
botmux chat-follower:unexclude oc_1234567890abcdef

# 6. 重置单个非基线群的跳过/失败状态以便重试（绝不重置 baseline 历史群）
botmux chat-follower:retry oc_1234567890abcdef --bot cli_a1b2c3d4e5f60001

# 7. 查看当前配置、活跃 Bot 与分 Bot 动作统计
botmux chat-follower:status
```

### 方式三：直接编辑 `config.json`

参考 [config.example.json](./config.example.json)：

```json
{
  "enabled": false,
  "dryRun": true,
  "larkCli": "lark-cli",
  "larkProfile": "",
  "ownerOpenId": "",
  "excludeChatIds": [],
  "excludeNamePatterns": ["外部", "客户", "HR"],
  "rules": [
    {
      "id": "rd-ops",
      "name": "R&D Ops Bot",
      "enabled": true,
      "botAppId": "cli_a1b2c3d4e5f60001",
      "includeExternal": false,
      "chatModes": ["group", "topic"],
      "excludeChatIds": [],
      "excludeNamePatterns": [],
      "includeNamePatterns": ["研发", "排障", "Oncall"]
    },
    {
      "id": "product-assistant",
      "name": "Product Assistant Bot",
      "enabled": true,
      "botAppId": "cli_a1b2c3d4e5f60002",
      "includeExternal": false,
      "chatModes": ["group", "topic"],
      "excludeChatIds": [],
      "excludeNamePatterns": ["面试"],
      "includeNamePatterns": ["产品", "运营"]
    }
  ],
  "intervalSeconds": 30,
  "maxInvitesPerPoll": 5
}
```

---

## 本地 HTTP 观测端点

Host Service 仅监听 `127.0.0.1:9362`（可通过环境变量 `PORT` 覆盖），并对非回环 `Host` 与跨站 `Origin` 实施拦截：

- `GET /health`：返回存活状态、`enabled`、`dryRun`、`state`、`authConfigured`、`lastError`（不含凭据）。
- `GET /status`：返回脱敏配置摘要（含 `rulesCount`、`effectiveRulesCount`、`activeBots`、规则清单）、基线状态、总体计数与分 Bot 计数（`store.botCounts`）及最近动作记录。强制要求 `BOTMUX_PLUGIN_CARD_ACTION_TOKEN` 并使用常量时间 Bearer 校验；未注入 token 时 fail-closed 返回 `503`。
- `POST /poll`（可选 `?dryRun=1`）：手动立即触发一次轮询。同样强制 fail-closed Bearer 校验并拒绝携带 `Origin` 头的浏览器跨站请求。

---

## 本地测试

```bash
npm test
```

测试完全离线，不依赖真实飞书账号或网络，覆盖单 Bot 兼容、多 Bot 分群路由、同 Bot 多规则 OR 语义、共享群成员查询缓存、全局黑名单覆盖、瞬时故障退避重试与终态分流、失败邀请计入单轮上限、持久化游标分页防饥饿、v1 → v2 状态迁移、Dashboard Settings 校验、CLI 全部 10 个子命令（含按宿主真实 `run(ctx)` + `ctx.args` + `ctx.pluginDir` 契约装配）以及回环 HTTP 服务安全门控。

---

## License

[MIT](./LICENSE)
