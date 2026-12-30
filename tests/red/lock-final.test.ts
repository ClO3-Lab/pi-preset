/**
 * 专项锁回归测试（仅新增本测试文件，不改既有断言）：
 * 覆盖 Windows 上 openSync(lockPath, "wx") 的瞬时 EPERM/EBUSY 有界退避、永久错误可见不误删活锁，
 * 以及实测至少 10 组 × 6 进程并发写与异名保存（保留全部失败计数）。
 * 通过 Node 官方 `--import` + `syncBuiltinESMExports()` 在子进程 syscall 边界模拟 NTFS 删除待定窗口的
 * EPERM/EBUSY 错误，配合真实多进程锁竞争。所有文件均在 setupSandbox 临时目录内，离线运行。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { REPO_ROOT, setupSandbox, writeJson } from "../helpers/harness.ts";

const STORE_URL = pathToFileURL(join(REPO_ROOT, "core/preset-store.ts")).href;
const HARNESS_URL = pathToFileURL(join(REPO_ROOT, "tests/helpers/harness.ts")).href;

/** 子进程 syscall 边界故障注入预加载脚本（写入各自沙箱目录，测试结束自动清理）。 */
function writeFaultPreload(sb: any, name: string): string {
  const file = join(sb.root, name);
  writeFileSync(file, `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const cfg = JSON.parse(process.env.LOCK_FAULT_JSON || "{}");
const stats = { wxAttempts: 0, injectedEperm: 0, injectedEbusy: 0, injectedEnospc: 0, realOpenCalls: 0 };
globalThis.__lockFaultStats = stats;

const origOpen = fs.openSync;
const origRm = fs.rmSync;
const origUnlink = fs.unlinkSync;
const pending = new Map();

function makeErr(code, p, msg) {
  const e = new Error(code + ": " + msg + " '" + p + "'");
  e.code = code;
  e.syscall = "open";
  e.path = p;
  if (code === "ENOSPC") e.errno = -4050;
  return e;
}

function onLockRm(p) {
  if (cfg.mode === "delete-pending" && typeof p === "string" && p.endsWith(".lock")) {
    pending.set(p, cfg.failuresPerRelease ?? 1);
  }
}

fs.rmSync = function (p, opts) {
  const r = origRm.call(this, p, opts);
  onLockRm(p);
  return r;
};
fs.unlinkSync = function (p) {
  const r = origUnlink.call(this, p);
  onLockRm(p);
  return r;
};

fs.openSync = function (p, flags, ...rest) {
  if (typeof p === "string" && p.endsWith(".lock") && flags === "wx") {
    stats.wxAttempts++;
    if (cfg.mode === "always-eperm") {
      stats.injectedEperm++;
      throw makeErr("EPERM", p, "permanent injected EPERM open failure");
    }
    if (cfg.mode === "always-ebusy") {
      stats.injectedEbusy++;
      throw makeErr("EBUSY", p, "permanent injected EBUSY open failure");
    }
    if (cfg.mode === "enospc") {
      stats.injectedEnospc++;
      throw makeErr("ENOSPC", p, "injected ENOSPC open failure");
    }
    if (cfg.mode === "transient-burst") {
      const done = stats.injectedEperm + stats.injectedEbusy;
      if (done < (cfg.failCount ?? 3)) {
        if (done % 2 === 0) { stats.injectedEperm++; throw makeErr("EPERM", p, "injected transient EPERM burst"); }
        stats.injectedEbusy++;
        throw makeErr("EBUSY", p, "injected transient EBUSY burst");
      }
    }
    if (cfg.mode === "delete-pending") {
      // 奇数次 lock open 模拟被其他进程释放锁的 NTFS 删除待定窗口击中（EPERM/EBUSY 交替），重试到偶数次放行。
      if (stats.wxAttempts % 2 === 1) {
        const total = stats.injectedEperm + stats.injectedEbusy;
        if (total % 2 === 0) { stats.injectedEperm++; throw makeErr("EPERM", p, "simulated Windows transient EPERM open"); }
        stats.injectedEbusy++;
        throw makeErr("EBUSY", p, "simulated Windows transient EBUSY open");
      }
    }
  }
  stats.realOpenCalls++;
  return origOpen.call(this, p, flags, ...rest);
};

syncBuiltinESMExports();
`, "utf8");
  return pathToFileURL(file).href;
}

