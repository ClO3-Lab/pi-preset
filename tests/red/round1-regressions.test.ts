/**
 * Round 1 返工隔离回归测试（固化初验实测缺陷，先红后绿）。
 * 不修改既有测试断言；所有文件写入均限制在 setupSandbox 自建临时目录内。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  REPO_ROOT,
  createSessionInstance,
  getPiModules,
  setupSandbox,
  writeJson,
  type EnvSandbox,
} from "../helpers/harness.ts";

const NATIVE_DEFAULT = ["read", "bash", "edit", "write"];

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x) => b.includes(x));
}

function leftoverJunk(dir: string): string[] {
  return readdirSync(dir).filter((f) => f.endsWith(".tmp") || f.endsWith(".lock"));
}

/** 注册子进程清理，断言失败时也不遗留后台进程。 */
function trackChildren(t: { after: (fn: () => void) => void }): ChildProcess[] {
  const kids: ChildProcess[] = [];
  t.after(() => {
    for (const k of kids) {
      if (k.exitCode === null && k.signalCode === null) {
        try { k.kill("SIGKILL"); } catch { /* 忽略已退出进程 */ }
      }
    }
  });
  return kids;
}

function runNodeChild(script: string, args: string[], env: Record<string, string>, kids: ChildProcess[]): ChildProcess {
  return spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", script, ...args], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function waitExit(p: ChildProcess, timeoutMs = 30_000): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    let stdout = "";
    let stderr = "";
    p.stdout?.on("data", (d) => { stdout += String(d); });
    p.stderr?.on("data", (d) => { stderr += String(d); });
    const timer = setTimeout(() => reject(new Error(`子进程超时未退出: ${stderr}\n${stdout}`)), timeoutMs);
    p.once("error", (err) => { clearTimeout(timer); reject(err); });
    p.once("exit", (code) => { clearTimeout(timer); resolvePromise({ code, stdout, stderr }); });
  });
}

/** 构建一个可自定义 pi.getSettings 的扩展实例（不修改共享夹具）。 */
async function createWithSettings(opts: {
  cwd: string;
  defaultTools?: unknown;
  activeTools?: string[];
  allTools?: Array<Record<string, unknown>>;
  sessionManager?: any;
}) {
  const m = await getPiModules();
  const builtin = (name: string) => ({ path: `builtin:${name}`, source: "builtin", scope: "temporary", origin: "top-level" });
  const allTools = opts.allTools ?? [
    { name: "read", exposure: "direct", sourceInfo: builtin("read") },
    { name: "bash", exposure: "direct", sourceInfo: builtin("bash") },
    { name: "edit", exposure: "direct", sourceInfo: builtin("edit") },
    { name: "write", exposure: "direct", sourceInfo: builtin("write") },
    { name: "alpha_run", exposure: "direct", sourceInfo: { path: "/ext/alpha/index.ts", baseDir: "/ext/alpha", source: "local" } },
    { name: "beta_run", exposure: "direct", sourceInfo: { path: "/ext/beta/index.ts", baseDir: "/ext/beta", source: "local" } },
  ];
  let activeTools = [...(opts.activeTools ?? NATIVE_DEFAULT)];
  const setActiveToolsCalls: string[][] = [];
  const appended: any[] = [];
  const sm = opts.sessionManager ?? m.SessionManager.inMemory(opts.cwd);
  const runtime = m.createExtensionRuntime();
  runtime.getAllTools = () => allTools.map((t: any) => structuredClone(t));
  runtime.getActiveTools = () => [...activeTools];
  runtime.setActiveTools = (names: string[]) => {
    setActiveToolsCalls.push([...names]);
    const registered = new Set(allTools.filter((t: any) => t.exposure !== "hidden").map((t: any) => t.name));
    activeTools = [...new Set(names.filter((n) => registered.has(n)))];
  };
  runtime.getSettings = () => ({ defaultTools: opts.defaultTools ?? [...NATIVE_DEFAULT] });
  runtime.appendEntry = (customType: string, data: unknown) => {
    const id = sm.appendCustomEntry(customType, data);
    appended.push({ id, customType, data });
    return id;
  };
  const loaded = await m.loadExtensions([join(REPO_ROOT, "index.ts")], opts.cwd, m.createEventBus(), runtime);
  assert.equal(loaded.errors.length, 0, `扩展加载失败: ${JSON.stringify(loaded.errors)}`);
  const ext = loaded.extensions[0];
  const notices: Array<{ message: string; type: string }> = [];
  const ctx: any = {
    cwd: opts.cwd,
    mode: "print",
    hasUI: false,
    sessionManager: sm,
    ui: {
      notify(message: string, type = "info") { notices.push({ message: String(message), type }); },
      async custom() { return undefined; },
    },
  };
  return {
    sm,
    notices,
    appended,
    setActiveToolsCalls,
    getActive: () => [...activeTools],
    async emit(event: string, data: Record<string, unknown> = {}) {
      for (const fn of ext.handlers.get(event) ?? []) await fn({ type: event, ...data }, ctx);
    },
    async sessionStart(reason: string) {
      await this.emit("session_start", { reason });
    },
    async command(args: string) {
      const before = notices.length;
      await ext.commands.get("preset").handler(args, ctx);
      return notices.slice(before);
    },
  };
}

