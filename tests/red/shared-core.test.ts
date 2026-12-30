/**
 * 共享纯函数契约红测（core/preset-core.ts）。
 * 模块或导出缺失时转成 AssertionError，保证失败形态为行为红测而非 Node 加载器崩溃。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { REPO_ROOT, defaultToolsFixture, defaultSkillsFixture, type ToolLike } from "../helpers/harness.ts";

const SHARED_EXPORTS = [
  "DEFAULT_PRESET_NAME",
  "CONFIG_FILE_NAME",
  "SESSION_ENTRY_TYPE",
  "parsePresetConfig",
  "isFreshSession",
  "toolExtensionSource",
  "mcpGroupIds",
  "selectTargetTools",
  "filterSkills",
  "appendPromptOnce",
];

async function loadCore(): Promise<any> {
  try {
    const m = await import(pathToFileURL(join(REPO_ROOT, "core/preset-core.ts")).href);
    for (const key of SHARED_EXPORTS) {
      assert.ok(key in m && m[key] !== undefined, `core/preset-core.ts 缺少契约导出 ${key}`);
    }
    return m;
  } catch (err) {
    if (err && (err as any).code === "ERR_ASSERTION") throw err;
    assert.fail(`core/preset-core.ts 尚不可加载（实现缺失导致的契约红测）: ${(err as Error).message}`);
  }
}

describe("共享纯函数契约", () => {
  it("常量与 parsePresetConfig：无全局 active、宽容规范化、坏 JSON 标 corrupt", async () => {
    const m = await loadCore();
    assert.equal(m.DEFAULT_PRESET_NAME, "default");
    assert.equal(m.CONFIG_FILE_NAME, "pi-preset.json");
    assert.equal(typeof m.SESSION_ENTRY_TYPE, "string");

    const missing = m.parsePresetConfig(null);
    assert.equal(missing.corrupt, false);
    assert.deepEqual(missing.config.presets, {});

    const broken = m.parsePresetConfig("{ not json");
    assert.equal(broken.corrupt, true);
    assert.deepEqual(broken.config.presets, {});

    const parsed = m.parsePresetConfig(JSON.stringify({
      active: "should-be-ignored",
      startup: "lean",
      presets: {
        lean: { extensions: ["alpha", "alpha"], skills: [], exclude: ["bash"], appendPrompt: "NOTE", onlyTools: ["legacy-ignore"] },
        bad: "not-an-object-or-empty",
      },
    }));
    assert.equal(parsed.corrupt, false);
    assert.equal("active" in parsed.config, false, "解析结果绝不携带全局 active");
    assert.equal(parsed.config.startup, "lean");
    assert.deepEqual(parsed.config.presets.lean.extensions, ["alpha"]);
    assert.deepEqual(parsed.config.presets.lean.skills, [], "skills:[] 是有效的空目录");
    assert.deepEqual(parsed.config.presets.lean.onlyTools, ["legacy-ignore"], "onlyTools 是受支持的严格白名单字段，保留原字符串数组");
    const legacyFields = m.parsePresetConfig(JSON.stringify({
      presets: { legacy: { hideTools: ["bash"], strict: true, skillsMode: "hidden" } },
    }));
    assert.equal(legacyFields.corrupt, false);
    assert.deepEqual(legacyFields.config.presets.legacy, {}, "真实废弃字段仍被丢弃，不混进新 PresetDef 语义");
  });

  it("isFreshSession：区分全新分支与含历史/预设记录的会话", async () => {
    const m = await loadCore();
    assert.equal(m.isFreshSession([]), true);
    assert.equal(m.isFreshSession([{ type: "model_change" }]), true);
    assert.equal(m.isFreshSession([{ type: "message" }]), false);
    assert.equal(m.isFreshSession([{ type: "custom", customType: m.SESSION_ENTRY_TYPE }]), false);
    assert.equal(m.isFreshSession([{ type: "custom", customType: "other-ext" }]), true);
  });

  it("toolExtensionSource 与 mcpGroupIds：来源、MCP 组与未知来源判定", async () => {
    const m = await loadCore();
    const tools = defaultToolsFixture();
    const byName = (name: string): ToolLike => tools.find((t) => t.name === name)!;

    assert.equal(m.toolExtensionSource(byName("read")), "builtin");
    assert.equal(m.toolExtensionSource(byName("alpha_run")), "alpha");
    assert.equal(m.toolExtensionSource(byName("mcp__docs__search")), undefined, "MCP 工具不属于 Extension 来源组");
    assert.equal(m.toolExtensionSource(byName("mystery_tool")), undefined, "source=unknown 判为未知来源");
    assert.equal(m.toolExtensionSource(byName("nosource_tool")), undefined);

    assert.ok(m.mcpGroupIds(byName("mcp__docs__search")).includes("docs"));
    assert.ok(m.mcpGroupIds(byName("mcp__parallel__web_search")).includes("parallel"));
    assert.deepEqual(m.mcpGroupIds(byName("list_mcp_resources")), [], "MCP 资源工具无可辨服务器组");
    assert.deepEqual(m.mcpGroupIds(byName("alpha_run")), []);

    // 连字符服务器经 namespace.name (下划线) 与 aliases (原名) 均可辨认
    const hy: ToolLike = {
      name: "mcp__research_gateway__q",
      namespace: { name: "mcp__research_gateway", aliases: ["research-gateway"] },
      sourceInfo: { path: "builtin:mcp", source: "builtin" },
    };
    const ids = m.mcpGroupIds(hy);
    assert.ok(ids.includes("research_gateway") || ids.includes("research-gateway"));
  });

  it("selectTargetTools：原生默认仅可排除、来源与 MCP 组选择、未知不误伤、去重", async () => {
    const m = await loadCore();
    const allTools = defaultToolsFixture();
    const baselineTools = ["read", "bash", "edit", "write"];

    assert.equal(m.selectTargetTools({ preset: undefined, allTools, currentActive: baselineTools, baselineTools }), null);

    const target = m.selectTargetTools({
      preset: { extensions: ["alpha"], mcp: ["docs"], exclude: ["bash"] },
      allTools,
      currentActive: ["read", "bash", "edit", "write", "beta_run", "mystery_tool", "list_mcp_resources"],
      baselineTools,
    });
    assert.ok(Array.isArray(target));
    const set = new Set(target);
    assert.equal(set.size, target.length, "目标集不得含重复工具名");
    for (const native of ["read", "edit", "write"]) assert.ok(set.has(native), `原生默认 ${native} 应保留`);
    assert.ok(!set.has("bash"), "exclude 可排除原生默认 bash");
    assert.ok(set.has("alpha_run"), "选中 alpha 来源");
    assert.ok(!set.has("beta_run"), "未选中的 beta 来源不保留");
    assert.ok(set.has("mcp__docs__search"), "选中 docs MCP 组");
    assert.ok(!set.has("mcp__parallel__web_search"), "未选中 parallel MCP 组");
    assert.ok(set.has("mystery_tool"), "当前激活的未知来源工具不误伤");
    assert.ok(set.has("list_mcp_resources"), "未点名排除的 MCP 资源工具保持原激活状态");
    assert.ok(!set.has("nosource_tool"), "未激活的未知工具不被强开");

    const dedup = m.selectTargetTools({
      preset: { extensions: ["alpha"] },
      allTools: [...allTools, { ...allTools.find((t) => t.name === "alpha_run")! }],
      currentActive: baselineTools,
      baselineTools: [...baselineTools, "read"],
    });
    assert.equal(new Set(dedup).size, dedup.length, "输入含同名工具时输出仍去重");
  });

  it("filterSkills 与 appendPromptOnce：目录筛选与提示只追加不重复", async () => {
    const m = await loadCore();
    const skills = defaultSkillsFixture();
    const snapshot = structuredClone(skills);

    assert.deepEqual(m.filterSkills(skills, undefined), skills);
    assert.deepEqual(m.filterSkills(skills, { skills: ["beta-skill"] }).map((s: any) => s.name), ["beta-skill"]);
    assert.deepEqual(m.filterSkills(skills, { skills: [] }), []);
    assert.deepEqual(skills, snapshot, "不修改入参数组");

    assert.equal(m.appendPromptOnce("", "NOTE"), "NOTE");
    assert.equal(m.appendPromptOnce("BASE", "NOTE"), "BASE\n\nNOTE");
    assert.equal(m.appendPromptOnce("BASE\n\nNOTE", "NOTE"), "BASE\n\nNOTE", "重试不得重复追加");
    assert.equal(m.appendPromptOnce("BASE", undefined), "BASE");
  });
});
