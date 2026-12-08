/**
 * Zero-dependency Dashboard Settings UI for Botmux Chat Follower plugin (v0.2.0).
 *
 * Uses only host-injected `api.react`, `api.getSettings()`, and `api.saveSettings()`.
 * Supports both simple single-bot setup and multi-bot rule routing.
 */
export default function ChatFollowerSettings({ api }) {
  const React = api.react;
  const { useState, useEffect } = React;
  const [state, setState] = useState(null);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [rejected, setRejected] = useState([]);

  useEffect(() => {
    api.getSettings()
      .then((value) => setState(value || {}))
      .catch((e) => setError(String(e && e.message ? e.message : e)));
  }, []);

  const update = (key, val) => setState((prev) => Object.assign({}, prev, { [key]: val }));

  const rules = Array.isArray(state?.rules) ? state.rules : [];

  const updateRule = (idx, patch) => {
    setState((prev) => {
      const list = Array.isArray(prev?.rules) ? prev.rules.slice() : [];
      list[idx] = Object.assign({}, list[idx], patch);
      return Object.assign({}, prev, { rules: list });
    });
  };

  const addRule = () => {
    setState((prev) => {
      const list = Array.isArray(prev?.rules) ? prev.rules.slice() : [];
      const nextNum = list.length + 1;
      list.push({
        id: `rule-${nextNum}`,
        name: `规则 ${nextNum}`,
        enabled: true,
        bot_app_id: "",
        include_external: false,
        chat_modes: "group, topic",
        exclude_chat_ids: "",
        exclude_name_patterns: "",
        include_name_patterns: "",
      });
      return Object.assign({}, prev, { rules: list });
    });
  };

  const removeRule = (idx) => {
    setState((prev) => {
      const list = Array.isArray(prev?.rules) ? prev.rules.slice() : [];
      list.splice(idx, 1);
      return Object.assign({}, prev, { rules: list });
    });
  };

  const save = async () => {
    try {
      const next = await api.saveSettings(state);
      const rej = Array.isArray(next?.rejected) ? next.rejected : [];
      setRejected(rej);
      const clean = Object.assign({}, next);
      delete clean.rejected;
      setState(clean);
      setNote("已保存 " + new Date().toLocaleTimeString());
      setError("");
    } catch (e) {
      setError(String(e && e.message ? e.message : e));
    }
  };

  const box = { padding: "16px", fontFamily: "system-ui, sans-serif", maxWidth: "820px" };
  const row = { marginTop: "12px" };
  const labelStyle = { display: "block", fontSize: "13px", fontWeight: 600, marginBottom: "4px" };
  const inputStyle = {
    width: "100%",
    boxSizing: "border-box",
    padding: "7px 8px",
    fontFamily: "monospace",
    fontSize: "13px",
  };
  const cardStyle = {
    marginTop: "12px",
    padding: "12px",
    border: "1px solid #d4d4d8",
    borderRadius: "8px",
    background: "#fafafa",
  };
  const hint = { fontSize: "12px", color: "#666", marginTop: "4px" };

  if (error) {
    return React.createElement(
      "div",
      { style: box },
      React.createElement("h3", null, "Chat Follower 设置"),
      React.createElement("p", { style: { color: "#c00" } }, "加载或保存失败：" + error)
    );
  }
  if (!state) {
    return React.createElement("div", { style: box }, "加载中…");
  }

  return React.createElement(
    "div",
    { style: box },
    React.createElement("h3", null, "Chat Follower（自动跟随进群）设置"),
    React.createElement(
      "p",
      { style: { color: "#555", fontSize: "13px" } },
      "使用本机已登录的 lark-cli 用户态（--as user）检测你新加入的内部群，并按单 Bot 或多 Bot 路由规则自动邀请对应 Bot 进群。首次运行仅记录现有群基线，不会对历史群补拉。"
    ),
    React.createElement(
      "div",
      { style: { display: "flex", gap: "20px", marginTop: "12px", flexWrap: "wrap" } },
      React.createElement(
        "label",
        null,
        React.createElement("input", {
          type: "checkbox",
          checked: Boolean(state.enabled),
          onChange: (e) => update("enabled", e.target.checked),
        }),
        " 启用自动跟随"
      ),
      React.createElement(
        "label",
        null,
        React.createElement("input", {
          type: "checkbox",
          checked: Boolean(state.dry_run),
          onChange: (e) => update("dry_run", e.target.checked),
        }),
        " 演练模式（Dry-run，不实际拉群）"
      ),
      React.createElement(
        "label",
        null,
        React.createElement("input", {
          type: "checkbox",
          checked: Boolean(state.include_external),
          onChange: (e) => update("include_external", e.target.checked),
        }),
        " 默认包含外部群（仅单 Bot 兜底模式生效）"
      )
    ),
    React.createElement(
      "div",
      { style: { marginTop: "16px", paddingTop: "12px", borderTop: "1px solid #e4e4e7" } },
      React.createElement(
        "div",
        { style: { display: "flex", justifyContent: "space-between", alignItems: "center" } },
        React.createElement("strong", { style: { fontSize: "14px" } }, "多 Bot 路由规则（可选）"),
        React.createElement("button", { type: "button", onClick: addRule }, "+ 新增规则")
      ),
      React.createElement(
        "p",
        { style: hint },
        rules.length > 0
          ? `当前已配置 ${rules.length} 条路由规则（以规则列表为准；全局排除群名与排除群 ID 对所有规则生效）。`
          : "留空时将使用下方「默认目标 Bot App ID」单 Bot 兼容模式；点击「+ 新增规则」可按群名/群类型路由到不同 Bot。"
      ),
      rules.map((rule, idx) =>
        React.createElement(
          "div",
          { key: `${rule.id || idx}-${idx}`, style: cardStyle },
          React.createElement(
            "div",
            { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" } },
            React.createElement(
              "label",
              { style: { fontWeight: 600, fontSize: "13px" } },
              React.createElement("input", {
                type: "checkbox",
                checked: Boolean(rule.enabled),
                onChange: (e) => updateRule(idx, { enabled: e.target.checked }),
              }),
              ` 启用规则 #${idx + 1}`
            ),
            React.createElement(
              "label",
              { style: { fontSize: "12px" } },
              React.createElement("input", {
                type: "checkbox",
                checked: Boolean(rule.include_external),
                onChange: (e) => updateRule(idx, { include_external: e.target.checked }),
              }),
              " 允许外部群"
            ),
            React.createElement(
              "button",
              { type: "button", onClick: () => removeRule(idx), style: { color: "#b91c1c" } },
              "删除"
            )
          ),
          React.createElement(
            "div",
            { style: { display: "grid", gridTemplateColumns: "1fr 1fr 1.4fr", gap: "10px", marginTop: "8px" } },
            React.createElement(
              "div",
              null,
              React.createElement("label", { style: labelStyle }, "规则 ID"),
              React.createElement("input", {
                type: "text",
                value: rule.id || "",
                placeholder: "rd-ops",
                onChange: (e) => updateRule(idx, { id: e.target.value }),
                style: inputStyle,
              })
            ),
            React.createElement(
              "div",
              null,
              React.createElement("label", { style: labelStyle }, "名称"),
              React.createElement("input", {
                type: "text",
                value: rule.name || "",
                placeholder: "研发排障 Bot",
                onChange: (e) => updateRule(idx, { name: e.target.value }),
                style: inputStyle,
              })
            ),
            React.createElement(
              "div",
              null,
              React.createElement("label", { style: labelStyle }, "目标 Bot App ID"),
              React.createElement("input", {
                type: "text",
                value: rule.bot_app_id || "",
                placeholder: "cli_xxxxxxxxxxxxxxxx",
                onChange: (e) => updateRule(idx, { bot_app_id: e.target.value }),
                style: inputStyle,
              })
            )
          ),
          React.createElement(
            "div",
            { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px", marginTop: "8px" } },
            React.createElement(
              "div",
              null,
              React.createElement("label", { style: labelStyle }, "仅匹配群名关键词（每行一条，留空=全部）"),
              React.createElement("textarea", {
                rows: 2,
                spellCheck: false,
                value: rule.include_name_patterns || "",
                placeholder: "研发\nOncall",
                onChange: (e) => updateRule(idx, { include_name_patterns: e.target.value }),
                style: inputStyle,
              })
            ),
            React.createElement(
              "div",
              null,
              React.createElement("label", { style: labelStyle }, "规则内排除群名关键词（每行一条）"),
              React.createElement("textarea", {
                rows: 2,
                spellCheck: false,
                value: rule.exclude_name_patterns || "",
                placeholder: "面试\nHR",
                onChange: (e) => updateRule(idx, { exclude_name_patterns: e.target.value }),
                style: inputStyle,
              })
            )
          ),
          React.createElement(
            "div",
            { style: { display: "grid", gridTemplateColumns: "1fr 2fr", gap: "10px", marginTop: "8px" } },
            React.createElement(
              "div",
              null,
              React.createElement("label", { style: labelStyle }, "群类型（group, topic）"),
              React.createElement("input", {
                type: "text",
                value: rule.chat_modes || "group, topic",
                onChange: (e) => updateRule(idx, { chat_modes: e.target.value }),
                style: inputStyle,
              })
            ),
            React.createElement(
              "div",
              null,
              React.createElement("label", { style: labelStyle }, "规则内排除群 ID（每行一个 oc_...）"),
              React.createElement("textarea", {
                rows: 1,
                spellCheck: false,
                value: rule.exclude_chat_ids || "",
                placeholder: "oc_xxxxxxxxxxxxxxxx",
                onChange: (e) => updateRule(idx, { exclude_chat_ids: e.target.value }),
                style: inputStyle,
              })
            )
          )
        )
      )
    ),
    React.createElement(
      "div",
      { style: { marginTop: "16px", paddingTop: "12px", borderTop: "1px solid #e4e4e7" } },
      React.createElement(
        "label",
        { style: labelStyle },
        rules.length > 0 ? "默认目标 Bot App ID（当前已被上方规则列表接管）" : "目标 Bot App ID（单 Bot 模式必填）"
      ),
      React.createElement("input", {
        type: "text",
        value: state.bot_app_id || "",
        placeholder: "cli_xxxxxxxxxxxxxxxx",
        onChange: (e) => update("bot_app_id", e.target.value),
        style: inputStyle,
      })
    ),
    React.createElement(
      "div",
      { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px", marginTop: "12px" } },
      React.createElement(
        "div",
        null,
        React.createElement("label", { style: labelStyle }, "lark-cli 路径"),
        React.createElement("input", {
          type: "text",
          value: state.lark_cli || "lark-cli",
          onChange: (e) => update("lark_cli", e.target.value),
          style: inputStyle,
        })
      ),
      React.createElement(
        "div",
        null,
        React.createElement("label", { style: labelStyle }, "lark-cli Profile（可选）"),
        React.createElement("input", {
          type: "text",
          value: state.lark_profile || "",
          placeholder: "留空使用默认 profile",
          onChange: (e) => update("lark_profile", e.target.value),
          style: inputStyle,
        })
      )
    ),
    React.createElement(
      "div",
      { style: { display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: "12px", marginTop: "12px" } },
      React.createElement(
        "div",
        null,
        React.createElement("label", { style: labelStyle }, "轮询间隔（秒，10–3600）"),
        React.createElement("input", {
          type: "number",
          min: 10,
          max: 3600,
          value: state.interval_seconds ?? 30,
          onChange: (e) => update("interval_seconds", Number(e.target.value)),
          style: inputStyle,
        })
      ),
      React.createElement(
        "div",
        null,
        React.createElement("label", { style: labelStyle }, "单轮拉群上限（1–20）"),
        React.createElement("input", {
          type: "number",
          min: 1,
          max: 20,
          value: state.max_invites_per_poll ?? 5,
          onChange: (e) => update("max_invites_per_poll", Number(e.target.value)),
          style: inputStyle,
        })
      ),
      React.createElement(
        "div",
        null,
        React.createElement("label", { style: labelStyle }, "告警通知 Open ID（可选）"),
        React.createElement("input", {
          type: "text",
          value: state.owner_open_id || "",
          placeholder: "ou_xxxxxxxx",
          onChange: (e) => update("owner_open_id", e.target.value),
          style: inputStyle,
        })
      )
    ),
    React.createElement(
      "div",
      { style: row },
      React.createElement("label", { style: labelStyle }, "全局排除群名关键词（每行一条，对所有规则生效）"),
      React.createElement("textarea", {
        rows: 3,
        spellCheck: false,
        value: state.exclude_name_patterns || "",
        placeholder: "[ARK] P1\nHR\n外部",
        onChange: (e) => update("exclude_name_patterns", e.target.value),
        style: inputStyle,
      })
    ),
    rules.length === 0
      ? React.createElement(
          "div",
          { style: row },
          React.createElement("label", { style: labelStyle }, "仅跟随匹配群名关键词（单 Bot 模式可选，留空=匹配全部内部群）"),
          React.createElement("textarea", {
            rows: 2,
            spellCheck: false,
            value: state.include_name_patterns || "",
            placeholder: "留空=全部；填入后仅邀请群名命中任一关键词的新群",
            onChange: (e) => update("include_name_patterns", e.target.value),
            style: inputStyle,
          })
        )
      : null,
    React.createElement(
      "div",
      { style: row },
      React.createElement("label", { style: labelStyle }, "全局排除群 ID 列表（每行一个 oc_...，对所有规则生效）"),
      React.createElement("textarea", {
        rows: 3,
        spellCheck: false,
        value: state.exclude_chat_ids || "",
        placeholder: "oc_xxxxxxxxxxxxxxxx",
        onChange: (e) => update("exclude_chat_ids", e.target.value),
        style: inputStyle,
      })
    ),
    rejected.length
      ? React.createElement(
          "div",
          { style: { marginTop: "10px", color: "#b45309", fontSize: "12px" } },
          "以下无效项已忽略：" + rejected.join("；")
        )
      : null,
    React.createElement(
      "div",
      { style: { marginTop: "14px" } },
      React.createElement("button", { type: "button", onClick: save }, "保存"),
      note ? React.createElement("span", { style: { marginLeft: "12px", color: "#080" } }, note) : null
    ),
    React.createElement(
      "p",
      { style: hint },
      "保存后下一轮轮询自动生效，无需重启。建议同时在 Botmux 中为目标 Bot 配置仅允许本人触发的群静默策略。"
    )
  );
}
