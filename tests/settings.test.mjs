import test from "node:test";
import assert from "node:assert/strict";

import { getSettings, saveSettings } from "../src/server/settings.js";

function makeFakeApi(initial = {}) {
  let state = { ...initial };
  return {
    config: {
      get: () => state,
      replace: (next) => { state = next; },
    },
    readState: () => state,
  };
}

test("getSettings returns safe defaults when config is empty", () => {
  const api = makeFakeApi({});
  const s = getSettings(api);
  assert.equal(s.enabled, false);
  assert.equal(s.dry_run, false);
  assert.equal(s.include_external, false);
  assert.equal(s.bot_app_id, "");
  assert.equal(s.lark_cli, "lark-cli");
  assert.equal(s.chat_modes, "group, topic");
  assert.equal(s.interval_seconds, 30);
  assert.equal(s.max_invites_per_poll, 5);
});

test("saveSettings persists valid configuration and clamps numeric bounds", () => {
  const api = makeFakeApi({});
  const saved = saveSettings(api, {
    enabled: true,
    dry_run: true,
    bot_app_id: "cli_a1b2c3d4e5f60001",
    lark_cli: "/opt/bin/lark-cli",
    lark_profile: "default",
    owner_open_id: "ou_1234567890abcdef",
    include_external: false,
    chat_modes: "group, topic",
    exclude_chat_ids: "# comment\noc_1111111111\noc_2222222222\n",
    exclude_name_patterns: "外部\nHR\n",
    include_name_patterns: "项目\n",
    interval_seconds: 5, // clamped to 10
    max_invites_per_poll: 99, // clamped to 20
  });

  assert.equal(saved.rejected, undefined);
  assert.equal(saved.enabled, true);
  assert.equal(saved.dry_run, true);
  assert.equal(saved.bot_app_id, "cli_a1b2c3d4e5f60001");
  assert.equal(saved.interval_seconds, 10);
  assert.equal(saved.max_invites_per_poll, 20);
  assert.equal(saved.exclude_chat_ids, "oc_1111111111\noc_2222222222");
  assert.deepEqual(api.readState().excludeNamePatterns, ["外部", "HR"]);
  assert.deepEqual(api.readState().includeNamePatterns, ["项目"]);
});

test("saveSettings rejects invalid IDs and auto-disables when enabled without valid bot_app_id", () => {
  const api = makeFakeApi({ botAppId: "cli_valid00001" });

  // Missing bot_app_id with enabled=true -> forced disabled + rejected reason.
  const res1 = saveSettings(api, {
    enabled: true,
    bot_app_id: "",
    owner_open_id: "bad_owner",
    exclude_chat_ids: "oc_good0001\nnot_a_chat_id",
  });
  assert.equal(res1.enabled, false);
  assert.equal(res1.exclude_chat_ids, "oc_good0001");
  assert.ok(Array.isArray(res1.rejected));
  assert.ok(res1.rejected.some((r) => r.includes("invalid chat_id")));
  assert.ok(res1.rejected.some((r) => r.includes("invalid owner_open_id")));
  assert.ok(res1.rejected.some((r) => r.includes("botAppId")));

  // Invalid bot_app_id preserves previous valid botAppId and forces enabled=false.
  const api2 = makeFakeApi({ botAppId: "cli_valid00001" });
  const res2 = saveSettings(api2, {
    enabled: true,
    bot_app_id: "bad_app_id",
  });
  assert.equal(res2.enabled, false);
  assert.equal(res2.bot_app_id, "cli_valid00001");
  assert.ok(res2.rejected.some((r) => r.includes("invalid bot_app_id")));
});

test("saveSettings persists and validates multi-bot rules", () => {
  const api = makeFakeApi({});
  const saved = saveSettings(api, {
    enabled: true,
    dry_run: true,
    rules: [
      {
        id: "rd-ops",
        name: "R&D Bot",
        enabled: true,
        bot_app_id: "cli_rd000000000001",
        include_name_patterns: "研发\n排障\n",
        exclude_chat_ids: "oc_skip00001\nbad_chat",
      },
      {
        id: "broken-rule",
        name: "Broken",
        enabled: true,
        bot_app_id: "not_a_cli_id",
      },
    ],
  });

  // Still enabled because rule rd-ops is valid and enabled; invalid fields reported in rejected.
  assert.equal(saved.enabled, true);
  assert.equal(saved.rules.length, 2);
  assert.equal(saved.rules[0].bot_app_id, "cli_rd000000000001");
  assert.equal(saved.rules[0].exclude_chat_ids, "oc_skip00001");
  assert.equal(saved.rules[1].enabled, false);
  assert.ok(saved.rejected.some((r) => r.includes("invalid chat_id")));
  assert.ok(saved.rejected.some((r) => r.includes("invalid bot_app_id")));
});