function spawnStoreChild(sb: any, preloadUrl: string | null, faultCfg: any, script: string, args: string[] = []) {
  return spawn(process.execPath, [
    "--disable-warning=ExperimentalWarning",
    ...(preloadUrl ? ["--import", preloadUrl] : []),
    "--input-type=module", "-e", script, ...args,
  ], {
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: sb.agentDir,
      HOME: join(sb.root, "home"),
      USERPROFILE: join(sb.root, "home"),
      TMPDIR: sb.root,
      TMP: sb.root,
      TEMP: sb.root,
      LOCK_FAULT_JSON: JSON.stringify(faultCfg ?? { mode: "none" }),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function collectExit(p: ChildProcess, timeoutMs = 60_000): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((res, rej) => {
    let stdout = "", stderr = "";
    p.stdout?.on("data", (d) => { stdout += String(d); });
    p.stderr?.on("data", (d) => { stderr += String(d); });
    const t = setTimeout(() => rej(new Error(`子进程超时: ${stderr}\n${stdout}`)), timeoutMs);
    p.once("error", (e) => { clearTimeout(t); rej(e); });
    p.once("exit", (code) => { clearTimeout(t); res({ code, stdout, stderr }); });
  });
}

function trackAll(t: any, procs: ChildProcess[]) {
  t.after(async () => {
    await Promise.all(procs.map((p) => new Promise<void>((resolveP) => {
      if (p.exitCode !== null || p.signalCode !== null) {
        p.stdin?.destroy(); p.stdout?.destroy(); p.stderr?.destroy(); resolveP(); return;
      }
      const timer = setTimeout(() => { try { p.kill("SIGKILL"); } catch {} }, 1500);
      p.once("exit", () => { clearTimeout(timer); p.stdin?.destroy(); p.stdout?.destroy(); p.stderr?.destroy(); resolveP(); });
      try { p.stdin?.end(); } catch {}
      try { p.kill("SIGKILL"); } catch {}
    })));
  });
}

function junkFiles(dir: string): string[] {
  return readdirSync(dir).filter((f) => f.endsWith(".lock") || f.endsWith(".tmp"));
}

describe("锁 acquire openSync(wx) EPERM/EBUSY 退避与错误可见性", () => {
  it("瞬时 openSync(lockPath, wx) EPERM/EBUSY 经有界退避重试后保存成功（store 直调与 /preset save 双路径）", async (t) => {
    const sb = setupSandbox(t, "lock-transient");
    const preload = writeFaultPreload(sb, "preload-transient.mjs");

    // 路径 A：直接 savePresetConfig 遇 3 次连续瞬时错误（EPERM -> EBUSY -> EPERM）后成功
    const directScript = `
      const { savePresetConfig } = await import(${JSON.stringify(STORE_URL)});
      const [target] = process.argv.slice(1);
      try {
        savePresetConfig(target, { presets: { ok: { exclude: ["read"] } } });
        process.stdout.write(JSON.stringify({ ok: true, stats: globalThis.__lockFaultStats }) + "\\n");
      } catch (e) {
        process.stdout.write(JSON.stringify({ ok: false, code: e.code, message: e.message, stats: globalThis.__lockFaultStats }) + "\\n");
      }
    `;
    const target1 = join(sb.agentDir, "direct.json");
    const r1 = await collectExit(spawnStoreChild(sb, preload, { mode: "transient-burst", failCount: 3 }, directScript, [target1]));
    assert.equal(r1.code, 0);
    const j1 = JSON.parse(r1.stdout.trim());
    assert.equal(j1.ok, true, `瞬时 EPERM/EBUSY 应退避重试后成功，不应第 1 次 EPERM 就失败: ${JSON.stringify(j1)}`);
    assert.equal(j1.stats.injectedEperm + j1.stats.injectedEbusy, 3, "实际发生了 3 次注入瞬时错误");
    assert.ok(j1.stats.wxAttempts >= 4, `应有重试调用 wxAttempts>=4，实际=${j1.stats.wxAttempts}`);
    assert.ok(JSON.parse(readFileSync(target1, "utf8")).presets.ok);
    assert.deepEqual(junkFiles(sb.agentDir), [], "成功后无锁或临时文件残留");

    // 路径 B：真实 /preset save 在 delete-pending 模式下连续每次释放锁后触发瞬时 EPERM/EBUSY 仍成功
    const sb2 = setupSandbox(t, "lock-transient-cmd");
    const preload2 = writeFaultPreload(sb2, "preload-cmd.mjs");
    writeJson(sb2.configPath, { presets: { keep: { exclude: ["write"] } } });
    const cmdScript = `
      const { createSessionInstance } = await import(${JSON.stringify(HARNESS_URL)});
      const s = await createSessionInstance({ cwd: process.argv[1] });
      await s.sessionStart("new");
      const notices = [];
      for (let i = 0; i < 6; i++) {
        const ns = await s.command("save p" + i);
        notices.push(...ns.map(n => n.type));
      }
      process.stdout.write(JSON.stringify({ notices, stats: globalThis.__lockFaultStats }) + "\\n");
    `;
    const r2 = await collectExit(spawnStoreChild(sb2, preload2, { mode: "delete-pending", failuresPerRelease: 2 }, cmdScript, [sb2.cwd]));
    assert.equal(r2.code, 0, r2.stderr);
    const j2 = JSON.parse(r2.stdout.trim());
    assert.ok(j2.notices.every((n: string) => n === "info"), `delete-pending 瞬时错误下 6 次 save 应全 info，实际=${JSON.stringify(j2.notices)}`);
    assert.ok(j2.stats.injectedEperm + j2.stats.injectedEbusy >= 6, `确认注入了足量 EPERM/EBUSY（实际 ${j2.stats.injectedEperm}+${j2.stats.injectedEbusy}）`);
    const saved2 = JSON.parse(readFileSync(sb2.configPath, "utf8"));
    for (let i = 0; i < 6; i++) assert.ok(saved2.presets["p" + i], `预设 p${i} 应保存成功`);
    assert.ok(saved2.presets.keep);
    assert.deepEqual(junkFiles(sb2.agentDir), []);
  });

  it("永久 EPERM/EBUSY 与 ENOSPC 有界失败且原错误码可见、绝不误删活锁或改旧文件", async (t) => {
    const procs: ChildProcess[] = [];
    const sb = setupSandbox(t, "lock-perm");
    trackAll(t, procs);
    const preload = writeFaultPreload(sb, "preload-perm.mjs");
    const cfgPath = join(sb.agentDir, "keep.json");
    writeFileSync(cfgPath, '{"presets":{"orig":{"exclude":["read"]}}}', "utf8");
    const origCfgBytes = readFileSync(cfgPath, "utf8");

    // 预置一个“活锁”文件（pid 为当前测试进程存活 pid，内容为外部持有者 token）
    const lockPath = `${cfgPath}.lock`;
    const liveLockContent = JSON.stringify({ pid: process.pid, token: "live-owner-token-never-delete", createdAt: Date.now() });
    writeFileSync(lockPath, liveLockContent, "utf8");

    const directThrowScript = `
      const { savePresetConfig } = await import(${JSON.stringify(STORE_URL)});
      const [target] = process.argv.slice(1);
      const t0 = Date.now();
      try {
        savePresetConfig(target, { presets: { bad: {} } });
        process.stdout.write(JSON.stringify({ threw: false, stats: globalThis.__lockFaultStats }) + "\\n");
      } catch (e) {
        process.stdout.write(JSON.stringify({ threw: true, code: e.code, elapsedMs: Date.now() - t0, stats: globalThis.__lockFaultStats }) + "\\n");
      }
    `;

    // 1) 永久 EPERM：有界失败、错误码 EPERM 可见；注意因预置活锁，故障模拟下 open 直接抛 EPERM，不得删除该锁文件
    const rEperm = await collectExit(spawnStoreChild(sb, preload, { mode: "always-eperm" }, directThrowScript, [cfgPath]));
    assert.equal(rEperm.code, 0, rEperm.stderr);
    const jE = JSON.parse(rEperm.stdout.trim());
    assert.equal(jE.threw, true, "永久 EPERM 必须抛出失败，不得假成功");
    assert.equal(jE.code, "EPERM", `永久错误应保留原始 code=EPERM 可见，实际=${jE.code}`);
    assert.ok(jE.elapsedMs < 10_000, `失败必须受时间上限约束，实际耗时=${jE.elapsedMs}ms`);
    assert.ok(existsSync(lockPath) && readFileSync(lockPath, "utf8") === liveLockContent, "活锁文件不得被误删或篡改");
    assert.equal(readFileSync(cfgPath, "utf8"), origCfgBytes, "配置旧数据字节不变");

    // 2) 永久 EBUSY（无预置锁）同样保留 EBUSY 错误码且有界失败
    const cfgPath2 = join(sb.agentDir, "keep2.json");
    writeFileSync(cfgPath2, '{"presets":{"orig":{"exclude":["read"]}}}', "utf8");
    const rEbusy = await collectExit(spawnStoreChild(sb, preload, { mode: "always-ebusy" }, directThrowScript, [cfgPath2]));
    const jB = JSON.parse(rEbusy.stdout.trim());
    assert.equal(jB.threw, true);
    assert.equal(jB.code, "EBUSY", `永久 EBUSY 原错误码可见，实际=${jB.code}`);
    assert.ok(jB.elapsedMs < 10_000);
    assert.ok(!existsSync(`${cfgPath2}.lock`), "未获取锁不得留下自己新建的锁文件");
    assert.ok(!junkFiles(sb.agentDir).some((f) => f.endsWith(".tmp")), "不得遗留 .tmp 临时文件");
    assert.equal(readFileSync(cfgPath2, "utf8"), origCfgBytes);

    // 3) 非瞬时永久错误 ENOSPC：立即抛出可见，不应按退避重试空转
    const rNoSpace = await collectExit(spawnStoreChild(sb, preload, { mode: "enospc" }, directThrowScript, [cfgPath2]));
    const jN = JSON.parse(rNoSpace.stdout.trim());
    assert.equal(jN.threw, true);
    assert.equal(jN.code, "ENOSPC");
    assert.equal(jN.stats.wxAttempts, 1, `ENOSPC 永久错误应立即失败（wxAttempts 应恰为 1），实际=${jN.stats.wxAttempts}`);
    assert.ok(jN.elapsedMs < 2000, `ENOSPC 不应等待锁超时，实际=${jN.elapsedMs}ms`);
    assert.equal(readFileSync(cfgPath2, "utf8"), origCfgBytes);
    assert.ok(existsSync(lockPath) && readFileSync(lockPath, "utf8") === liveLockContent, "全程原活锁未被误删");
  });
});

describe("实测 10 组 × 6 进程并发写与异名保存（保留全部失败计数）", () => {
  it("10 组每组 6 进程同时并发原子写与同配置异名保存：无丢失、无残留、累计失败计数全 0", async (t) => {
    const sb = setupSandbox(t, "lock-10x6");
    const procs: ChildProcess[] = [];
    trackAll(t, procs);
    const preload = writeFaultPreload(sb, "preload-stress.mjs");

    // 子进程：就绪后等 GO 做并发 savePresetConfig 突发写，再等 GO2 同时做真实 /preset save 异名保存
    const childScript = `
      import { pathToFileURL } from "node:url";
      const { savePresetConfig } = await import(${JSON.stringify(STORE_URL)});
      const { createSessionInstance } = await import(${JSON.stringify(HARNESS_URL)});
      const [workCwd, atomicPath, workerIdx, groupIdx] = process.argv.slice(1);
      const s = await createSessionInstance({ cwd: workCwd });
      await s.sessionStart("new");

      process.stdout.write("READY " + process.pid + "\\n");
      const waitLine = () => new Promise((r) => process.stdin.once("data", r));
      await waitLine();

      const directErrors = [];
      let directOkCount = 0;
      for (let i = 0; i < 4; i++) {
        try {
          savePresetConfig(atomicPath, { presets: { ["w" + workerIdx + "_" + i]: { description: "d" + i } } });
          directOkCount++;
        } catch (e) {
          directErrors.push((e.code || "ERR") + ":" + (e.message || "").slice(0, 80));
        }
      }
      process.stdout.write("DIRECT_DONE\\n");
      await waitLine();

      let infoCount = 0, errorCount = 0, warningCount = 0, threw = 0;
      let lastMsg = "";
      try {
        const ns = await s.command("save p" + groupIdx + "_" + workerIdx);
        for (const n of ns) {
          if (n.type === "info") infoCount++;
          else if (n.type === "error") { errorCount++; lastMsg = n.message; }
          else if (n.type === "warning") { warningCount++; lastMsg = n.message; }
        }
      } catch (e) {
        threw++;
        lastMsg = String(e && e.message || e);
      }
      const out = { k: Number(workerIdx), pid: process.pid, directOkCount, directErrors, infoCount, errorCount, warningCount, threw, lastMsg, stats: globalThis.__lockFaultStats };
      process.stdout.write("\\nRESULT_JSON:" + JSON.stringify(out) + "\\n", () => process.exit(0));
    `;

    const totals = {
      groupsRun: 0,
      processesSpawned: 0,
      nonZeroProcessExits: 0,
      totalDirectSaveErrors: 0,
      totalDirectSaveSuccess: 0,
      totalCmdErrorNotifies: 0,
      totalCmdWarningNotifies: 0,
      totalCmdThrew: 0,
      totalCmdInfoNotifies: 0,
      totalMissingPresets: 0,
      totalLeftoverFiles: 0,
      injectedEpermTotal: 0,
      injectedEbusyTotal: 0,
    };
    const groupReports: any[] = [];

    for (let g = 1; g <= 10; g++) {
      const gRoot = join(sb.root, `g${g}`);
      const agentDir = join(gRoot, "agent");
      const workCwd = join(gRoot, "cwd");
      mkdirSync(agentDir, { recursive: true });
      mkdirSync(workCwd, { recursive: true });
      writeJson(join(agentDir, "pi-preset.json"), { presets: { existing: { exclude: ["read"] } } });
      const atomicPath = join(agentDir, "atomic.json");
      writeJson(atomicPath, { presets: {} });

      const groupProcs: ChildProcess[] = [];
      const children: Array<{ p: ChildProcess; buffer: string; resJson?: any; exitCode: number | null }> = [];
      for (let k = 0; k < 6; k++) {
        const p = spawn(process.execPath, [
          "--disable-warning=ExperimentalWarning", "--import", preload, "--input-type=module", "-e", childScript,
          workCwd, atomicPath, String(k), String(g),
        ], {
          env: {
            ...process.env,
            PI_CODING_AGENT_DIR: agentDir,
            HOME: join(gRoot, "home"),
            USERPROFILE: join(gRoot, "home"),
            TMPDIR: gRoot, TMP: gRoot, TEMP: gRoot,
            LOCK_FAULT_JSON: JSON.stringify({ mode: "delete-pending", failuresPerRelease: 1 }),
          },
          stdio: ["pipe", "pipe", "pipe"],
        });
        procs.push(p);
        groupProcs.push(p);
        totals.processesSpawned++;
        const rec: { p: ChildProcess; buffer: string; resJson?: any; exitCode: number | null } = { p, buffer: "", exitCode: null };
        p.stdout!.on("data", (d) => { rec.buffer += String(d); });
        p.stderr!.on("data", (d) => { rec.buffer += "\n[stderr] " + String(d); });
        p.once("exit", (code) => { rec.exitCode = code; });
        children.push(rec);
      }

      const waitFor = async (pred: (c: any) => boolean, desc: string, timeoutMs = 30_000) => {
        const t0 = Date.now();
        while (Date.now() - t0 < timeoutMs) {
          if (children.every(pred)) return;
          await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error(`组 ${g} 等待 ${desc} 超时: ${children.map((c) => c.buffer.slice(-300)).join("\n---\n")}`);
      };

      await waitFor((c) => c.buffer.includes("READY "), "全部 READY");
      for (const c of children) c.p.stdin!.write("GO\n");
      await waitFor((c) => c.buffer.includes("DIRECT_DONE"), "全部 DIRECT_DONE");
      for (const c of children) c.p.stdin!.write("GO2\n");

      const exitCodes = await Promise.all(groupProcs.map((p) => new Promise<number | null>((r) => {
        if (p.exitCode !== null) r(p.exitCode);
        else p.once("exit", (c) => r(c));
      })));
      for (const c of children) {
        const m = /RESULT_JSON:(\{.*\})/.exec(c.buffer);
        if (m) c.resJson = JSON.parse(m[1]);
      }

      const nonZero = exitCodes.filter((x) => x !== 0).length;
      const directErrors: string[] = [];
      let directOk = 0, infoN = 0, errN = 0, warnN = 0, threwN = 0, injPerm = 0, injBusy = 0;
      for (let i = 0; i < children.length; i++) {
        const j = children[i].resJson;
        if (exitCodes[i] !== 0 || !j) {
          directErrors.push(`process-exit=${exitCodes[i]}: ${children[i].buffer.slice(-200)}`);
          continue;
        }
        directErrors.push(...j.directErrors);
        directOk += j.directOkCount;
        infoN += j.infoCount;
        errN += j.errorCount;
        warnN += j.warningCount;
        threwN += j.threw;
        injPerm += j.stats.injectedEperm;
        injBusy += j.stats.injectedEbusy;
      }

      // 无丢失检查
      const parsedCfg = JSON.parse(readFileSync(join(agentDir, "pi-preset.json"), "utf8"));
      JSON.parse(readFileSync(atomicPath, "utf8"));
      const missingNames = [`existing`];
      for (let k = 0; k < 6; k++) missingNames.push(`p${g}_${k}`);
      const missing = missingNames.filter((name) => !(name in parsedCfg.presets));
      const leftovers = junkFiles(agentDir);

      // 保留累计全部失败计数（不因单组失败而重置或丢弃）
      totals.groupsRun++;
      totals.nonZeroProcessExits += nonZero;
      totals.totalDirectSaveErrors += directErrors.length;
      totals.totalDirectSaveSuccess += directOk;
      totals.totalCmdErrorNotifies += errN;
      totals.totalCmdWarningNotifies += warnN;
      totals.totalCmdThrew += threwN;
      totals.totalCmdInfoNotifies += infoN;
      totals.totalMissingPresets += missing.length;
      totals.totalLeftoverFiles += leftovers.length;
      totals.injectedEpermTotal += injPerm;
      totals.injectedEbusyTotal += injBusy;

      groupReports.push({
        group: g,
        exitCodes,
        nonZeroExits: nonZero,
        directSaveSuccessCount: directOk,
        directSaveErrorCount: directErrors.length,
        directErrorSamples: directErrors.slice(0, 3),
        cmdInfoCount: infoN,
        cmdErrorCount: errN,
        cmdWarningCount: warnN,
        cmdThrewCount: threwN,
        expectedNamesCount: 7,
        survivingTargetNamesCount: 6 - missing.filter((m) => m !== "existing").length,
        missingNames: missing,
        leftoverFiles: leftovers,
        errorLastMsgs: children.map((c) => c.resJson?.lastMsg).filter(Boolean).slice(0, 3),
      });
    }

    console.log("LOCK_10X6_TOTALS " + JSON.stringify(totals));
    console.log("LOCK_10X6_GROUPS " + JSON.stringify(groupReports));

    assert.equal(totals.groupsRun, 10, "跑满至少 10 组");
    assert.ok(totals.processesSpawned >= 60, "至少 60 个并发子进程");
    assert.ok(totals.injectedEpermTotal + totals.injectedEbusyTotal > 100, `确认真实触发了大量 EPERM/EBUSY 路径（实际 ${totals.injectedEpermTotal}+${totals.injectedEbusyTotal}）`);
    assert.equal(totals.nonZeroProcessExits, 0, `非零子进程退出计数=${totals.nonZeroProcessExits}`);
    assert.equal(totals.totalDirectSaveErrors, 0, `并发原子写错误累计=${totals.totalDirectSaveErrors}`);
    assert.equal(totals.totalCmdErrorNotifies, 0, `/preset save error 通知累计=${totals.totalCmdErrorNotifies}`);
    assert.equal(totals.totalCmdThrew, 0, `/preset save 抛异常累计=${totals.totalCmdThrew}`);
    assert.equal(totals.totalCmdInfoNotifies, 60, `异名保存 info 成功通知应为 60，实际=${totals.totalCmdInfoNotifies}`);
    assert.equal(totals.totalMissingPresets, 0, `丢失预设累计=${totals.totalMissingPresets}`);
    assert.equal(totals.totalLeftoverFiles, 0, `残留 .lock/.tmp 累计=${totals.totalLeftoverFiles}`);
  });
});
