/**
 * 追加轮无头回归测试（准入：通用无头可用；ACP 只记录兼容性不作硬门槛）。
 * - 不启动任何编码代理 CLI（不运行 pi/cli.js）；通过普通 `node` 运行测试宿主脚本，
 *   直接调用 pi 1.10.0 公开根导出的 runRpcMode + createAgentSessionRuntime，
 *   经真实 OS stdin/stdout 管道使用官方 JSONL 帧（attachJsonlLineReader/serializeJsonLine）通信。
 * - 验证命令发现、请求 id 关联、extension_ui_request notify 真实送达、8 个子命令、
 *   非法输入、保存失败、双会话、跨进程恢复与 SIGKILL 异常退出；以及零依赖可复现白名单构建。
 * - 全程隔离临时目录、禁止模型请求与网络，不触碰个人配置；ACP 兼容信息仅记录不断言通过。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { findPiPackageRoot, REPO_ROOT, setupSandbox, writeJson } from "../helpers/harness.ts";

const PKG_ROOT = findPiPackageRoot();
const jsonlMod = await import(pathToFileURL(join(PKG_ROOT, "dist/modes/rpc/jsonl.js")).href);
const { attachJsonlLineReader, serializeJsonLine } = jsonlMod;

const HOST_SCRIPT = join(REPO_ROOT, "scripts", "rpc-test-host.mjs");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 测试收尾兜底：异步等待每个子进程真正退出并销毁其 stdio 管道，杜绝失败路径遗留句柄挂住测试进程。 */
function reapProcess(p: ChildProcess): Promise<void> {
  return new Promise((resolvePromise) => {
    const finish = () => {
      try { p.stdin?.destroy(); } catch {}
      try { p.stdout?.destroy(); } catch {}
      try { p.stderr?.destroy(); } catch {}
      resolvePromise();
    };
    if (p.exitCode !== null || p.signalCode !== null) { finish(); return; }
    const timer = setTimeout(() => { try { p.kill("SIGKILL"); } catch {} }, 1500);
    p.once("exit", () => { clearTimeout(timer); finish(); });
    try { p.stdin?.end(); } catch {}
    setTimeout(() => { if (p.exitCode === null && p.signalCode === null) { try { p.kill("SIGKILL"); } catch {} } }, 400);
  });
}

function trackProcs(t: any, procs: ChildProcess[]) {
  t.after(async () => {
    await Promise.all(procs.map((p) => reapProcess(p)));
  });
}

async function waitExit(proc: ChildProcess, timeoutMs = 10_000): Promise<number | null> {
  if (proc.exitCode !== null) return proc.exitCode;
  return await new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error(`进程未在 ${timeoutMs}ms 内退出`)), timeoutMs);
    proc.once("exit", (code) => { clearTimeout(timer); res(code); });
  });
}

