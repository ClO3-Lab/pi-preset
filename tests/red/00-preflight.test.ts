/**
 * 前置与健康检查：这些测试在基线与新契约实现后都必须为绿。
 * 它们通过可证明红测运行期间环境（Node TS、pi 1.10.0、加载器、扩展入口）本身没有坏。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { preflightEnvironment, setupSandbox, createSessionInstance, REPO_ROOT } from "../helpers/harness.ts";

describe("红测前置健康检查（必须为绿）", () => {
  it("运行环境满足 pi 1.10.0 与 Node 原生 TS", async () => {
    const info = await preflightEnvironment();
    assert.equal(info.version, "1.10.0");
  });

  it("package.json 零新增运行依赖", () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
    assert.deepEqual(pkg.dependencies ?? {}, {}, "扩展 dependencies 必须为空");
  });

  it("当前 index.ts 可被 pi 1.10.0 正常加载并注册 /preset", async (t) => {
    const sb = setupSandbox(t, "red-preflight");
    const s = await createSessionInstance({ cwd: sb.cwd });
    assert.ok(s.ext.commands.has("preset"));
    assert.ok(s.ext.handlers.has("session_start"));
    assert.ok(s.ext.handlers.has("before_agent_start"));
  });
});
