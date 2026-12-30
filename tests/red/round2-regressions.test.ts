/**
 * Round 2 回归测试：同一环境自动激活扩展工具（beta_run）时，
 * 进程内 reset 与跨进程重开后再 reset 的工具集必须一致。
 * 覆盖分支切换、旧格式记录、工具移除/隐藏、宿主显式禁用不扩大权限，以及面板 descriptions 入参。
 * 所有读写均在 setupSandbox 临时目录内，不修改共享配置以外的文件。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  REPO_ROOT,
  createSessionInstance,
  getPiModules,
  setupSandbox,
  writeJson,
  defaultToolsFixture,
} from "../helpers/harness.ts";

const INIT_ACTIVE = ["read", "bash", "edit", "write", "beta_run"];

const sorted = (arr: readonly string[]) => [...arr].sort();
const assertSameSet = (actual: readonly string[], expected: readonly string[], msg: string) => {
  assert.deepEqual(sorted(actual), sorted(expected), `${msg}\n  actual  =${JSON.stringify(sorted(actual))}\n  expected=${JSON.stringify(sorted(expected))}`);
};

/** 经 pi 的 jiti（含 pi-tui 别名）加载 runtime/extension.ts 完整模块命名空间以测命名导出。 */
async function loadRuntimeExports(): Promise<any> {
  const m = await getPiModules();
  const req = createRequire(join(m.piPkgRoot, "package.json"));
  const { createJiti } = await import(pathToFileURL(join(m.piPkgRoot, "dist/core/extensions/jiti-loader.js")).href);
  const jiti = createJiti(join(m.piPkgRoot, "dist/core/extensions/loader.js"), {
    moduleCache: false,
    alias: {
      "@earendil-works/pi-tui": req.resolve("@earendil-works/pi-tui"),
      "@earendil-works/pi-coding-agent": join(m.piPkgRoot, "dist/index.js"),
    },
  });
  return jiti.import(join(REPO_ROOT, "runtime/extension.ts"));
}

function presetsFixture() {
  return {
    A: { extensions: ["alpha"], exclude: ["bash"] },
    B: { description: "Beta 预设说明", extensions: ["beta"] },
    C: { description: "无 bash 预设", extensions: ["alpha"], exclude: ["bash"] },
  };
}

/** 构建可自定义 getSettings / allTools 的实例，用于宿主显式禁用场景。 */
async function createCustomInstance(opts: {
  cwd: string;
  defaultTools?: unknown;
  allTools?: any[];
  activeTools?: string[];
  sessionManager?: any;
}) {
  const m = await getPiModules();
  const allTools = opts.allTools ?? defaultToolsFixture();
  let active = [...(opts.activeTools ?? INIT_ACTIVE)];
  const setCalls: string[][] = [];
  const sm = opts.sessionManager ?? m.SessionManager.inMemory(opts.cwd);
  const runtime = m.createExtensionRuntime();
  runtime.getAllTools = () => allTools.map((t) => structuredClone(t));
  runtime.getActiveTools = () => [...active];
  runtime.setActiveTools = (names: string[]) => {
    setCalls.push([...names]);
    const known = new Set(allTools.filter((t) => t.exposure !== "hidden").map((t) => t.name));
    active = [...new Set(names.filter((n) => known.has(n)))];
  };
  runtime.getSettings = () => ({ defaultTools: opts.defaultTools ?? ["read", "bash", "edit", "write"] });
  runtime.appendEntry = (t: string, d: unknown) => sm.appendCustomEntry(t, d);
  const loaded = await m.loadExtensions([join(REPO_ROOT, "index.ts")], opts.cwd, m.createEventBus(), runtime);
  assert.equal(loaded.errors.length, 0, JSON.stringify(loaded.errors));
  const ext = loaded.extensions[0];
  const notices: Array<{ message: string; type: string }> = [];
  const ctx: any = {
    cwd: opts.cwd, mode: "print", hasUI: false, sessionManager: sm,
    ui: { notify(message: string, type = "info") { notices.push({ message, type }); }, async custom() { return undefined; } },
  };
  return {
    sm, notices, setCalls, getActive: () => [...active],
    async sessionStart(reason: string) {
      for (const fn of ext.handlers.get("session_start") ?? []) await fn({ type: "session_start", reason }, ctx);
    },
    async command(args: string) {
      await ext.commands.get("preset").handler(args, ctx);
    },
  };
}