async function startRpcHost(t: any, sb: any, opts: {
  mode?: string;
  cwd?: string;
  entryPath?: string;
  reason?: string;
  sessionDir?: string;
  sessionFile?: string;
} = {}) {
  const procs: ChildProcess[] = [];
  trackProcs(t, procs);
  const tag = `${Math.floor(Math.random() * 1e9)}`;
  const homeDir = join(sb.root, `home-${tag}`);
  const tmpDir = join(sb.root, `tmp-${tag}`);
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(tmpDir, { recursive: true });

  const args = [
    HOST_SCRIPT,
    "--pi-root", PKG_ROOT,
    "--entry", opts.entryPath ?? join(REPO_ROOT, "index.ts"),
    "--agent-dir", sb.agentDir,
    "--cwd", opts.cwd ?? sb.cwd,
    "--session-mode", opts.mode ?? "inmem",
  ];
  if (opts.sessionDir) args.push("--session-dir", opts.sessionDir);
  if (opts.sessionFile) args.push("--session-file", opts.sessionFile);

  const child = spawn(process.execPath, args, {
    cwd: opts.cwd ?? sb.cwd,
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: sb.agentDir,
      HOME: homeDir,
      USERPROFILE: homeDir,
      TMPDIR: tmpDir, TMP: tmpDir, TEMP: tmpDir,
      TEST_SESSION_REASON: opts.reason ?? "resume",
      PI_OFFLINE: "1",
      PI_SKIP_VERSION_CHECK: "1",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  procs.push(child);

  const frames: any[] = [];
  const nonJsonLines: string[] = [];
  let stderrText = "";
  child.stderr!.on("data", (d) => { stderrText += String(d); });
  attachJsonlLineReader(child.stdout!, (line: string) => {
    if (line.trim().length === 0) return;
    try {
      frames.push(JSON.parse(line));
    } catch {
      nonJsonLines.push(line);
    }
  });

  const t0 = Date.now();
  while (!stderrText.includes("RPC_HOST_READY")) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`RPC 宿主提前退出 code=${child.exitCode} stderr=${stderrText}`);
    }
    if (Date.now() - t0 > 20_000) throw new Error(`等待 RPC_HOST_READY 超时: ${stderrText}`);
    await sleep(10);
  }
  const readyMs = Date.now() - t0;

  let seq = 0;
  const allSeenErrorFrames: any[] = [];

  const host = {
    child,
    pid: child.pid!,
    readyMs,
    frames,
    nonJsonLines,
    stderr: () => stderrText,

    /** 发送一条 JSONL-RPC 请求，严格等待并只匹配同 id 的 response，返回该请求前后到达的通知帧。 */
    async request(obj: Record<string, any>, explicitId?: string, timeoutMs = 12_000) {
      const id = explicitId ?? `req-${++seq}`;
      const startIdx = frames.length;
      child.stdin!.write(serializeJsonLine({ id, ...obj }));
      const start = Date.now();
      for (;;) {
        const foundIdx = frames.findIndex((f, i) => i >= startIdx && f && f.type === "response" && f.id === id);
        if (foundIdx !== -1) {
          const slice = frames.slice(startIdx, foundIdx + 1);
          const sameIdCount = frames.filter((f) => f && f.type === "response" && f.id === id).length;
          assert.equal(sameIdCount, 1, `同一 id 收到重复 response: ${id}`);
          const errFrames = slice.filter((f) => f.type === "extension_error");
          allSeenErrorFrames.push(...errFrames);
          const notifies = slice.filter((f) => f.type === "extension_ui_request" && f.method === "notify");
          return { response: frames[foundIdx], frames: slice, notifies, errFrames };
        }
        if (Date.now() - start > timeoutMs) {
          throw new Error(`RPC 请求超时 ${JSON.stringify(obj)} stderr=${stderrText.slice(-2000)}`);
        }
        await sleep(5);
      }
    },

    async preset(sub: string) {
      const message = sub.startsWith("/") ? sub : sub === "" ? "/preset" : `/preset ${sub}`;
      const r = await this.request({ type: "prompt", message });
      return {
        response: r.response,
        notifies: r.notifies,
        types: r.notifies.map((n: any) => n.notifyType),
        texts: r.notifies.map((n: any) => n.message as string),
        lastText: r.notifies.length ? String(r.notifies.at(-1)!.message) : "",
        lastType: r.notifies.length ? r.notifies.at(-1)!.notifyType : undefined,
        allTexts: () => r.notifies.map((n: any) => String(n.message)).join("\n"),
      };
    },

    async status() {
      const r = await this.preset("status");
      return { ...r, count: Number(/·\s*(\d+)\s*个激活工具/.exec(r.lastText)?.[1] ?? NaN) };
    },

    async closeExpectZero() {
      child.stdin!.end();
      const code = await waitExit(child, 10_000);
      assert.equal(code, 0, `stdin EOF 优雅退出码应为 0，实际=${code} stderr=${stderrText.slice(-1000)}`);
      assert.deepEqual(nonJsonLines, [], `stdout 出现非 JSONL 行: ${nonJsonLines.join(" | ")}`);
    },
  };
  return host;
}

function toolCountFromText(text: string): number {
  return Number(/·\s*(\d+)\s*个激活工具/.exec(text)?.[1] ?? NaN);
}

/** 纯 Node 读取 .tar.gz（gunzip + ustar 512 字节头解析）并解包到隔离目录。 */
function unpackTarGz(archivePath: string, destDir: string): string[] {
  const tar = gunzipSync(readFileSync(archivePath));
  const written: string[] = [];
  let off = 0;
  while (off + 512 <= tar.length) {
    const header = tar.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const size = parseInt(header.subarray(124, 136).toString("utf8").replace(/\0.*$/, "").trim() || "0", 8);
    const typeFlag = String.fromCharCode(header[156]);
    assert.ok(!name.startsWith("/") && !name.includes(".."), `非法归档路径: ${name}`);
    off += 512;
    const content = tar.subarray(off, off + size);
    if (typeFlag === "0" || typeFlag === "\0") {
      const abs = join(destDir, name);
      mkdirSync(join(abs, ".."), { recursive: true });
      writeFileSync(abs, content);
      written.push(name);
    }
    off += Math.ceil(size / 512) * 512;
  }
  return written;
}