describe("Round1-1 配置并发写：锁内合并、退避重试、活锁保护、异常清理", () => {
  it("8 个独立进程同时 /preset save 不同预设名：全部报 info 且 8 个全部存活、保留已有字段、无锁/临时文件残留", async (t) => {
    const sb: EnvSandbox = setupSandbox(t, "r1-conc-merge");
    const kids = trackChildren(t);
    writeJson(sb.configPath, { startup: "existing", presets: { existing: { extensions: ["alpha"] } } });

    const childScript = `
      import { createSessionInstance } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, "tests/helpers/harness.ts")).href)};
      const [cwd, name] = process.argv.slice(1);
      const s = await createSessionInstance({ cwd });
      await s.sessionStart("new");
      process.stdout.write("READY\\n");
      await new Promise((r) => process.stdin.once("data", r));
      const notices = await s.command("save " + name);
      process.stdout.write("RESULT:" + JSON.stringify(notices.map((n) => n.type)) + "\\n", () => process.exit(0));
    `;

    const count = 8;
    const procs = Array.from({ length: count }, (_, i) => {
      const p = runNodeChild(childScript, [sb.cwd, `p${i}`], { PI_CODING_AGENT_DIR: sb.agentDir }, kids);
      kids.push(p);
      return p;
    });

    // 等待全部子进程加载并就绪，再同时放行触发并发 save
    await Promise.all(procs.map((p) => new Promise<void>((res, rej) => {
      let buf = "";
      const timer = setTimeout(() => rej(new Error("等待子进程 READY 超时")), 30_000);
      p.stdout!.on("data", (d) => {
        buf += String(d);
        if (buf.includes("READY")) { clearTimeout(timer); res(); }
      });
      p.once("exit", (code) => { clearTimeout(timer); rej(new Error(`子进程提前退出 code=${code}`)); });
    })));
    for (const p of procs) p.stdin!.write("GO\n");

    const results = await Promise.all(procs.map((p) => waitExit(p)));
    for (const r of results) {
      assert.equal(r.code, 0, `子进程退出码非 0: ${r.stderr}`);
      assert.ok(r.stdout.includes('RESULT:["info"]'), `并发 save 未全部报 info: ${r.stdout}\n${r.stderr}`);
    }

    const raw = readFileSync(sb.configPath, "utf8");
    const parsed = JSON.parse(raw);
    assert.equal("active" in parsed, false, "保存不得写入顶层 active");
    assert.equal(parsed.startup, "existing", "并发保存应保留磁盘 startup 字段");
    assert.ok(parsed.presets.existing, "并发保存不得丢失原有预设 existing");
    for (let i = 0; i < count; i++) {
      assert.ok(parsed.presets[`p${i}`], `并发报成功却丢失预设 p${i}，当前键=${Object.keys(parsed.presets).join(",")}`);
    }
    assert.deepEqual(leftoverJunk(sb.agentDir), [], "并发完成后不得遗留 .lock 或 .tmp 文件");
  });

  it("6 个独立进程并发直接 savePresetConfig 原子写同一文件：全部成功、JSON 合法、无残留", async (t) => {
    const sb: EnvSandbox = setupSandbox(t, "r1-direct-store");
    const kids = trackChildren(t);
    writeJson(sb.configPath, { presets: {} });

    const childScript = `
      import { savePresetConfig } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, "core/preset-store.ts")).href)};
      const [path, w] = process.argv.slice(1);
      for (let i = 0; i < 15; i++) {
        savePresetConfig(path, { presets: { ["w" + w + "_" + i]: { description: "d" } } });
      }
    `;
    const procs = Array.from({ length: 6 }, (_, w) => {
      const p = runNodeChild(childScript, [sb.configPath, String(w)], { PI_CODING_AGENT_DIR: sb.agentDir }, kids);
      kids.push(p);
      return waitExit(p);
    });
    const results = await Promise.all(procs);
    for (const r of results) {
      assert.equal(r.code, 0, `savePresetConfig 并发写抛错退出: ${r.stderr.slice(-400)}`);
    }
    const parsed = JSON.parse(readFileSync(sb.configPath, "utf8"));
    assert.ok(parsed.presets && typeof parsed.presets === "object");
    assert.deepEqual(leftoverJunk(sb.agentDir), [], "直接并发写后不得遗留锁或临时文件");
  });

  it("不抢活锁：其他存活进程持锁时 save 有界超时报 error、不删锁、不改旧文件，释放后可正常保存", async (t) => {
    const sb: EnvSandbox = setupSandbox(t, "r1-live-lock");
    const kids = trackChildren(t);
    const initialCfg = { presets: { keep: { extensions: ["alpha"] } } };
    writeJson(sb.configPath, initialCfg);
    const beforeText = readFileSync(sb.configPath, "utf8");
    const lockPath = `${sb.configPath}.lock`;

    // 外部真实存活子进程持有锁文件，直到父进程通知才释放
    const holderScript = `
      import { openSync, writeSync, closeSync, rmSync } from "node:fs";
      const [lockPath] = process.argv.slice(1);
      const fd = openSync(lockPath, "wx", 0o600);
      writeSync(fd, JSON.stringify({ pid: process.pid, token: "external-holder-token", createdAt: Date.now() }));
      closeSync(fd);
      process.stdout.write("LOCKED\\n");
      process.stdin.once("data", () => {
        rmSync(lockPath, { force: true });
        process.stdout.write("RELEASED\\n", () => process.exit(0));
      });
    `;
    const holder = runNodeChild(holderScript, [lockPath], { PI_CODING_AGENT_DIR: sb.agentDir }, kids);
    kids.push(holder);
    const holderExit = waitExit(holder, 30_000);
    await new Promise<void>((res, rej) => {
      let buf = "";
      const timer = setTimeout(() => rej(new Error("等待外部持锁超时")), 15_000);
      holder.stdout!.on("data", (d) => {
        buf += String(d);
        if (buf.includes("LOCKED")) { clearTimeout(timer); res(); }
      });
    });
    const lockTextBefore = readFileSync(lockPath, "utf8");

    try {
      const s = await createSessionInstance({ cwd: sb.cwd });
      await s.sessionStart("new");
      const t0 = Date.now();
      const notices = await s.command("save intruder");
      const elapsed = Date.now() - t0;

      assert.ok(notices.some((n) => n.type === "error"), `活锁占用下 save 应报 error: ${JSON.stringify(notices)}`);
      assert.ok(!notices.some((n) => n.type === "info" && n.message.includes("已保存")), "活锁未获取不得报保存成功");
      assert.ok(elapsed < 15_000, `锁等待必须有界（实际 ${elapsed}ms）`);
      assert.equal(readFileSync(sb.configPath, "utf8"), beforeText, "未获取锁失败时旧配置必须字节不变");
      assert.ok(existsSync(lockPath), "竞争者不得删除仍存活持有者的锁文件（不抢活锁）");
      assert.equal(readFileSync(lockPath, "utf8"), lockTextBefore, "活锁文件内容不得被竞争者改写");
    } finally {
      holder.stdin!.write("RELEASE\n");
      await holderExit;
    }

    assert.ok(!existsSync(lockPath), "持有者释放后锁文件应消失");
    const s2 = await createSessionInstance({ cwd: sb.cwd });
    await s2.sessionStart("new");
    const retry = await s2.command("save after-release");
    assert.ok(retry.some((n) => n.type === "info"), `锁释放后重试应成功: ${JSON.stringify(retry)}`);
    const parsed = JSON.parse(readFileSync(sb.configPath, "utf8"));
    assert.ok(parsed.presets.keep && parsed.presets["after-release"], "释放后保存应合并而非覆盖已有预设");
    assert.deepEqual(leftoverJunk(sb.agentDir), []);
  });

  it("死进程遗留的崩溃锁可自动回收，保存成功后清理锁与临时文件", async (t) => {
    const sb: EnvSandbox = setupSandbox(t, "r1-stale-lock");
    const kids = trackChildren(t);
    writeJson(sb.configPath, { presets: { keep: { extensions: ["alpha"] } } });
    const lockPath = `${sb.configPath}.lock`;

    // 子进程写入自己真实 pid 的锁后立刻硬退出（模拟持锁崩溃残留）
    const crashScript = `
      import { openSync, writeSync, closeSync } from "node:fs";
      const fd = openSync(process.argv[1], "wx", 0o600);
      writeSync(fd, JSON.stringify({ pid: process.pid, token: "crashed-token", createdAt: Date.now() }));
      closeSync(fd);
      process.exit(0);
    `;
    const crasher = runNodeChild(crashScript, [lockPath], { PI_CODING_AGENT_DIR: sb.agentDir }, kids);
    const r = await waitExit(crasher);
    assert.equal(r.code, 0);
    assert.ok(existsSync(lockPath), "前置：模拟崩溃后锁文件应残留");

    const s = await createSessionInstance({ cwd: sb.cwd });
    await s.sessionStart("new");
    const notices = await s.command("save recovered");
    assert.ok(notices.some((n) => n.type === "info"), `死进程残留锁应可回收并完成保存: ${JSON.stringify(notices)}`);
    const parsed = JSON.parse(readFileSync(sb.configPath, "utf8"));
    assert.ok(parsed.presets.keep && parsed.presets.recovered);
    assert.ok(!existsSync(lockPath), "保存完成后锁文件必须清理");
    assert.deepEqual(leftoverJunk(sb.agentDir), []);
  });

  it("写盘持续失败（只读目标文件）有界返回 error、旧文件字节保全、锁与 tmp 全清理，恢复权限后可重试", async (t) => {
    const sb: EnvSandbox = setupSandbox(t, "r1-ro-fail");
    writeJson(sb.configPath, { presets: { keep: { extensions: ["alpha"] } } });
    const beforeText = readFileSync(sb.configPath, "utf8");
    chmodSync(sb.configPath, 0o444);
    t.after(() => {
      try { chmodSync(sb.configPath, 0o666); } catch { /* 忽略 */ }
    });

    const s = await createSessionInstance({ cwd: sb.cwd });
    await s.sessionStart("new");
    const t0 = Date.now();
    const notices = await s.command("save blocked");
    const elapsed = Date.now() - t0;

    assert.ok(notices.some((n) => n.type === "error"), `只读目标应报 error: ${JSON.stringify(notices)}`);
    assert.ok(elapsed < 15_000, `退避重试必须有界（实际 ${elapsed}ms）`);
    assert.equal(readFileSync(sb.configPath, "utf8"), beforeText, "写盘失败不得破坏或截断旧文件内容");
    assert.ok(s.getActive().includes("read"), "写盘失败不得破坏会话内状态");
    assert.deepEqual(leftoverJunk(sb.agentDir), [], "写盘失败后锁文件与临时文件都必须清理");

    chmodSync(sb.configPath, 0o666);
    const retry = await s.command("save unblocked");
    assert.ok(retry.some((n) => n.type === "info"), `恢复可写后重试 save 应成功: ${JSON.stringify(retry)}`);
    const parsed = JSON.parse(readFileSync(sb.configPath, "utf8"));
    assert.ok(parsed.presets.keep && parsed.presets.unblocked);
    assert.deepEqual(leftoverJunk(sb.agentDir), []);
  });
});

