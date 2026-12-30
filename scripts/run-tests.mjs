// 独立离线测试运行器：避免 shell glob 不匹配时 Node --test 以 0 测试假通过的问题。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export function findTestFiles(targets) {
  const out = [];
  for (const target of targets) {
    if (!existsSync(target)) {
      throw new Error(`测试目标不存在: ${target}`);
    }
    if (statSync(target).isFile()) {
      if (target.endsWith(".test.ts") || target.endsWith(".test.mjs")) out.push(resolve(target));
      continue;
    }
    for (const entry of readdirSync(target).sort()) {
      const full = join(target, entry);
      if (statSync(full).isDirectory()) out.push(...findTestFiles([full]));
      else if (entry.endsWith(".test.ts") || entry.endsWith(".test.mjs")) out.push(full);
    }
  }
  return [...new Set(out)];
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const args = process.argv.slice(2);
  const dirs = (args.length ? args : ["tests/red"]).map((d) => resolve(root, d));
  let files;
  try {
    files = findTestFiles(dirs);
  } catch (err) {
    console.error(`[run-tests] ${err.message}`);
    process.exit(2);
  }
  if (files.length === 0) {
    console.error(`[run-tests] 在 ${dirs.join(", ")} 下未找到任何 *.test.ts 文件，拒绝以 0 测试通过。`);
    process.exit(2);
  }
  // 先验 TS 语法：语法错误属于测试自身错误（退出码 2），不混进 node --test 当行为断言失败。
  for (const f of files) {
    if (!f.endsWith(".ts")) continue;
    try {
      stripTypeScriptTypes(readFileSync(f, "utf8"), { filename: f });
    } catch (err) {
      console.error(`[run-tests] 测试文件 TS 语法错误（非行为断言失败）: ${f}\n${err.message}`);
      process.exit(2);
    }
  }
  // 强制子进程 HOME / USERPROFILE / PI_CODING_AGENT_DIR 与临时目录隔离，并在启动前先断言。
  const isolatedRoot = mkdtempSync(join(tmpdir(), "pi-preset-runner-iso-"));
  let code = 1;
  try {
    const childHome = join(isolatedRoot, "home");
    const childTmp = join(isolatedRoot, "tmp");
    const childAgent = join(isolatedRoot, "agent");
    for (const d of [childHome, childTmp, childAgent]) mkdirSync(d, { recursive: true });
    const realHome = resolve(homedir());
    const realPiDir = join(realHome, ".pi");
    for (const d of [childHome, childTmp, childAgent]) {
      const abs = resolve(d);
      assert.ok(abs !== realHome, `隔离目录不得指向真实 HOME 本身: ${abs}`);
      assert.ok(abs !== realPiDir && !abs.startsWith(realPiDir + sep), `隔离目录不得指向真实 ~/.pi 配置目录: ${abs}`);
      assert.equal(dirname(abs), resolve(isolatedRoot), `隔离目录必须位于本次沙箱根目录下: ${abs}`);
    }
    const env = {
      ...process.env,
      HOME: childHome,
      USERPROFILE: childHome,
      PI_CODING_AGENT_DIR: childAgent,
      TMPDIR: childTmp,
      TMP: childTmp,
      TEMP: childTmp,
      PI_OFFLINE: "1",
      PI_SKIP_VERSION_CHECK: "1",
    };
    assert.equal(resolve(env.HOME), resolve(childHome));
    assert.equal(resolve(env.USERPROFILE), resolve(childHome));
    assert.equal(resolve(env.PI_CODING_AGENT_DIR), resolve(childAgent));
    delete env.PI_CONTEXT_PROFILE;
    const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--test", ...files], { cwd: root, env, stdio: "inherit" });
    code = r.status ?? 1;
  } finally {
    rmSync(isolatedRoot, { recursive: true, force: true });
  }
  process.exit(code);
}
