/**
 * 新版红测：Session 分支恢复、startup 仅新会话、default 不干预、无全局 active / 项目级、
 * 同目录隔离与切回。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeJson, setupSandbox, createSessionInstance } from "../helpers/harness.ts";

const NEW_PRESETS = {
  "alpha-p": { extensions: ["alpha"] },
  "beta-p": { extensions: ["beta"], exclude: ["edit"] },
};

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => new Set(b).has(x));

describe("default 不干预与无全局 active / 项目级", () => {
  it("default 在 session_start 与 before_agent_start 完全不干预原生工具、技能和提示", async (t) => {
    const sb = setupSandbox(t, "default-nonintervention");
    const initial = ["read", "grep"];
    const s = await createSessionInstance({ cwd: sb.cwd, activeTools: initial });
    await s.sessionStart("startup");
    assert.deepEqual(s.getActive(), initial, "default 不得修改当前激活工具");
    assert.equal(s.setActiveToolsCalls.length, 0, "default 不得调用 setActiveTools");

    const r = await s.beforeAgentStart();
    assert.deepEqual(r.options.skills.map((k: any) => k.name), ["alpha-skill", "beta-skill", "keep-skill"]);
    assert.equal(r.options.appendSystemPrompt, "");
    assert.ok(r.results.every((x) => !x || x.systemPrompt === undefined), "不得返回 systemPrompt 覆盖");
  });

  it("即使 default 写在配置里也按不干预处理；全局 active 与旧 context-budget 不生效", async (t) => {
    const sb = setupSandbox(t, "no-global-active");
    writeJson(sb.configPath, {
      active: "alpha-p",
      presets: { ...NEW_PRESETS, default: { extensions: ["alpha"], exclude: ["bash"], appendPrompt: "BAD" } },
    });
    writeJson(sb.legacyConfigPath, { active: "alpha-p", profiles: { "alpha-p": { onlyTools: ["alpha_run"] } } });
    const initial = ["read", "bash"];
    const s = await createSessionInstance({ cwd: sb.cwd, activeTools: initial });
    await s.sessionStart("startup");
    assert.deepEqual(s.getActive(), initial, "全局 active（新旧配置）与 presets.default 都不得干预会话");
    assert.equal(s.setActiveToolsCalls.length, 0);
  });

  it("项目级 .pi/pi-preset.json 被完全忽略，save 也不写项目目录", async (t) => {
    const sb = setupSandbox(t, "no-project-level");
    writeJson(sb.configPath, { presets: { ...NEW_PRESETS } });
    mkdirSync(join(sb.cwd, ".pi"), { recursive: true });
    const trapPath = join(sb.cwd, ".pi", "pi-preset.json");
    writeJson(trapPath, { startup: "alpha-p", presets: { "project-secret-preset": { extensions: ["alpha"] } } });
    const trapText = readFileSync(trapPath, "utf8");

    const s = await createSessionInstance({ cwd: sb.cwd });
    await s.sessionStart("startup");
    assert.ok(!s.getActive().includes("alpha_run"), "项目级 startup 不得生效");

    const list = await s.command("list");
    assert.ok(!list.some((n) => n.message.includes("project-secret-preset")), "list 不得列出项目级预设");

    await s.command("use alpha-p");
    await s.command("save saved-from-session");
    assert.equal(readFileSync(trapPath, "utf8"), trapText, "项目级文件字节不变");
    assert.deepEqual(readdirSync(join(sb.cwd, ".pi")), ["pi-preset.json"], "项目目录不得新增文件");
  });
});

describe("startup 仅新会话与 Session 分支恢复", () => {
  it("startup 预设只在新会话（fresh startup 或 reason=new）应用，--continue 恢复的 startup 不应用", async (t) => {
    const sb = setupSandbox(t, "startup-only-new");
    writeJson(sb.configPath, { startup: "alpha-p", presets: NEW_PRESETS });

    // 1) 全新会话 startup -> 应用 startup 预设
    const fresh = await createSessionInstance({ cwd: sb.cwd });
    await fresh.sessionStart("startup");
    assert.ok(fresh.getActive().includes("alpha_run"), "全新 startup 会话应应用 startup 预设");
    for (const n of ["read", "bash", "edit", "write"]) assert.ok(fresh.getActive().includes(n), `原生默认 ${n} 保留`);

    // 2) 会话内 /new（reason=new）-> 也是新会话
    const viaNew = await createSessionInstance({ cwd: sb.cwd });
    await viaNew.sessionStart("new");
    assert.ok(viaNew.getActive().includes("alpha_run"), "reason=new 的新会话应应用 startup 预设");

    // 3) CLI --continue / --resume：pi 1.10.0 进程启动时同样发 reason="startup"，但分支已有历史
    const sm3 = await createSessionInstance({ cwd: sb.cwd });
    sm3.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "earlier" }], timestamp: 1 });
    const beforeResumeStartup = [...sm3.getActive()];
    await sm3.sessionStart("startup");
    assert.ok(!sm3.getActive().includes("alpha_run"), "非新会话的 reason=startup（--continue）不得应用 startup 预设");
    assert.deepEqual(sm3.getActive(), beforeResumeStartup, "保持原激活集，不被 startup 重写");

    // 4) reason=resume 且无分支记录 -> 不应用 startup
    const resumed = await createSessionInstance({ cwd: sb.cwd });
    await resumed.sessionStart("resume");
    assert.ok(!resumed.getActive().includes("alpha_run"), "resume 不得应用 startup 预设");
  });

  it("会话选择、临时 enable/disable 随 Session 分支持久化并在 resume/reload 恢复", async (t) => {
    const sb = setupSandbox(t, "branch-restore");
    writeJson(sb.configPath, { presets: NEW_PRESETS });
    const s1 = await createSessionInstance({ cwd: sb.cwd });
    await s1.sessionStart("startup");
    await s1.command("use alpha-p");
    assert.ok(s1.getActive().includes("alpha_run"), "use alpha-p 后激活 alpha 来源");

    await s1.command("disable read");
    await s1.command("enable beta_run");
    assert.ok(!s1.getActive().includes("read"), "disable read 会话内生效");
    assert.ok(s1.getActive().includes("beta_run"), "enable beta_run 会话内生效");

    // 模拟另一实例加载同一 Session 分支（resume）
    const s2 = await createSessionInstance({ cwd: sb.cwd, sessionManager: s1.sessionManager });
    await s2.sessionStart("resume");
    assert.ok(s2.getActive().includes("alpha_run"), "resume 应从分支恢复 preset");
    assert.ok(!s2.getActive().includes("read"), "resume 应从分支恢复会话 disable");
    assert.ok(s2.getActive().includes("beta_run"), "resume 应从分支恢复会话 enable");

    // reload 后仍保持当前会话预设而非丢回 default
    await s2.sessionStart("reload");
    assert.ok(s2.getActive().includes("alpha_run"), "reload 后仍保留会话分支上的预设");
  });

  it("session_tree 分支导航按目标分支恢复预设，切回原分支可切回", async (t) => {
    const sb = setupSandbox(t, "session-tree");
    writeJson(sb.configPath, { presets: NEW_PRESETS });
    const s = await createSessionInstance({ cwd: sb.cwd });
    const sm = s.sessionManager;
    const rootId = sm.appendMessage({ role: "user", content: [{ type: "text", text: "root" }], timestamp: 1 });
    await s.sessionStart("startup");

    await s.command("use alpha-p");
    assert.ok(s.getActive().includes("alpha_run"));
    const alphaLeaf = sm.getLeafId();

    // 切到没有 preset 记录的分支祖先
    sm.branch(rootId);
    await s.emit("session_tree", { newLeafId: sm.getLeafId(), oldLeafId: alphaLeaf });
    assert.ok(!s.getActive().includes("alpha_run"), "无预设记录的分支不携带另一分支的预设工具");

    // 切回有 alpha-p 的分支
    sm.branch(alphaLeaf!);
    await s.emit("session_tree", { newLeafId: sm.getLeafId(), oldLeafId: rootId });
    assert.ok(s.getActive().includes("alpha_run"), "切回原分支恢复该分支的 alpha-p 预设");
  });

  it("同目录下两个并存会话实例互不串扰，配置也不因临时切换改写", async (t) => {
    const sb = setupSandbox(t, "same-cwd-isolation");
    writeJson(sb.configPath, { presets: NEW_PRESETS });
    const diskBefore = readFileSync(sb.configPath, "utf8");

    const a = await createSessionInstance({ cwd: sb.cwd });
    const b = await createSessionInstance({ cwd: sb.cwd });
    await a.sessionStart("startup");
    await b.sessionStart("startup");

    await a.command("use alpha-p");
    await a.command("disable read");
    assert.ok(a.getActive().includes("alpha_run") && !a.getActive().includes("read"));

    assert.deepEqual(b.getActive(), ["read", "bash", "edit", "write"], "同目录会话 B 的工具集不受 A 影响");
    const bStatus = await b.command("status");
    assert.ok(!bStatus.some((n) => n.message.includes("alpha-p")), "B 的 status 不显示 A 选择的预设");

    await b.command("use beta-p");
    assert.ok(b.getActive().includes("beta_run"));
    assert.ok(a.getActive().includes("alpha_run") && !a.getActive().includes("read"), "B 切换不影响 A");

    assert.equal(readFileSync(sb.configPath, "utf8"), diskBefore, "临时会话调整绝不写配置文件");
  });

  it("切回：default -> A -> B -> A 结果稳定，reset / use default 恢复会话原生基准", async (t) => {
    const sb = setupSandbox(t, "switch-back");
    writeJson(sb.configPath, { presets: NEW_PRESETS });
    const baseline = ["read", "bash", "edit", "write", "beta_run"];
    const s = await createSessionInstance({ cwd: sb.cwd, activeTools: baseline });
    await s.sessionStart("startup");

    await s.command("use alpha-p");
    assert.ok(s.getActive().includes("alpha_run"));
    const afterA = s.getActive();

    await s.command("use beta-p");
    assert.ok(!s.getActive().includes("edit"), "beta-p 的 exclude 生效");
    assert.ok(!s.getActive().includes("alpha_run"), "从 A 切到 B 后不残留 A 专属的非基准工具");

    await s.command("use alpha-p");
    assert.ok(sameSet(s.getActive(), afterA), "切回 A 得到与第一次 A 完全相同的工具集");

    await s.command("reset");
    assert.ok(sameSet(s.getActive(), baseline), "reset 恢复到应用预设前的会话基准工具集");
    const st = await s.command("status");
    assert.ok(st.some((n) => n.message.includes("default")), "reset 后当前预设为 default");
  });
});
