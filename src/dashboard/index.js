/**
 * Zero-dependency Dashboard Settings UI for Botmux Chat Follower plugin.
 *
 * Uses only host-injected `api.react`, `api.getSettings()`, and `api.saveSettings()`.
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

  const box = { padding: "16px", fontFamily: "system-ui, sans-serif", maxWidth: "740px" };
  const row = { marginTop: "12px" };
  const labelStyle = { display: "block", fontSize: "13px", fontWeight: 600, marginBottom: "4px" };
  const inputStyle = {
    width: "100%",
    boxSizing: "border-box",
    padding: "7px 8px",
    fontFamily: "monospace",
    fontSize: "13px",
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
      "使用本机已登录的 lark-cli 用户态（--as user）检测你新加入的内部群，并自动邀请指定 Bot 进群。首次运行仅记录现有群基线，不会对历史群补拉。"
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
        " 包含外部群（默认关闭）"
      )
    ),
    React.createElement(
      "div",
      { style: row },
      React.createElement("label", { style: labelStyle }, "目标 Bot App ID（必填）"),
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
      React.createElement("label", { style: labelStyle }, "排除群名关键词（每行一条，不区分大小写）"),
      React.createElement("textarea", {
        rows: 3,
        spellCheck: false,
        value: state.exclude_name_patterns || "",
        placeholder: "[ARK] P1\nOncall",
        onChange: (e) => update("exclude_name_patterns", e.target.value),
        style: inputStyle,
      })
    ),
    React.createElement(
      "div",
      { style: row },
      React.createElement("label", { style: labelStyle }, "仅跟随匹配群名关键词（可选，留空表示匹配全部内部群）"),
      React.createElement("textarea", {
        rows: 2,
        spellCheck: false,
        value: state.include_name_patterns || "",
        placeholder: "留空=全部；填入后仅邀请群名命中任一关键词的新群",
        onChange: (e) => update("include_name_patterns", e.target.value),
        style: inputStyle,
      })
    ),
    React.createElement(
      "div",
      { style: row },
      React.createElement("label", { style: labelStyle }, "排除群 ID 列表（每行一个 oc_...）"),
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
      React.createElement("button", { onClick: save }, "保存"),
      note ? React.createElement("span", { style: { marginLeft: "12px", color: "#080" } }, note) : null
    ),
    React.createElement(
      "p",
      { style: hint },
      "保存后下一轮轮询自动生效，无需重启。建议同时在 Botmux 中为目标 Bot 配置仅允许本人触发的群静默策略。"
    )
  );
}