describe("Round1-2 default/reset 跨进程与分支恢复、defaultTools 修饰符基准", () => {
  const PRESETS = {
    A: { extensions: ["alpha"], exclude: ["bash"] },
    B: { extensions: ["beta"] },
  };

  it("保留宿主 defaultTools 修饰符：+alpha_run 与 read,+bash 进入原生默认且不扩大未选默认，-bash 生效", async (t) => {
    const sb = setupSandbox(t, "r1-dt-modifiers");
    writeJson(sb.configPath, { presets: PRESETS });

    // 1) +alpha_run：宿主真实默认包含 alpha_run（DEFAULT_TOOL_NAMES + alpha_run）
    const s1 = await createWithSettings({ cwd: sb.cwd, defaultTools: ["+alpha_run"], activeTools: [...NATIVE_DEFAULT, "alpha_run"] });
    await s1.sessionStart("new");
    await s1.command("use B");
    assert.ok(sameSet(s1.getActive(), [...NATIVE_DEFAULT, "alpha_run", "beta_run"]),
      `defaultTools ['+alpha_run'] 下原生默认应含 alpha_run，实际=${JSON.stringify(s1.getActive())}`);

    // 2) read,+bash：宿主默认是 read+bash（不含 edit/write），既不丢 bash 也不扩大到 edit/write
    const s2 = await createWithSettings({ cwd: sb.cwd, defaultTools: ["read", "+bash"], activeTools: ["read", "bash"] });
    await s2.sessionStart("new");
    await s2.command("use B");
    assert.ok(sameSet(s2.getActive(), ["read", "bash", "beta_run"]),
      `defaultTools ['read','+bash'] 下目标应为 read+bash+beta_run，实际=${JSON.stringify(s2.getActive())}`);

    // 3) -bash 修饰符：bash 被宿主默认排除，不被强行复活
    const s3 = await createWithSettings({ cwd: sb.cwd, defaultTools: ["-bash"], activeTools: ["read", "edit", "write"] });
    await s3.sessionStart("new");
    await s3.command("use B");
    assert.ok(!s3.getActive().includes("bash") && s3.getActive().includes("beta_run"),
      `defaultTools ['-bash'] 不应激活 bash，实际=${JSON.stringify(s3.getActive())}`);
  });

  it("reset 后未发消息跨进程 resume：不拿 transcript 已过滤工具当基准，reset 与 use default 均恢复原生默认", async (t) => {
    const sb = setupSandbox(t, "r1-reset-resume");
    writeJson(sb.configPath, { presets: PRESETS });

    const s1 = await createWithSettings({ cwd: sb.cwd, defaultTools: [...NATIVE_DEFAULT], activeTools: [...NATIVE_DEFAULT] });
    await s1.sessionStart("new");
    await s1.command("use A");
    const filteredTools = s1.getActive();
    assert.ok(!filteredTools.includes("bash") && filteredTools.includes("alpha_run"), "前置：A 过滤后工具集已变化");
    await s1.command("reset");
    assert.ok(sameSet(s1.getActive(), NATIVE_DEFAULT));

    // 新进程 resume：pi 在 session_start 前从 transcript 恢复了 reset 前的预设 A 工具集
    const s2 = await createWithSettings({
      cwd: sb.cwd,
      defaultTools: [...NATIVE_DEFAULT],
      activeTools: [...filteredTools],
      sessionManager: s1.sm,
    });
    await s2.sessionStart("resume");
    assert.ok(sameSet(s2.getActive(), NATIVE_DEFAULT),
      `reset 记录的分支跨进程 resume 应恢复原生默认 4 工具，实际=${JSON.stringify(s2.getActive())}`);

    // 在已恢复的会话里 use A 再 reset：基准也不能是进入进程时的已过滤工具
    await s2.command("use A");
    await s2.command("reset");
    assert.ok(sameSet(s2.getActive(), NATIVE_DEFAULT),
      `恢复进程内 use A -> reset 应恢复原生默认而非进入时的过滤集，实际=${JSON.stringify(s2.getActive())}`);
  });

  it("reset 与 default 分支切换（session_tree）：跨进程实例切分支不残留其他分支过滤工具，且不丢失宿主 +alpha_run 默认", async (t) => {
    const sb = setupSandbox(t, "r1-tree-reset");
    writeJson(sb.configPath, { presets: PRESETS });
    const hostDefault = [...NATIVE_DEFAULT, "alpha_run"];

    const s1 = await createWithSettings({
      cwd: sb.cwd,
      defaultTools: ["+alpha_run"],
      activeTools: hostDefault,
    });
    await s1.sessionStart("new");
    const rootId = s1.sm.appendMessage({ role: "user", content: [{ type: "text", text: "root" }], timestamp: 1 });

    await s1.command("use A");
    const aLeaf = s1.sm.getLeafId();
    assert.ok(aLeaf, "use A 写入分支记录后应有 leaf");

    await s1.command("reset");
    const resetLeaf = s1.sm.getLeafId();
    assert.ok(resetLeaf && resetLeaf !== aLeaf);

    // 新进程实例当前停在 A 分支叶（进入 session_start 时 activeTools 已被 A 过滤、不含 bash）
    const s2 = await createWithSettings({
      cwd: sb.cwd,
      defaultTools: ["+alpha_run"],
      activeTools: ["read", "edit", "write", "alpha_run"],
      sessionManager: s1.sm,
    });
    // 注意：s1.sm 当前 leaf 在 resetLeaf；先把会话树 leaf 指到 A 叶模拟从 A 分支 resume
    s2.sm.branch(aLeaf!);
    await s2.sessionStart("resume");
    // A 分支恢复自身预设工具集；随后切到 resetLeaf 分支必须恢复含 alpha_run 的原生默认
    s2.sm.branch(resetLeaf!);
    await s2.emit("session_tree", { newLeafId: resetLeaf, oldLeafId: aLeaf });
    assert.ok(sameSet(s2.getActive(), hostDefault),
      `跨进程从 A 分支切到 reset 分支应恢复含 alpha_run 的原生默认，实际=${JSON.stringify(s2.getActive())}`);

    // 切到无 pi-preset 记录的 root 祖先分支也回到原生默认，再切回 A 分支恢复 A
    s2.sm.branch(rootId);
    await s2.emit("session_tree", { newLeafId: rootId, oldLeafId: resetLeaf });
    assert.ok(sameSet(s2.getActive(), hostDefault), `切到无记录祖先分支应回原生默认，实际=${JSON.stringify(s2.getActive())}`);

    s2.sm.branch(aLeaf!);
    await s2.emit("session_tree", { newLeafId: aLeaf, oldLeafId: rootId });
    assert.ok(sameSet(s2.getActive(), ["read", "edit", "write", "alpha_run"]),
      `切回 A 分支应恢复 A 的目标集（alpha_run 在，exclude bash 且无 beta_run），实际=${JSON.stringify(s2.getActive())}`);
  });
});