describe("Round2 自动激活 beta_run 下进程内 reset 与跨进程重开 reset 工具集一致", () => {
  it("基础一致性：use A -> 进程内 reset 与跨进程重开（transcript 为 A 过滤集）再 reset 完全相同", async (t) => {
    const sb = setupSandbox(t, "r2-basic");
    writeJson(sb.configPath, { presets: presetsFixture() });

    const s1 = await createSessionInstance({ cwd: sb.cwd, activeTools: INIT_ACTIVE });
    await s1.sessionStart("startup");
    await s1.command("use A");
    const aTools = s1.getActive();
    assert.ok(aTools.includes("alpha_run") && !aTools.includes("beta_run"), "前置：A 过滤掉了 beta_run");

    await s1.command("reset");
    const inProcessReset = s1.getActive();
    assertSameSet(inProcessReset, INIT_ACTIVE, "进程内 reset 恢复会话初始基准（含自动激活的 beta_run）");

    // 新进程重开：pi 在 session_start 前从 transcript 恢复 A 的工具集（不含 beta_run/bash）
    const s2 = await createSessionInstance({
      cwd: sb.cwd, sessionManager: s1.sessionManager, activeTools: aTools,
    });
    await s2.sessionStart("resume");
    await s2.command("reset");
    const reopenedReset = s2.getActive();
    assertSameSet(reopenedReset, inProcessReset, "跨进程重开再 reset 与进程内 reset 工具集必须一致");

    // 连续再开关一次（新写的 reset 记录也必须保持基准）
    const s3 = await createSessionInstance({
      cwd: sb.cwd, sessionManager: s1.sessionManager, activeTools: aTools,
    });
    await s3.sessionStart("resume");
    await s3.command("use B");
    await s3.command("reset");
    assertSameSet(s3.getActive(), inProcessReset, "多次跨进程重开切换后 reset 基准仍稳定");
  });

  it("覆盖分支：session_tree 跨进程切分支、切分支后 reset 与进程内同操作结果一致", async (t) => {
    const sb = setupSandbox(t, "r2-tree");
    writeJson(sb.configPath, { presets: presetsFixture() });

    const s1 = await createSessionInstance({ cwd: sb.cwd, activeTools: INIT_ACTIVE });
    await s1.sessionStart("startup");
    const sm = s1.sessionManager;
    const rootId = sm.appendMessage({ role: "user", content: [{ type: "text", text: "root" }], timestamp: 1 }) as string;

    // 分支一：A 分支（非 default）
    await s1.command("use A");
    const s1OnABranch = s1.getActive();
    const aLeaf = sm.getLeafId()!;
    // 分支二：从 root 切出并执行 reset/default 记录分支
    sm.branch(rootId);
    await s1.emit("session_tree", { newLeafId: rootId, oldLeafId: aLeaf });
    await s1.command("use B");
    await s1.command("disable beta_run");
    await s1.command("reset");
    const defaultBranchLeaf = sm.getLeafId()!;
    const s1OnDefaultBranch = s1.getActive();

    // 进程 2：从 default 分支重开，再模拟真实树导航切到 A 分支再切回 default 分支
    const s2 = await createSessionInstance({ cwd: sb.cwd, sessionManager: sm, activeTools: [...s1OnABranch] });
    await s2.sessionStart("resume");

    sm.branch(aLeaf);
    await s2.emit("session_tree", { newLeafId: aLeaf, oldLeafId: defaultBranchLeaf });
    const s2OnABranch = s2.getActive();
    assertSameSet(s2OnABranch, s1OnABranch, "跨进程切到 A 分支与进程内 A 分支工具集一致");

    sm.branch(defaultBranchLeaf);
    await s2.emit("session_tree", { newLeafId: defaultBranchLeaf, oldLeafId: aLeaf });
    assertSameSet(s2.getActive(), s1OnDefaultBranch, "跨进程切回 default/reset 分支与进程内结果一致");

    await s2.command("reset");
    assertSameSet(s2.getActive(), INIT_ACTIVE, "跨进程切分支后 reset 仍恢复完整会话基准（含 beta_run）");
    assertSameSet(s1OnDefaultBranch, INIT_ACTIVE, "进程内切分支后 reset 也是同一基准");

    // 切到无 pi-preset 记录祖先 root 再 reset：不拿 A 分支过滤集当基准
    sm.branch(rootId);
    await s2.emit("session_tree", { newLeafId: rootId, oldLeafId: defaultBranchLeaf });
    await s2.command("reset");
    assertSameSet(s2.getActive(), INIT_ACTIVE, "切到无记录祖先分支后 reset 基准一致");
  });

  it("旧记录兼容：缺少基准快照的 pi-preset 旧条目安全恢复、回退确定，写入新记录后重开 reset 一致", async (t) => {
    const sb = setupSandbox(t, "r2-legacy");
    writeJson(sb.configPath, { presets: presetsFixture() });

    // 手工构造旧版格式记录：无 baseline 字段（甚至缺 version）
    const inst = await createSessionInstance({ cwd: sb.cwd, activeTools: INIT_ACTIVE });
    const sm = inst.sessionManager;
    sm.appendMessage({ role: "user", content: [{ type: "text", text: "legacy" }], timestamp: 1 });
    sm.appendCustomEntry("pi-preset", { version: 1, preset: "A", enable: ["beta_run"], disable: ["write"] });
    sm.appendCustomEntry("pi-preset", { preset: "A" });

    // 两个独立进程先后打开同一旧记录：resume 恢复临时开关、不崩溃、不套用 startup；之后 reset 结果确定一致
    const legacyActive = ["read", "alpha_run"]; // transcript 恢复的已过滤集（不含 bash/edit/beta_run）
    const p1 = await createSessionInstance({ cwd: sb.cwd, sessionManager: sm, activeTools: legacyActive });
    await p1.sessionStart("resume");
    const resumeActive1 = p1.getActive();
    assert.ok(resumeActive1.includes("alpha_run"), "旧记录 preset A 恢复应包含 alpha_run");
    await p1.command("reset");
    const p1Reset = p1.getActive();
    assert.ok(!p1Reset.includes("alpha_run") && p1Reset.includes("bash"), `旧记录 reset 不残留预设裁剪状态: ${JSON.stringify(p1Reset)}`);

    // 混合历史：全新会话写下带会话基准的记录后，末端又出现旧格式条目（无基准字段），重开 reset 仍取回分支上最近记录的会话基准
    const sbMix = setupSandbox(t, "r2-legacy-mixed");
    writeJson(sbMix.configPath, { presets: presetsFixture() });
    const fresh = await createSessionInstance({ cwd: sbMix.cwd, activeTools: INIT_ACTIVE });
    await fresh.sessionStart("startup");
    await fresh.command("use A");
    await fresh.command("reset");
    const freshInProcessReset = fresh.getActive();
    assertSameSet(freshInProcessReset, INIT_ACTIVE);
    // 追加一条旧版风格末端记录（不含基准字段）
    fresh.sessionManager.appendCustomEntry("pi-preset", { version: 1, preset: "A" });

    const mixReopen = await createSessionInstance({
      cwd: sbMix.cwd, sessionManager: fresh.sessionManager, activeTools: ["read", "edit", "write", "alpha_run"],
    });
    await mixReopen.sessionStart("resume");
    await mixReopen.command("reset");
    assertSameSet(mixReopen.getActive(), freshInProcessReset, "分支末端为旧记录时，重开 reset 仍与进程内 reset 完全一致");

    // 纯旧记录（从未写过新格式）：两次独立重开分别 reset 结果也确定一致
    const sb2 = setupSandbox(t, "r2-legacy-pure");
    writeJson(sb2.configPath, { presets: presetsFixture() });
    const base = await createSessionInstance({ cwd: sb2.cwd, activeTools: INIT_ACTIVE });
    base.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "old" }], timestamp: 1 });
    base.sessionManager.appendCustomEntry("pi-preset", { version: 1, preset: "A", disable: ["write"] });

    const rA = await createSessionInstance({ cwd: sb2.cwd, sessionManager: base.sessionManager, activeTools: legacyActive });
    await rA.sessionStart("resume");
    await rA.command("reset");
    const rB = await createSessionInstance({ cwd: sb2.cwd, sessionManager: base.sessionManager, activeTools: legacyActive });
    await rB.sessionStart("resume");
    await rB.command("reset");
    assertSameSet(rA.getActive(), rB.getActive(), "纯旧记录在两次独立跨进程重开下 reset 结果一致");
  });

  it("工具移除/隐藏：基准快照里已卸载或 hidden 的工具不复活、不传给 setActiveTools，且重开前后一致", async (t) => {
    const sb = setupSandbox(t, "r2-tool-removed");
    writeJson(sb.configPath, { presets: presetsFixture() });

    const s1 = await createSessionInstance({ cwd: sb.cwd, activeTools: INIT_ACTIVE });
    await s1.sessionStart("startup");
    await s1.command("use A");
    await s1.command("reset");
    const sm = s1.sessionManager;

    // 环境 B：beta_run 已被卸载（不在 allTools 中）
    const noBetaAll = defaultToolsFixture().filter((t: any) => t.name !== "beta_run");
    const p1 = await createSessionInstance({ cwd: sb.cwd, allTools: noBetaAll, activeTools: ["read", "edit", "write"], sessionManager: sm });
    await p1.sessionStart("resume");
    await p1.command("use A");
    await p1.command("reset");
    const p1Reset = p1.getActive();
    assertSameSet(p1Reset, ["read", "bash", "edit", "write"], "beta_run 已卸载时 reset 只含现存原生默认");

    const p2 = await createSessionInstance({ cwd: sb.cwd, allTools: noBetaAll, activeTools: ["read", "edit", "write"], sessionManager: sm });
    await p2.sessionStart("resume");
    await p2.command("reset");
    assertSameSet(p2.getActive(), p1Reset, "工具移除环境下进程内与跨进程 reset 一致");
    for (const call of p2.setActiveToolsCalls) {
      assert.ok(!call.includes("beta_run"), `setActiveTools 不得传入已移除的 beta_run: ${JSON.stringify(call)}`);
    }

    // 环境 C：beta_run 变为 hidden
    const hiddenBetaAll = defaultToolsFixture().map((t: any) => t.name === "beta_run" ? { ...t, exposure: "hidden" } : t);
    const h1 = await createSessionInstance({ cwd: sb.cwd, allTools: hiddenBetaAll, activeTools: ["read", "edit", "write"], sessionManager: sm });
    await h1.sessionStart("resume");
    await h1.command("reset");
    assertSameSet(h1.getActive(), ["read", "bash", "edit", "write"], "beta_run hidden 时不复活");
    for (const call of h1.setActiveToolsCalls) {
      assert.ok(!call.includes("beta_run"), `setActiveTools 不得传入 hidden 的 beta_run: ${JSON.stringify(call)}`);
    }
  });

  it("宿主显式禁用不扩大权限：宿主 -bash 禁用或白名单裁剪后，重开 reset 不复活宿主禁用工具", async (t) => {
    const sb = setupSandbox(t, "r2-host-deny");
    writeJson(sb.configPath, { presets: presetsFixture() });

    // 先由宿主默认含 bash 的环境写入含 bash 的记录
    const s1 = await createCustomInstance({ cwd: sb.cwd, defaultTools: ["read", "bash"], activeTools: ["read", "bash", "beta_run"] });
    await s1.sessionStart("new");
    await s1.command("use A");
    await s1.command("reset");
    const sm = s1.sm;
    const sm1InProcess = s1.getActive();
    const s1ResetLeaf = sm.getLeafId()!;
    assertSameSet(sm1InProcess, ["read", "bash", "beta_run"], "前置：同环境进程内 reset 含 beta_run");

    // 同一默认列表环境下跨进程重开：reset 必须与 s1 完全相同（含 beta_run）
    const s2SameEnv = await createCustomInstance({ cwd: sb.cwd, defaultTools: ["read", "bash"], activeTools: ["read"], sessionManager: sm });
    await s2SameEnv.sessionStart("resume");
    await s2SameEnv.command("reset");
    assertSameSet(s2SameEnv.getActive(), sm1InProcess, "read,+bash 类宿主默认 + beta_run 自动激活：跨进程重开 reset 与进程内一致");

    // 宿主显式新增 -bash 禁用（bash 仍在 allTools 注册但宿主显式禁用）：重开 reset 不得复活 bash
    const sDenied = await createCustomInstance({
      cwd: sb.cwd, defaultTools: ["-bash"], activeTools: ["read", "edit", "write"], sessionManager: sm,
    });
    await sDenied.sessionStart("resume");
    await sDenied.command("reset");
    assert.ok(!sDenied.getActive().includes("bash"), `宿主 -bash 显式禁用后 reset 不得复活 bash: ${JSON.stringify(sDenied.getActive())}`);
    assert.ok(sDenied.getActive().includes("read") && sDenied.getActive().includes("beta_run"),
      `非禁用基准工具仍应保留（read、自动激活的 beta_run）: ${JSON.stringify(sDenied.getActive())}`);
    for (const call of sDenied.setCalls) {
      assert.ok(!call.includes("bash"), `宿主禁用后 setActiveTools 参数也不得含 bash: ${JSON.stringify(call)}`);
    }

    // 宿主白名单裁剪（如 --tools read,bash，edit/write/beta_run 根本未注册）
    const limitedAll = defaultToolsFixture().filter((t: any) => t.name === "read" || t.name === "bash");
    // 切回 s1 写入原始基准的分支叶，避免上一子用例 -bash 环境的 reset 记录改写本用例输入
    sm.branch(s1ResetLeaf);
    const sAllow = await createCustomInstance({
      cwd: sb.cwd, defaultTools: ["read", "bash"], allTools: limitedAll, activeTools: ["read"], sessionManager: sm,
    });
    await sAllow.sessionStart("resume");
    await sAllow.command("reset");
    assertSameSet(sAllow.getActive(), ["read", "bash"], "白名单外工具不被扩大激活");
  });
});

