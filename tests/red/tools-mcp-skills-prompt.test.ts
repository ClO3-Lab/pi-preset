/**
 * 新版红测：按来源选 Extension / MCP 组、未知不误伤、原生默认仅可排除、不关服务或 Hook、
 * Skills 目录筛选、提示仅追加不重复（含重试）、同名工具。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeJson, setupSandbox, createSessionInstance, defaultToolsFixture, countOccurrences } from "../helpers/harness.ts";

describe("工具来源、MCP 组、未知工具与原生默认", () => {
  it("按 Extension 来源和可辨 MCP 组选择，原生默认保留而 exclude 可排除", async (t) => {
    const sb = setupSandbox(t, "source-select");
    writeJson(sb.configPath, {
      presets: {
        combo: { extensions: ["alpha"], mcp: ["docs"] },
        "only-native-minus": { exclude: ["bash"] },
        "mcp-hyphen": { mcp: ["parallel"] },
      },
    });
    const s = await createSessionInstance({ cwd: sb.cwd, activeTools: ["read", "bash", "edit", "write", "beta_run"] });
    await s.sessionStart("startup");

    await s.command("use combo");
    const active = s.getActive();
    for (const n of ["read", "bash", "edit", "write", "alpha_run", "mcp__docs__search"]) {
      assert.ok(active.includes(n), `combo 应包含 ${n}`);
    }
    assert.ok(!active.includes("beta_run"), "未选中的 beta 来源工具不保留");
    assert.ok(!active.includes("mcp__parallel__web_search"), "未选中的 parallel MCP 组工具不激活");

    await s.command("use mcp-hyphen");
    assert.ok(s.getActive().includes("mcp__parallel__web_search"), "MCP 服务器组 parallel 被选中");
    assert.ok(s.getActive().includes("mcp__parallel__web_fetch"));

    await s.command("use only-native-minus");
    assert.ok(!s.getActive().includes("bash"), "exclude bash 可排除原生默认");
    for (const n of ["read", "edit", "write"]) assert.ok(s.getActive().includes(n), `其余原生默认 ${n} 仍保留`);
  });

  it("未知来源工具与无服务器组的工具不误伤", async (t) => {
    const sb = setupSandbox(t, "unknown-safe");
    writeJson(sb.configPath, { presets: { "alpha-only": { extensions: ["alpha"] } } });
    const s = await createSessionInstance({
      cwd: sb.cwd,
      activeTools: ["read", "bash", "edit", "write", "mystery_tool", "list_mcp_resources"],
    });
    await s.sessionStart("startup");
    await s.command("use alpha-only");

    const active = s.getActive();
    assert.ok(active.includes("mystery_tool"), "当前激活的未知来源工具不能被关掉");
    assert.ok(active.includes("list_mcp_resources"), "无服务器组的 MCP 资源工具不被误关");
    assert.ok(!active.includes("nosource_tool"), "未激活的无来源工具不被强开");
  });

  it("绝不关闭/连接 MCP 服务，不 abort/shutdown，不取消 session_before_* 钩子", async (t) => {
    const sb = setupSandbox(t, "no-service-hook-kill");
    writeJson(sb.configPath, {
      presets: {
        "no-mcp": { mcp: ["docs"], exclude: ["mcp__parallel__web_search"] },
        "legacy-mcp-shape": { mcp: { enable: ["alpha-srv"] } },
      },
    });
    // 旧版配置陷阱：旧版读到 active=mcp-cut 且 mcp.enable 时会 unregister 未列出的 MCP 服务
    writeJson(sb.legacyConfigPath, {
      active: "mcp-cut",
      profiles: { "mcp-cut": { mcp: { enable: ["alpha-srv"] } } },
    });
    const s = await createSessionInstance({ cwd: sb.cwd });
    await s.sessionStart("startup");
    await s.command("use no-mcp");
    await s.command("use legacy-mcp-shape");
    await s.command("disable read");
    await s.command("enable bash");
    await s.command("reset");
    await s.beforeAgentStart();

    assert.deepEqual(s.mcpCalls, [], `禁止 register/unregister MCP 服务: ${JSON.stringify(s.mcpCalls)}`);
    assert.deepEqual(s.forbiddenCalls, [], `禁止 abort/shutdown: ${s.forbiddenCalls.join(",")}`);

    for (const [eventName, fns] of s.ext.handlers) {
      if (!eventName.startsWith("session_before_")) continue;
      for (const fn of fns as any[]) {
        const res = await fn(
          { type: eventName, signal: new AbortController().signal, preparation: {}, entryId: "x" },
          s.ctx,
        );
        assert.ok(!res || res.cancel !== true, `${eventName} 不得返回 cancel:true 拦截钩子`);
      }
    }
  });

  it("同名工具：目标集去重，exclude 按名生效，切换不积累重复项", async (t) => {
    const sb = setupSandbox(t, "same-name-tools");
    writeJson(sb.configPath, {
      presets: {
        "from-alpha": { extensions: ["alpha"] },
        "from-beta": { extensions: ["beta"] },
        "no-dup": { extensions: ["alpha"], exclude: ["dup_tool"] },
      },
    });
    const tools = [
      ...defaultToolsFixture().filter((x) => x.name !== "alpha_run" && x.name !== "beta_run"),
      { name: "dup_tool", parameters: { type: "object" }, exposure: "direct", sourceInfo: { path: "/extensions/alpha/index.ts", baseDir: "/extensions/alpha", source: "local" } },
      { name: "dup_tool", parameters: { type: "object" }, exposure: "direct", sourceInfo: { path: "/extensions/beta/index.ts", baseDir: "/extensions/beta", source: "local" } },
    ];
    const s = await createSessionInstance({ cwd: sb.cwd, allTools: tools });
    await s.sessionStart("startup");

    for (const name of ["from-alpha", "from-beta", "from-alpha", "no-dup"]) {
      await s.command(`use ${name}`);
      assert.equal(new Set(s.getActive()).size, s.getActive().length, `${name} 后激活集无重复名字`);
      if (s.setActiveToolsCalls.length > 0) {
        const last = s.setActiveToolsCalls.at(-1)!;
        assert.equal(new Set(last).size, last.length, "传给 setActiveTools 的参数不得含重复名");
      }
      if (name === "no-dup") assert.ok(!s.getActive().includes("dup_tool"), "exclude dup_tool 生效");
      else assert.ok(s.getActive().includes("dup_tool"), "选择对应来源包含 dup_tool 且不重复");
    }
  });
});

describe("Skills 目录筛选与提示仅追加不重复", () => {
  it("Skills 白名单筛选、空数组空目录、缺省不动原生目录", async (t) => {
    const sb = setupSandbox(t, "skills-filter");
    writeJson(sb.configPath, {
      presets: {
        "keep-one": { skills: ["beta-skill"] },
        "empty-dir": { skills: [] },
        "no-skill-rule": { appendPrompt: "P" },
      },
    });
    const s = await createSessionInstance({ cwd: sb.cwd });
    await s.sessionStart("startup");

    await s.command("use keep-one");
    let r = await s.beforeAgentStart();
    assert.deepEqual(r.options.skills.map((x: any) => x.name), ["beta-skill"]);

    await s.command("use empty-dir");
    r = await s.beforeAgentStart();
    assert.deepEqual(r.options.skills, []);

    await s.command("use no-skill-rule");
    r = await s.beforeAgentStart();
    assert.deepEqual(r.options.skills.map((x: any) => x.name), ["alpha-skill", "beta-skill", "keep-skill"]);
  });

  it("提示只追加到 appendSystemPrompt，保留原生提示结构，重试与多轮均不重复", async (t) => {
    const sb = setupSandbox(t, "prompt-append-once");
    const text = "PRESET_APPEND_LINE_XYZ";
    writeJson(sb.configPath, { presets: { noted: { extensions: ["alpha"], appendPrompt: text } } });
    const s = await createSessionInstance({ cwd: sb.cwd });
    await s.sessionStart("startup");
    await s.command("use noted");

    const r1 = await s.beforeAgentStart();
    assert.equal(countOccurrences(r1.prompt, text), 1, `每轮提示恰含一次追加段，实际: ${r1.prompt}`);
    assert.ok(r1.results.every((x) => !x || x.systemPrompt === undefined), "不返回 forceSystemPrompt 覆盖原生提示");
    assert.ok(r1.prompt.includes("alpha-skill"), "原生技能段未被抹掉");

    // 同一 options 对象上的重试（如 provider retry 复用上下文）
    const r2 = await s.beforeAgentStart({ existingOptions: r1.options });
    assert.equal(countOccurrences(r2.prompt, text), 1, `同 options 重试后仍只有一份追加，实际: ${r2.prompt}`);

    // 再触发一轮全新渲染
    const r3 = await s.beforeAgentStart();
    assert.equal(countOccurrences(r3.prompt, text), 1);

    // 已有 customPrompt 时也不篡改 customPrompt
    const rc = await s.beforeAgentStart({ customPrompt: "USER_OWN_CUSTOM_PROMPT" });
    assert.equal(rc.options.customPrompt, "USER_OWN_CUSTOM_PROMPT");
    assert.ok(rc.results.every((x) => !x || x.systemPrompt === undefined));
  });

  it("重试与多轮 before_agent_start 不冲掉会话临时 enable/disable", async (t) => {
    const sb = setupSandbox(t, "temp-adjust-retry");
    writeJson(sb.configPath, { presets: { "alpha-p": { extensions: ["alpha"] } } });
    const s = await createSessionInstance({ cwd: sb.cwd });
    await s.sessionStart("startup");
    await s.command("use alpha-p");
    await s.command("disable read");
    await s.command("enable beta_run");

    for (let i = 0; i < 3; i++) {
      await s.beforeAgentStart();
      assert.ok(!s.getActive().includes("read"), `第 ${i + 1} 次 before_agent_start 后 read 仍保持会话禁用`);
      assert.ok(s.getActive().includes("beta_run"), `第 ${i + 1} 次触发后 beta_run 仍保持会话启用`);
    }

    // 重复执行相同 use 也幂等
    await s.command("use alpha-p");
    const once = [...s.getActive()];
    await s.command("use alpha-p");
    assert.deepEqual(s.getActive(), once, "重复切换同一预设幂等");
  });
});