describe("无头 JSONL-RPC（官方 runRpcMode + AgentSessionRuntime，非编码 CLI）", () => {
  it("JSONL-RPC 启动、命令发现、id 请求关联与通知真实送达：list/status/show/use/enable/disable/save/reset 全通", async (t) => {
    const sb = setupSandbox(t, "hl-rpc-main");
    const initialCfg = {
      presets: {
        alpha: { description: "Alpha 说明", exclude: ["write"] },
        beta: { description: "Beta 描述", exclude: ["edit"] },
      },
    };
    writeJson(sb.configPath, initialCfg);
    const diskBefore = readFileSync(sb.configPath, "utf8");
    const h = await startRpcHost(t, sb);
    console.log(`RPC readyMs=${h.readyMs}`);

    // 命令发现
    const cmds = await h.request({ type: "get_commands" });
    assert.equal(cmds.response.success, true);
    const presetCmd = cmds.response.data.commands.find((c: any) => c.name === "preset");
    assert.ok(presetCmd, `get_commands 必须发现 preset 命令: ${JSON.stringify(cmds.response.data)}`);
    assert.equal(presetCmd.source, "extension");
    assert.ok(typeof presetCmd.description === "string" && presetCmd.description.length > 0);

    const st0 = await h.request({ type: "get_state" });
    assert.equal(st0.response.success, true);
    assert.ok(typeof st0.response.data.sessionId === "string" && st0.response.data.sessionId.length > 0);
    assert.equal(st0.response.data.isStreaming, false);

    // 并发多请求不同 id 关联（乱序 id 同时发出）
    const ids = ["z-last", "a-first", "m-1", "b-9"];
    const results = await Promise.all(ids.map((id, i) => h.request({ type: "get_state" }, id).then((r) => ({ sentId: id, idx: i, r }))));
    for (const item of results) {
      assert.equal(item.r.response.id, item.sentId);
      assert.equal(item.r.response.type, "response");
      assert.equal(item.r.response.success, true);
    }

    // 初始状态与工具数
    const sInit = await h.status();
    assert.ok(sInit.notifies.length >= 1 && sInit.lastType === "info");
    assert.ok(sInit.lastText.includes("当前预设：default"), sInit.lastText);
    const initialCount = sInit.count;
    assert.ok(Number.isInteger(initialCount) && initialCount >= 4, `初始工具数可观察: ${sInit.lastText}`);

    // list / show
    const l = await h.preset("list");
    assert.equal(l.lastType, "info");
    assert.ok(l.allTexts().includes("default") && l.allTexts().includes("alpha") && l.allTexts().includes("beta"));
    assert.ok(l.allTexts().includes("（当前）"), `list 标注当前预设: ${l.allTexts()}`);

    const showA = await h.preset("show alpha");
    assert.equal(showA.lastType, "info");
    assert.ok(showA.allTexts().includes("alpha") && showA.allTexts().includes("Alpha 说明"));
    const showB = await h.preset("show beta");
    assert.ok(showB.allTexts().includes("Beta 描述"));

    // use（不写盘，真实改变工具数）
    const u = await h.preset("use alpha");
    assert.equal(u.lastType, "info");
    assert.ok(u.allTexts().includes("alpha"));
    assert.equal(readFileSync(sb.configPath, "utf8"), diskBefore, "use 仅会话，不写共享配置");
    const sA = await h.status();
    assert.ok(sA.lastText.includes("当前预设：alpha"));
    // 预设 alpha 无 extensions 选择，目标集 = 原生默认 defaultTools(4) − exclude(write) = 3 个内置工具
    assert.equal(sA.count, 3, `alpha exclude write 目标应为 3 个原生默认工具: ${sA.lastText}`);

    // enable / disable 真实改变激活集
    const e1 = await h.preset("enable alpha_run");
    assert.equal(e1.lastType, "info");
    assert.equal((await h.status()).count, sA.count + 1, "enable alpha_run 后工具数 +1");
    const d1 = await h.preset("disable alpha_run");
    assert.equal(d1.lastType, "info");
    assert.equal((await h.status()).count, sA.count, "disable alpha_run 后恢复 alpha 基准数");
    const d2 = await h.preset("disable bash");
    assert.equal(d2.lastType, "info");
    assert.equal((await h.status()).count, sA.count - 1, "disable 原生 bash 生效（bash 可被会话 disable）");

    // save 显式落盘、保留原预设且不写 active
    const sv = await h.preset("save alpha-saved");
    assert.equal(sv.lastType, "info");
    assert.ok(sv.allTexts().includes("alpha-saved"));
    const savedJson = JSON.parse(readFileSync(sb.configPath, "utf8"));
    assert.ok(savedJson.presets["alpha-saved"] && savedJson.presets.alpha && savedJson.presets.beta);
    assert.equal("active" in savedJson, false);

    // reset 恢复 default 与初始基准
    const rs = await h.preset("reset");
    assert.equal(rs.lastType, "info");
    const sReset = await h.status();
    assert.ok(sReset.lastText.includes("当前预设：default"));
    assert.equal(sReset.count, initialCount, `reset 恢复初始工具基准: ${sReset.lastText} (期望数=${initialCount})`);

    // 无参 /preset 在 RPC 无头下回退状态，绝不打开 TUI ui.custom
    const bare = await h.preset("");
    assert.equal(bare.lastType, "info");
    assert.ok(bare.lastText.includes("当前预设：default"));

    // 通知帧结构证据：每个 notify 都是官方 extension_ui_request 且带 id/method/notifyType/message
    for (const f of h.frames.filter((x) => x.method === "notify")) {
      assert.equal(f.type, "extension_ui_request");
      assert.ok(typeof f.id === "string" && f.id.length > 0);
      assert.ok(["info", "warning", "error"].includes(f.notifyType), `notifyType 合法: ${JSON.stringify(f)}`);
      assert.equal(typeof f.message, "string");
    }
    // 全程未抛出未捕获扩展错误（无 extension_error 帧）
    assert.ok(!h.frames.some((f) => f.type === "extension_error"), "不应有 extension_error 帧");
    await h.closeExpectZero();
  });

  it("非法输入、未知 RPC 命令与坏 JSONL 帧：warning/error 真实反馈且不中断后续服务", async (t) => {
    const sb = setupSandbox(t, "hl-invalid");
    const cfgText = JSON.stringify({ presets: { alpha: { extensions: ["alpha"] } } }, null, 2);
    writeFileSync(sb.configPath, cfgText, "utf8");
    const h = await startRpcHost(t, sb);

    const badCases: Array<[string, string]> = [
      ["use", "用法"],
      ["use ghost", "ghost"],
      ["show ghost", "ghost"],
      ["enable", "用法"],
      ["enable no_such_tool_xyz", "未注册"],
      ["disable", "用法"],
      ["save", "拒绝"], // default 无参 save 拒绝写盘
      ["disable no_such_tool_2", "未注册"],
      ["list extra ok", "可用预设"], // list 忽略多余词仍可列
      ["subcmd-with-dash extra", "未知或非法"],
    ];
    for (const [sub, expectSub] of badCases) {
      const r = await h.preset(sub);
      assert.equal(r.response.success, true, `handler 不抛异常: ${sub}`);
      assert.ok(r.notifies.length >= 1, `${sub} 必须有通知反馈`);
      if (expectSub !== "可用预设") {
        assert.equal(r.lastType, "warning", `${sub} 应 warning 反馈，实际=${JSON.stringify(r.types)} ${r.allTexts()}`);
      }
      assert.ok(r.allTexts().includes(expectSub), `${sub} 反馈应含 ${expectSub}，实际=${r.allTexts()}`);
    }

    // 无参 save 在 default 下绝不写坏原文件
    assert.equal(readFileSync(sb.configPath, "utf8"), cfgText);
    const stAfter = await h.status();
    assert.ok(stAfter.lastText.includes("当前预设：default"), "非法输入不改变当前预设");

    // 未知 RPC 命令类型：官方 error 响应带原 id
    const unk = await h.request({ type: "not_a_real_rpc_method" }, "unknown-req-1");
    assert.equal(unk.response.success, false);
    assert.equal(unk.response.id, "unknown-req-1");
    assert.ok(String(unk.response.error).includes("Unknown command"), JSON.stringify(unk.response));

    // 坏 JSONL 行：官方 runRpcMode 输出 command='parse'、success=false 的 response（无 id）
    const before = h.frames.length;
    h.child.stdin!.write("{this is not valid json\n");
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !h.frames.slice(before).some((f) => f.type === "response" && f.command === "parse")) {
      await sleep(10);
    }
    const parseResp = h.frames.slice(before).find((f) => f.type === "response" && f.command === "parse");
    assert.ok(parseResp, "坏 JSONL 必须收到官方 parse 错误 response");
    assert.equal(parseResp.success, false);
    assert.ok(String(parseResp.error).includes("Failed to parse command"), JSON.stringify(parseResp));
    assert.equal(parseResp.id, undefined, "官方坏行 parse 错误 response 无关联 id（已核实 rpc-mode.js 行为）");

    // 坏帧后宿主未崩溃，继续正常服务
    const after = await h.request({ type: "get_state" }, "after-bad-json");
    assert.equal(after.response.success, true);
    assert.equal(after.response.id, "after-bad-json");
    assert.ok(!h.frames.some((f) => f.type === "extension_error"), "非法输入不得触发 extension_error");
    await h.closeExpectZero();
  });

  it("保存失败经 RPC 送达 error/warning 反馈、旧数据与坏文件保全，恢复后重试成功", async (t) => {
    const sb = setupSandbox(t, "hl-save-fail");
    writeJson(sb.configPath, { presets: { alpha: { exclude: ["write"] } } });
    const originalText = readFileSync(sb.configPath, "utf8");
    const h = await startRpcHost(t, sb);
    await h.preset("use alpha");

    // 场景 1：目标路径被目录占用 -> save handler 捕获异常不抛出、通知 error 真实送达
    rmSync(sb.configPath, { force: true });
    mkdirSync(sb.configPath);
    const rDir = await h.preset("save alpha");
    assert.equal(rDir.response.success, true, "save 写盘失败 handler 不抛异常");
    assert.ok(rDir.types.includes("error"), `写盘失败须有 error 级 notify 帧送达: ${JSON.stringify(rDir.notifies)}`);
    assert.ok(rDir.allTexts().includes("失败"), rDir.allTexts());
    assert.ok(!rDir.types.includes("info"), "写盘失败不得误报成功 info");

    // 恢复后重试成功
    rmSync(sb.configPath, { recursive: true, force: true });
    writeFileSync(sb.configPath, originalText, "utf8");
    const rRetry = await h.preset("save alpha");
    assert.equal(rRetry.lastType, "info", `恢复后 save 成功: ${rRetry.allTexts()}`);

    // 场景 2：只读文件持续失败 -> error 通知且旧字节原样不动、无 .lock/.tmp 残留
    const beforeRO = readFileSync(sb.configPath, "utf8");
    chmodSync(sb.configPath, 0o444);
    t.after(() => { try { chmodSync(sb.configPath, 0o666); } catch {} });
    const rRO = await h.preset("save blocked-ro");
    assert.ok(rRO.types.includes("error"), `只读写盘失败必须送达 error notify: ${JSON.stringify(rRO.notifies)}`);
    assert.equal(readFileSync(sb.configPath, "utf8"), beforeRO, "失败时旧文件字节不变");
    assert.deepEqual(readdirSync(sb.agentDir).filter((f) => f.endsWith(".lock") || f.endsWith(".tmp")), [], "无锁或临时文件残留");
    chmodSync(sb.configPath, 0o666);

    // 场景 3：坏 JSON 配置绝不覆盖
    const badText = "{ definitely bad json";
    writeFileSync(sb.configPath, badText, "utf8");
    const rBad = await h.preset("save overwrite-bad");
    assert.equal(rBad.lastType, "warning", `坏配置拒绝覆盖给 warning: ${JSON.stringify(rBad.types)}`);
    assert.equal(readFileSync(sb.configPath, "utf8"), badText, "坏配置文件原样保留");

    assert.ok(!h.frames.some((f) => f.type === "extension_error"), "保存失败不得冒泡为 extension_error");
    await h.closeExpectZero();
  });

  it("双会话隔离：两个不同 PID 并发 JSONL-RPC 宿主共享 cwd/agentDir 互不串扰，new_session 独立", async (t) => {
    const sb = setupSandbox(t, "hl-two-sessions");
    writeJson(sb.configPath, { presets: { alpha: { exclude: ["write"] }, beta: { exclude: ["edit"] } } });
    const diskBefore = readFileSync(sb.configPath, "utf8");
    const a = await startRpcHost(t, sb);
    const b = await startRpcHost(t, sb);
    assert.notEqual(a.pid, b.pid, "两个并发会话必须是不同 OS PID");
    assert.notEqual(a.pid, process.pid);
    assert.notEqual(b.pid, process.pid);

    await a.preset("use alpha");
    await a.preset("disable bash");
    const saA = await a.status();
    assert.ok(saA.lastText.includes("当前预设：alpha"));

    const sbInitial = await b.status();
    assert.ok(sbInitial.lastText.includes("当前预设：default"), `A 切换不影响并存会话 B: ${sbInitial.lastText}`);

    await b.preset("use beta");
    const sbAfter = await b.status();
    assert.ok(sbAfter.lastText.includes("当前预设：beta"));
    const saStill = await a.status();
    assert.ok(saStill.lastText.includes("当前预设：alpha"), `B 切换不影响 A: ${saStill.lastText}`);
    assert.equal(saStill.count, saA.count, "B 的操作不改 A 的工具集");
    assert.equal(readFileSync(sb.configPath, "utf8"), diskBefore, "双会话临时切换都不写共享配置");

    // A 发送 RPC new_session：A 新会话状态回 default，B 仍为 beta
    const ns = await a.request({ type: "new_session" });
    assert.equal(ns.response.success, true);
    const aNew = await a.status();
    assert.ok(aNew.lastText.includes("当前预设：default"), `new_session 后 A 回 default: ${aNew.lastText}`);
    const bStill = await b.status();
    assert.ok(bStill.lastText.includes("当前预设：beta"));

    // 关闭 B 后 A 仍可独立正常服务
    await b.closeExpectZero();
    const aGetState = await a.request({ type: "get_state" });
    assert.equal(aGetState.response.success, true);
    await a.closeExpectZero();
  });

  it("恢复：磁盘 Session 经新 PID JSONL-RPC 宿主 resume / startup（非新分支）恢复分支记录而非配置 startup", async (t) => {
    const sb = setupSandbox(t, "hl-recover");
    const sessionDir = join(sb.root, "sessions");
    mkdirSync(sessionDir, { recursive: true });
    writeJson(sb.configPath, { presets: { alpha: { exclude: ["write"] }, beta: { exclude: ["edit"] } } });

    const h1 = await startRpcHost(t, sb, { mode: "disk-new", sessionDir });
    const st1 = await h1.request({ type: "get_state" });
    const sessionFile = st1.response.data.sessionFile;
    assert.ok(typeof sessionFile === "string" && existsSync(sessionFile), `磁盘 .jsonl 已生成: ${sessionFile}`);

    await h1.preset("use alpha");
    await h1.preset("disable bash");
    const endStatus1 = await h1.status();
    assert.ok(endStatus1.lastText.includes("当前预设：alpha"));
    await h1.closeExpectZero();

    const jsonlLines = readFileSync(sessionFile, "utf8").split(/\r?\n/).filter(Boolean);
    for (const line of jsonlLines) JSON.parse(line); // 每行都是完整合法 JSON

    // 关闭后修改配置 startup 指向 beta：resume 与非新 startup 都必须按分支记录恢复 alpha 而非 startup
    writeJson(sb.configPath, { startup: "beta", presets: { alpha: { exclude: ["write"] }, beta: { exclude: ["edit"] } } });

    const h2 = await startRpcHost(t, sb, { mode: "disk-open", sessionFile, reason: "resume" });
    const st2 = await h2.status();
    assert.ok(st2.lastText.includes("当前预设：alpha"), `跨 PID resume 恢复分支 alpha 而非 startup beta: ${st2.lastText}`);
    assert.equal(st2.count, endStatus1.count, "跨 PID resume 恢复分支 disable 后的工具集数量一致");
    await h2.closeExpectZero();

    // pi 1.10.0 CLI --continue 启动时发 reason='startup' 但分支非全新：同样恢复分支记录
    const h3 = await startRpcHost(t, sb, { mode: "disk-open", sessionFile, reason: "startup" });
    const st3 = await h3.status();
    assert.ok(st3.lastText.includes("当前预设：alpha"), `非新分支 reason=startup 也不得应用 startup=beta: ${st3.lastText}`);
    assert.equal(st3.count, endStatus1.count);
    await h3.closeExpectZero();
  });

  it("异常退出：SIGKILL 硬杀正在 save 的宿主后配置始终合法 JSON，残留死锁可自动恢复", async (t) => {
    const sb = setupSandbox(t, "hl-sigkill");
    writeJson(sb.configPath, { presets: { keep: { exclude: ["read"] } } });

    let leftoverLockRounds = 0;
    for (let round = 0; round < 6; round++) {
      const h = await startRpcHost(t, sb, { mode: "inmem" });
      // 写入 save 命令后不按协议关闭，按递增微延迟直接 SIGKILL 强杀进程（绕过 JS finally）
      h.child.stdin!.write(serializeJsonLine({ id: `kill-${round}`, type: "prompt", message: `/preset save k${round}` }));
      await sleep(round * 4);
      h.child.kill("SIGKILL");
      await new Promise((res) => h.child.once("exit", res));

      const raw = readFileSync(sb.configPath, "utf8");
      const parsed = JSON.parse(raw); // 若写坏会直接抛错使测试失败
      assert.ok(parsed && parsed.presets && typeof parsed.presets === "object", "异常退出后配置根结构必须完整");
      assert.ok(parsed.presets.keep, "已有预设 keep 不得因并发硬杀而丢失");
      if (readdirSync(sb.agentDir).some((f) => f.endsWith(".lock"))) leftoverLockRounds++;
    }

    // 硬杀之后启动新 PID 宿主保存：若有死锁残留必须自动回收且完成保存、不遗留 .lock
    const survivor = await startRpcHost(t, sb);
    const r = await survivor.preset("save after-sigkill");
    assert.equal(r.lastType, "info", `SIGKILL 后新宿主必须能正常保存: ${JSON.stringify(r.texts)}`);
    const finalParsed = JSON.parse(readFileSync(sb.configPath, "utf8"));
    assert.ok(finalParsed.presets["after-sigkill"] && finalParsed.presets.keep);
    assert.deepEqual(readdirSync(sb.agentDir).filter((f) => f.endsWith(".lock")), [], "恢复保存后不得遗留 .lock 文件");
    console.log(`SIGKILL rounds=6 leftoverLockRounds=${leftoverLockRounds} finalConfigPresets=${Object.keys(finalParsed.presets).join(",")}`);
    await survivor.closeExpectZero();
  });
});