describe("Round2 面板可选 descriptions 入参（无描述不编造）", () => {
  it("buildPresetDescriptions 仅收集已有 description 字段，全缺省返回 undefined 不编造", async () => {
    const mod = await loadRuntimeExports();
    assert.equal(typeof mod?.buildPresetDescriptions, "function", "runtime/extension.ts 应导出 buildPresetDescriptions 纯函数");
    const build = mod.buildPresetDescriptions as (presets: any, names: string[]) => Map<string, string> | undefined;

    const presets = {
      A: { description: "真实描述 A", extensions: ["alpha"] },
      B: { extensions: ["beta"] },
      C: { description: "", extensions: ["beta"] },
    };
    const map = build(presets, ["default", "A", "B", "C"]);
    assert.ok(map instanceof Map, "存在真实 description 时应返回 Map");
    assert.equal(map!.size, 1, `只为有真实描述的预设生成条目，实际=${JSON.stringify([...map!])}`);
    assert.equal(map!.get("A"), "真实描述 A");
    assert.equal(map!.has("default"), false, "default 不编造描述");
    assert.equal(map!.has("B"), false, "无 description 字段的预设不编造描述");
    assert.equal(map!.has("C"), false, "空字符串描述不生成条目");

    assert.equal(build(presets, ["default", "B", "C"]), undefined, "选中范围全部无描述时返回 undefined");
    assert.equal(build({}, ["default", "A"]), undefined, "空配置返回 undefined");
    assert.equal(build(undefined, ["default", "A"]), undefined, "presets 缺省返回 undefined");
  });

  it("TUI 无参 /preset 在有无 description 两种配置下均正常调用且不抛异常", async (t) => {
    const sb = setupSandbox(t, "r2-panel-desc");
    writeJson(sb.configPath, { presets: presetsFixture() });
    const s = await createSessionInstance({ cwd: sb.cwd, mode: "tui", hasUI: true, activeTools: INIT_ACTIVE });
    await s.sessionStart("new");
    await s.command("");
    assert.ok(s.notices.every((n) => n.type !== "error"), "TUI 面板调用不应报错");
  });
});
