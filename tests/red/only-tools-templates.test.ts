/**
 * 专项测试：通用可选 onlyTools 严格工具白名单与 zero/minimal 模板。
 * 全部临时文件只在临时目录下创建并在测试结束后自清，不碰个人配置。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { findPiPackageRoot, getPiModules, REPO_ROOT, writeJson } from "../helpers/harness.ts";

const workspaceTmp = os.tmpdir();

function makeSandbox(t: { after: (fn: () => void) => void }, tag: string) {
  fs.mkdirSync(workspaceTmp, { recursive: true });
  const root = fs.mkdtempSync(path.join(workspaceTmp, `only-tools-${tag}-`));
  const agentDir = path.join(root, "agent");
  const cwd = path.join(root, "work");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, agentDir, cwd, configPath: path.join(agentDir, "pi-preset.json") };
}

interface SdkOpts {
  agentDir: string;
  cwd: string;
  allTools: any[];
  activeTools?: string[];
  defaultTools?: unknown;
  sessionManager?: any;
}

async function createSdkSession(opts: SdkOpts) {
  const m = await getPiModules();
  const allTools = opts.allTools.map((t) => structuredClone(t));
  let active = [...(opts.activeTools ?? ["read", "bash", "edit", "write"])];
  const notices: Array<{ message: string; type: string }> = [];
  const setActiveCalls: string[][] = [];
  const sm = opts.sessionManager ?? m.SessionManager.inMemory(opts.cwd);

  const runtime = m.createExtensionRuntime();
  runtime.getAllTools = () => allTools.map((t) => structuredClone(t));
  runtime.getActiveTools = () => [...active];
  runtime.setActiveTools = (names: string[]) => {
    setActiveCalls.push([...names]);
    const ok = new Set(allTools.filter((t) => t.exposure !== "hidden").map((t) => t.name));
    active = [...new Set(names.filter((n) => ok.has(n)))];
  };
  runtime.getSettings = () => ({ defaultTools: opts.defaultTools ?? ["read", "bash", "edit", "write"] });
  runtime.getMcpServers = () => [];
  runtime.appendEntry = (customType: string, data: unknown) => sm.appendCustomEntry(customType, data);

  const loaded = await m.loadExtensions([path.join(REPO_ROOT, "index.ts")], opts.cwd, m.createEventBus(), runtime);
  assert.equal(loaded.errors.length, 0, `SDK 加载失败: ${JSON.stringify(loaded.errors)}`);
  const ext = loaded.extensions[0];
  const ctx: any = {
    cwd: opts.cwd,
    mode: "print",
    hasUI: false,
    sessionManager: sm,
    ui: { notify: (message: string, type = "info") => notices.push({ message, type }) },
    isIdle: () => true,
    getSystemPromptOptions: () => ({ cwd: opts.cwd, appendSystemPrompt: "", skills: [] }),
  };

  return {
    sessionManager: sm,
    notices,
    getActive: () => [...active],
    async emit(name: string, data: Record<string, unknown>) {
      for (const fn of ext.handlers.get(name) ?? []) await fn({ type: name, ...data }, ctx);
    },
    async sessionStart(reason: string) {
      await this.emit("session_start", { reason });
    },
    async command(args: string) {
      const before = notices.length;
      await ext.commands.get("preset")!.handler(args, ctx);
      return notices.slice(before);
    },
    async beforeAgentStart(appendSystemPrompt = "UPSTREAM_APPEND", skills?: Array<{ name: string }>) {
      const base = m.normalizeBuildSystemPromptOptions({
        cwd: opts.cwd,
        appendSystemPrompt,
        selectedTools: [...active],
        skills: (skills ?? [{ name: "s1" }, { name: "s2" }, { name: "s3" }]).map((s) => ({
          name: s.name, description: `${s.name} desc`, filePath: `/skills/${s.name}/SKILL.md`,
        })),
      });
      const event = {
        type: "before_agent_start", messageType: "user", prompt: "hi",
        get systemPrompt() { return m.buildSystemPrompt(base); },
        systemPromptOptions: base,
      };
      const results: any[] = [];
      for (const fn of ext.handlers.get("before_agent_start") ?? []) {
        const r = await fn(event, ctx);
        results.push(r);
        if (r && typeof r.systemPrompt === "string") base.forceSystemPrompt = r.systemPrompt;
      }
      return { options: base, prompt: m.buildSystemPrompt(base), results };
    },
  };
}

const objParams = { type: "object", properties: {} };
const builtin = (name: string, exposure = "direct") => ({
  name, parameters: objParams, exposure,
  sourceInfo: { path: `builtin:${name}`, source: "builtin", scope: "temporary", origin: "top-level" },
});
const extTool = (name: string, source: string, exposure = "direct") => ({
  name, parameters: objParams, exposure,
  sourceInfo: { path: `/ext/${source}/index.ts`, baseDir: `/ext/${source}`, source: "local", scope: "user", origin: "top-level" },
});

function fixtureTools() {
  return [
    builtin("read"), builtin("bash"), builtin("edit"), builtin("write"), builtin("grep"), builtin("hidden_tool", "hidden"),
    extTool("bg_run", "pi-background"), extTool("bg_status", "pi-background"), extTool("bg_kill", "pi-background"),
    extTool("bg_extra_tool", "pi-background"), extTool("recall", "pi-blackhole"), extTool("alpha_run", "alpha"), extTool("beta_run", "beta"),
    { name: "mystery_tool", parameters: objParams, exposure: "direct", sourceInfo: { path: "", source: "unknown" } },
    { name: "mcp__parallel__web_search", parameters: objParams, exposure: "direct", namespace: { name: "mcp__parallel", aliases: ["parallel"] }, sourceInfo: builtin("x").sourceInfo },
  ];
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

describe("onlyTools 专项：解析保存、通用白名单、清空与优先级", () => {
  it("parsePresetConfig 与 store 保存往返保留 onlyTools（含空数组与任意预设名），非法类型丢弃", async (t) => {
    const sb = makeSandbox(t, "parse");
    const { parsePresetConfig } = await import(pathToFileURL(path.join(REPO_ROOT, "core/preset-core.ts")).href);
    const store = await import(pathToFileURL(path.join(REPO_ROOT, "core/preset-store.ts")).href);

    const raw = JSON.stringify({
      presets: {
        "my-task-mode": { onlyTools: ["read", "read", "bash"], skills: [] },
        "blank-mode": { onlyTools: [] },
        "bad-type": { onlyTools: "read", exclude: ["write"] },
        "omitted": { extensions: ["alpha"] },
      },
    });
    const p = parsePresetConfig(raw);
    assert.equal(p.corrupt, false);
    assert.deepEqual(p.config.presets["my-task-mode"].onlyTools, ["read", "bash"]);
    assert.deepEqual(p.config.presets["blank-mode"].onlyTools, [], "onlyTools: [] 必须保留为有效空白名单");
    assert.equal("onlyTools" in p.config.presets["bad-type"], false, "非数组 onlyTools 丢弃回缺省");
    assert.equal("onlyTools" in p.config.presets.omitted, false);

    store.savePresetConfig(sb.configPath, p.config);
    const loaded = store.loadPresetConfig(sb.configPath);
    assert.equal(loaded.corrupt, false);
    assert.deepEqual(loaded.config, p.config, "save/load 存储往返保留 onlyTools 空数组与普通数组");
  });

  it("任意预设名 onlyTools 白名单生效，优先于 extensions/mcp；缺省 onlyTools 保持原行为", async (t) => {
    const sb = makeSandbox(t, "generic");
    writeJson(sb.configPath, {
      presets: {
        "my-task-mode": { onlyTools: ["read", "alpha_run"], extensions: ["beta"], mcp: ["parallel"], skills: [] },
        "legacy-style": { extensions: ["alpha"] },
      },
    });
    const s = await createSdkSession({ agentDir: sb.agentDir, cwd: sb.cwd, allTools: fixtureTools(), activeTools: ["read", "bash", "mystery_tool"] });
    await s.sessionStart("startup");

    await s.command("use my-task-mode");
    assert.ok(sameSet(s.getActive(), ["read", "alpha_run"]), `自定义名 onlyTools 严格生效（忽略 extensions/mcp/原生默认/未知激活项），实得 ${JSON.stringify(s.getActive())}`);

    const sFresh = await createSdkSession({ agentDir: sb.agentDir, cwd: path.join(sb.root, "fresh-generic"), allTools: fixtureTools(), activeTools: ["read", "bash", "mystery_tool"] });
    await sFresh.sessionStart("startup");
    await sFresh.command("use legacy-style");
    assert.ok(
      sameSet(sFresh.getActive(), ["read", "bash", "alpha_run", "mystery_tool"]),
      `onlyTools 缺省时保持原按来源选择行为（原生默认取初始激活交集且保留当前激活未知项），实得 ${JSON.stringify(sFresh.getActive())}`,
    );
  });

  it("zero 模板 onlyTools:[] 清空含未知来源与自定义默认工具的全部激活集，空技能无追加", async (t) => {
    const sb = makeSandbox(t, "zero-empty");
    const { parsePresetConfig } = await import(pathToFileURL(path.join(REPO_ROOT, "core/preset-core.ts")).href);
    const zeroTpl = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "skills/pi-preset/zero.json"), "utf8"));
    const parsed = parsePresetConfig(JSON.stringify(zeroTpl));
    assert.equal(parsed.corrupt, false);
    assert.equal("startup" in parsed.config, false);
    assert.deepEqual(parsed.config.presets.zero.onlyTools, [], "zero.json 应使用 onlyTools: []");

    writeJson(sb.configPath, { presets: { ...parsed.config.presets, "also-blank": { onlyTools: [] } } });
    const s = await createSdkSession({
      agentDir: sb.agentDir, cwd: sb.cwd, allTools: fixtureTools(),
      activeTools: ["read", "bash", "edit", "write", "grep", "mystery_tool"],
      defaultTools: ["read", "bash", "edit", "write", "grep"],
    });
    await s.sessionStart("startup");
    for (const name of ["zero", "also-blank"]) {
      await s.command(`use ${name}`);
      assert.deepEqual(s.getActive(), [], `${name} 在含未知与自定义默认工具时必须清空激活集`);
    }
    await s.command("use zero");
    const r = await s.beforeAgentStart();
    assert.deepEqual(r.options.skills, [], "zero 技能目录为空");
    assert.equal(r.options.appendSystemPrompt, "UPSTREAM_APPEND", "不追加提示");
    assert.ok(r.results.every((x) => !x || x.systemPrompt === undefined));
  });

  it("minimal 模板严格对照固定原始 8 工具名白名单，不含同来源额外项；缺失工具不复活", async (t) => {
    const ORIGINAL_MINIMAL_TOOLS = ["read", "bash", "edit", "write", "bg_run", "bg_status", "bg_kill", "recall"];
    const sb = makeSandbox(t, "minimal-fixed8");

    const { parsePresetConfig } = await import(pathToFileURL(path.join(REPO_ROOT, "core/preset-core.ts")).href);
    const minRaw = fs.readFileSync(path.join(REPO_ROOT, "skills/pi-preset/minimal.json"), "utf8");
    const mParsed = parsePresetConfig(minRaw);
    assert.equal(mParsed.corrupt, false);
    assert.equal("startup" in mParsed.config, false);
    assert.deepEqual(mParsed.config.presets.minimal.onlyTools, ORIGINAL_MINIMAL_TOOLS, "minimal 模板必须精确声明固定原始 8 个工具名");

    for (const withRecall of [true, false]) {
      const all = fixtureTools().filter((t) => withRecall || t.name !== "recall");
      const expected = ORIGINAL_MINIMAL_TOOLS.filter((name) => all.some((tool) => tool.name === name && tool.exposure !== "hidden"));
      writeJson(sb.configPath, { presets: mParsed.config.presets });
      const s = await createSdkSession({
        agentDir: sb.agentDir, cwd: sb.cwd, allTools: all,
        activeTools: ["read", "bash", "mystery_tool"],
      });
      await s.sessionStart("startup");
      await s.command("use minimal");
      assert.deepEqual(s.getActive(), expected, `withRecall=${withRecall} minimal 激活集必须与固定原始 8 工具白名单严格一致: 实得 ${JSON.stringify(s.getActive())} 预期 ${JSON.stringify(expected)}`);
      assert.ok(sameSet(s.getActive(), expected), `withRecall=${withRecall} minimal 激活集合一致`);
      assert.ok(!s.getActive().includes("bg_extra_tool"), "不得带同来源额外工具");
      assert.ok(!s.getActive().includes("mystery_tool"), "不得保留未知激活工具");
      if (!withRecall) assert.ok(!s.getActive().includes("recall"), "缺失工具不复活");
      const r = await s.beforeAgentStart();
      assert.deepEqual(r.options.skills, []);
      assert.equal(r.options.appendSystemPrompt, "UPSTREAM_APPEND");
    }
  });

  it("不复活宿主 -name 禁止、未注册缺失或 hidden 工具", async (t) => {
    const sb = makeSandbox(t, "no-revive");
    writeJson(sb.configPath, {
      presets: {
        strict8: { onlyTools: ["read", "bash", "grep", "ghost_missing_tool", "hidden_tool"], skills: [] },
      },
    });
    const s = await createSdkSession({
      agentDir: sb.agentDir, cwd: sb.cwd, allTools: fixtureTools(),
      activeTools: ["read", "bash"], defaultTools: ["read", "-bash"],
    });
    await s.sessionStart("startup");
    await s.command("use strict8");
    assert.ok(sameSet(s.getActive(), ["read", "grep"]), `宿主 -bash 禁止、缺失与 hidden 工具均不得复活，实得 ${JSON.stringify(s.getActive())}`);
  });

  it("明确优先级：sessionDisable > sessionEnable > exclude > onlyTools，save 后新会话一致，切回 default 恢复", async (t) => {
    const sb = makeSandbox(t, "prio-save");
    const initialActive = ["read", "grep", "alpha_run"];
    writeJson(sb.configPath, { presets: { "prio-mode": { onlyTools: ["read", "bash", "edit"], exclude: ["edit"], skills: [] } } });
    const s = await createSdkSession({ agentDir: sb.agentDir, cwd: sb.cwd, allTools: fixtureTools(), activeTools: initialActive });
    await s.sessionStart("startup");

    await s.command("use prio-mode");
    assert.deepEqual(s.getActive(), ["read", "bash"], "exclude 优先于 onlyTools 中的 edit");

    await s.command("enable edit");
    assert.ok(s.getActive().includes("edit"), "会话 enable 优先于预设 exclude");
    await s.command("disable read");
    assert.ok(!s.getActive().includes("read"), "会话 disable 移除白名单中的 read");

    // 会话内 resume 保持临时开关
    await s.sessionStart("resume");
    assert.ok(s.getActive().includes("edit") && !s.getActive().includes("read"), "分支恢复保持会话临时开关");

    // save 写盘后，干净新会话直接 use 保存的预设应得到相同预设层结果（无临时开关干扰时）
    await s.command("disable edit"); // 禁用 edit 并移出 enable，同时 sessionDisable=[edit,read]（disable edit 从 enable 移除并加入 disable）
    await s.command("enable bash"); // 保持 bash
    await s.command("enable edit"); // edit 移出 disable 回到 enable
    await s.command("disable bash"); // 最后 disable bash -> 测试干净新会话不含 bash
    const saveNotices = await s.command("save saved-prio");
    assert.ok(saveNotices.some((n) => n.type === "info"), `save 成功: ${JSON.stringify(saveNotices)}`);

    const savedJson = JSON.parse(fs.readFileSync(sb.configPath, "utf8"));
    assert.ok(Array.isArray(savedJson.presets["saved-prio"].onlyTools), "保存结果仍带 onlyTools 数组");

    const fresh = await createSdkSession({ agentDir: sb.agentDir, cwd: path.join(sb.root, "fresh-work"), allTools: fixtureTools(), activeTools: ["read", "bash", "edit", "write"] });
    await fresh.sessionStart("startup");
    await fresh.command("use saved-prio");
    assert.ok(!fresh.getActive().includes("bash"), `保存后新会话不含会话禁用的 bash: 实得 ${JSON.stringify(fresh.getActive())}`);
    assert.ok(fresh.getActive().includes("edit"), "保存后新会话含会话启用的 edit");

    // 切回 default 不再筛技能/不追加提示（临时开关保留），reset 清空临时开关恢复会话基准
    await s.command("use default");
    const r = await s.beforeAgentStart();
    assert.equal(r.options.skills.length, 3);
    assert.equal(r.options.appendSystemPrompt, "UPSTREAM_APPEND");
    await s.command("reset");
    assert.ok(sameSet(s.getActive(), initialActive), `reset 清空临时开关并恢复会话基准: 实得 ${JSON.stringify(s.getActive())}`);
  });

  it("两模板合并保留 startup 与已有配置键；新增文件不影响技能目录发现", async (t) => {
    const sb = makeSandbox(t, "merge-skill");
    const store = await import(pathToFileURL(path.join(REPO_ROOT, "core/preset-store.ts")).href);
    const z = store.loadPresetConfig(path.join(REPO_ROOT, "skills/pi-preset/zero.json")).config;
    const m = store.loadPresetConfig(path.join(REPO_ROOT, "skills/pi-preset/minimal.json")).config;
    writeJson(sb.configPath, { startup: "keep-startup", presets: { keepme: { appendPrompt: "K" } } });
    store.updatePresetConfig(sb.configPath, (cur) => ({ ...cur, presets: { ...cur.presets, ...z.presets, ...m.presets } }));
    const after = store.loadPresetConfig(sb.configPath);
    assert.equal(after.config.startup, "keep-startup");
    assert.equal(after.config.presets.keepme.appendPrompt, "K");

    // 技能发现离线检查（复制整个技能目录到封闭 sandbox）
    const piRoot = findPiPackageRoot();
    const { loadSkills } = await import(pathToFileURL(path.join(piRoot, "dist/index.js")).href);
    const skAgent = path.join(sb.root, "sk-agent");
    const skDest = path.join(skAgent, "skills", "pi-preset");
    fs.mkdirSync(path.dirname(skDest), { recursive: true });
    fs.cpSync(path.join(REPO_ROOT, "skills", "pi-preset"), skDest, { recursive: true });
    const ls = loadSkills({ cwd: sb.cwd, agentDir: skAgent, skillPaths: [], includeDefaults: true });
    assert.equal(ls.skills.length, 1);
    assert.equal(ls.skills[0].name, "pi-preset");
    assert.equal(ls.diagnostics.length, 0);
    assert.ok(fs.existsSync(path.join(skDest, "zero.json")) && fs.existsSync(path.join(skDest, "minimal.json")));
  });
});