describe("零额外依赖可复现白名单构建与产物独立加载", () => {
  it("两次 npm 级构建字节一致，白名单无测试/历史/个人路径，隔离解包仅从产物经真实 loader 与 SDK 加载可用", async (t) => {
    const sb = setupSandbox(t, "hl-build-verify");
    const outA = join(sb.root, "a.tar.gz");
    const outB = join(sb.root, "b.tar.gz");
    const buildScript = join(REPO_ROOT, "scripts/build.mjs");

    const r1 = spawnSync(process.execPath, [buildScript, "--out", outA], { encoding: "utf8", timeout: 30_000 });
    const r2 = spawnSync(process.execPath, [buildScript, "--out", outB], { encoding: "utf8", timeout: 30_000 });
    assert.equal(r1.status, 0, `构建 1 失败: ${r1.stderr}`);
    assert.equal(r2.status, 0, `构建 2 失败: ${r2.stderr}`);
    const s1 = JSON.parse(r1.stdout.trim());
    const s2 = JSON.parse(r2.stdout.trim());
    assert.equal(s1.archiveSha256, s2.archiveSha256, "两次构建 SHA-256 必须相同（可复现）");
    assert.equal(s1.bytes, s2.bytes);
    assert.ok(readFileSync(outA).equals(readFileSync(outB)), "两次构建产物必须逐字节相等");

    const unpackDir = join(sb.root, "unpacked");
    mkdirSync(unpackDir, { recursive: true });
    const written = unpackTarGz(outA, unpackDir).sort();
    for (const p of written) {
      assert.ok(!/^(tests|node_modules|\.git)(\/|$)/.test(p), `产物不得含测试/依赖/历史: ${p}`);
      assert.ok(!p.endsWith(".lock") && !p.endsWith(".tmp") && p !== "AGENTS.md", `不得含中间态或内部协作文档: ${p}`);
    }
    assert.ok(written.includes("MANIFEST.json"));

    const manifest = JSON.parse(readFileSync(join(unpackDir, "MANIFEST.json"), "utf8"));
    assert.deepEqual(manifest.productFiles, ["core/preset-core.ts", "core/preset-store.ts", "index.ts", "runtime/extension.ts", "ui/panel.ts"]);
    for (const rel of manifest.productFiles) assert.ok(written.includes(rel), `包内必须含产品文件 ${rel}`);
    assert.ok(!readFileSync(buildScript, "utf8").includes("docs/final"), "构建脚本不得依赖 docs/final 等私有引用");
    assert.equal("docsRef" in manifest, false, "manifest 不得记录外部分支引用");
    assert.equal("docsRefSha" in manifest, false, "manifest 不得记录历史提交");
    assert.ok(manifest.provenance.docsAndSkillsSource.includes("当前检出"), "明确文档/技能来自当前检出");
    for (const entry of manifest.files) {
      const abs = join(unpackDir, entry.path);
      assert.ok(existsSync(abs), `manifest 文件存在: ${entry.path}`);
      assert.ok(!readFileSync(abs, "utf8").includes(REPO_ROOT), `产物内容不得嵌入源码树个人绝对路径: ${entry.path}`);
      if (entry.source.startsWith("product")) assert.ok(manifest.productFiles.includes(entry.path));
      else assert.match(entry.source, /^(docs|skills)\(checkout\)$/, `非产品条目必须来自当前检出: ${entry.path}`);
    }

    // 发行包必须带齐文档、技能与 zero/minimal 模板，且解包内容与当前检出逐字节一致。
    const requiredDocsSkills = [
      "LICENSE",
      "README.md",
      "README.en.md",
      "README.ja.md",
      "README.es.md",
      "docs/contract.md",
      "docs/develop.md",
      "docs/images/panel.svg",
      "docs/images/preset.svg",
      "skills/pi-preset/SKILL.md",
      "skills/pi-preset/zero.json",
      "skills/pi-preset/minimal.json",
    ];
    for (const rel of requiredDocsSkills) {
      assert.ok(written.includes(rel), `发行包必须包含 ${rel}`);
      assert.ok(
        readFileSync(join(unpackDir, rel)).equals(readFileSync(join(REPO_ROOT, rel))),
        `解包内容必须与当前检出逐字节一致: ${rel}`,
      );
    }
    for (const rel of ["skills/pi-preset/SKILL.md", "skills/pi-preset/zero.json", "skills/pi-preset/minimal.json"]) {
      assert.ok(manifest.skillFiles.includes(rel), `manifest.skillFiles 必须列出 ${rel}`);
    }

    // 子进程 cwd 为完全独立的空目录，只给解包目录路径，绝不传源码树路径 -> 验证不从源码树偷读
    const isolatedCwd = join(sb.root, "isolated-runner-cwd");
    const artifactAgentDir = join(sb.root, "artifact-agent");
    mkdirSync(isolatedCwd, { recursive: true });
    mkdirSync(artifactAgentDir, { recursive: true });
    writeJson(join(artifactAgentDir, "pi-preset.json"), { presets: { alpha: { exclude: ["write"] } } });

    const verifyChild = `
      import { join, resolve } from "node:path";
      import { pathToFileURL } from "node:url";
      import assert from "node:assert/strict";
      const [piRoot, unpackedDir, agentDir, workCwd] = process.argv.slice(1);
      const core = await import(pathToFileURL(join(piRoot, "dist/index.js")).href);
      const loader = await import(pathToFileURL(join(piRoot, "dist/core/extensions/loader.js")).href);
      const bus = await import(pathToFileURL(join(piRoot, "dist/core/event-bus.js")).href);
      core.initTheme("dark", false);

      const unpackedIdx = join(unpackedDir, "index.ts");
      // 1) 官方 loadExtensions 加载产物 index.ts
      const loaded = await loader.loadExtensions([unpackedIdx], workCwd, bus.createEventBus(), loader.createExtensionRuntime());
      assert.equal(loaded.errors.length, 0, JSON.stringify(loaded.errors));
      const ext = loaded.extensions[0];
      assert.ok(resolve(ext.path).startsWith(resolve(unpackedDir) + "/") || resolve(ext.path).startsWith(resolve(unpackedDir) + "\\\\") || resolve(ext.path) === resolve(unpackedIdx),
        "扩展必须来自解包目录而非源码树: " + ext.path);
      assert.ok(resolve(ext.path) !== resolve(unpackedDir, "..", "..", "..", "index.ts"));

      // 2) 官方 SDK createAgentSession 加载产物并执行 /preset
      const notices = [];
      const settingsManager = core.SettingsManager.create(workCwd, agentDir);
      const rl = new core.DefaultResourceLoader({
        cwd: workCwd, agentDir, settingsManager, additionalExtensionPaths: [unpackedIdx],
        noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      });
      await rl.reload();
      const { session, extensionsResult } = await core.createAgentSession({
        cwd: workCwd, agentDir, sessionManager: core.SessionManager.inMemory(workCwd), resourceLoader: rl, settingsManager,
      });
      assert.equal(extensionsResult.errors.length, 0, JSON.stringify(extensionsResult.errors));
      await session.bindExtensions({ uiContext: { notify(message, type = "info") { notices.push({ message, type }); } }, mode: "rpc" });
      await session.prompt("/preset use alpha");
      await session.prompt("/preset status");
      session.dispose();
      process.stdout.write(JSON.stringify({ extPath: ext.path, notices }) + "\\n");
    `;
    const vc = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", verifyChild, PKG_ROOT, unpackDir, artifactAgentDir, isolatedCwd], {
      cwd: isolatedCwd,
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: artifactAgentDir,
        HOME: artifactAgentDir,
        USERPROFILE: artifactAgentDir,
        TMPDIR: join(sb.root, "vc-tmp"),
        TMP: join(sb.root, "vc-tmp"),
        TEMP: join(sb.root, "vc-tmp"),
        PI_OFFLINE: "1",
      },
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(vc.status, 0, `解包产物独立加载/执行失败: ${vc.stderr}`);
    const parsed = JSON.parse(vc.stdout.trim());
    assert.ok(resolve(parsed.extPath).startsWith(resolve(unpackDir)), `加载入口路径在解包目录内: ${parsed.extPath}`);
    const texts = parsed.notices.map((n: any) => n.message);
    assert.ok(texts.some((m: string) => m.includes("已切换预设 alpha")), `产物 use 生效: ${JSON.stringify(texts)}`);
    assert.ok(texts.some((m: string) => m.includes("当前预设：alpha")), `产物 status 生效: ${JSON.stringify(texts)}`);
    console.log(`BUILD_VERIFIED bytes=${s1.bytes} sha256=${s1.archiveSha256} entries=${s1.entryCount} source=checkout skillsCount=${s1.skillsCount} artifactStatus=${JSON.stringify(texts.filter((m: string) => m.startsWith("当前预设")))}`);
  });

  it("缺少白名单文档或技能模板时构建明确失败且不产出归档", async (t) => {
    const sb = setupSandbox(t, "hl-build-missing");
    const stageRoot = join(sb.root, "stage");
    const sourceFiles = [
      "scripts/build.mjs",
      "core/preset-core.ts",
      "core/preset-store.ts",
      "index.ts",
      "runtime/extension.ts",
      "ui/panel.ts",
      "LICENSE",
      "README.md",
      "README.en.md",
      "README.ja.md",
      "README.es.md",
      "docs/contract.md",
      "docs/develop.md",
      "docs/images/panel.svg",
      "docs/images/preset.svg",
      "skills/pi-preset/SKILL.md",
      "skills/pi-preset/minimal.json",
      "skills/pi-preset/zero.json",
    ];
    for (const rel of sourceFiles) {
      const dest = join(stageRoot, rel);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, readFileSync(join(REPO_ROOT, rel)));
    }
    const missingCases: Array<[string, RegExp]> = [
      ["LICENSE", /白名单文档文件缺失/],
      ["README.md", /白名单文档文件缺失/],
      ["README.en.md", /白名单文档文件缺失/],
      ["README.ja.md", /白名单文档文件缺失/],
      ["README.es.md", /白名单文档文件缺失/],
      ["docs/contract.md", /白名单文档文件缺失/],
      ["docs/develop.md", /白名单文档文件缺失/],
      ["docs/images/panel.svg", /白名单文档文件缺失/],
      ["docs/images/preset.svg", /白名单文档文件缺失/],
      ["skills/pi-preset/SKILL.md", /白名单技能文件缺失/],
      ["skills/pi-preset/zero.json", /白名单技能文件缺失/],
      ["skills/pi-preset/minimal.json", /白名单技能文件缺失/],
    ];
    for (const [missing, pattern] of missingCases) {
      const abs = join(stageRoot, missing);
      rmSync(abs, { force: true });
      try {
        const out = join(sb.root, `missing-${missing.replace(/[\\/.]/g, "_")}.tar.gz`);
        const r = spawnSync(process.execPath, [join(stageRoot, "scripts/build.mjs"), "--out", out], {
          encoding: "utf8",
          timeout: 30_000,
        });
        assert.notEqual(r.status, 0, `缺少 ${missing} 时构建必须失败`);
        assert.match(r.stderr, pattern, `缺少 ${missing} 时应明确报出缺失类型: ${r.stderr}`);
        assert.ok(r.stderr.includes(missing), `错误信息必须点明缺失路径 ${missing}: ${r.stderr}`);
        assert.ok(!existsSync(out), `缺少 ${missing} 时不得产出归档`);
      } finally {
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, readFileSync(join(REPO_ROOT, missing)));
      }
    }
  });
});

describe("ACP 兼容性记录（仅记录，不作准入硬门槛）", () => {
  it("记录本机 pi 1.10.0 与 ACP 入口存在性，不据此放宽或替代无头结果", async () => {
    const argsJs = readFileSync(join(PKG_ROOT, "dist/cli/args.js"), "utf8");
    const hasAcpFlag = /["']--acp["']/.test(argsJs) || /mode.*acp/i.test(argsJs);
    const modesDirExists = existsSync(join(PKG_ROOT, "dist/modes/acp"));
    console.log(`ACP_COMPAT_RECORD pi=1.10.0 acpCliFlag=${hasAcpFlag} acpModesDir=${modesDirExists} gate=non-blocking`);
    assert.ok(true, "ACP 仅记录兼容性，不作为本轮无头准入门槛");
  });
});
