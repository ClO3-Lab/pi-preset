/**
 * 新版红测：无头 /preset 子命令与旧具名别名、临时调整仅会话、显式 save 安全写盘、
 * 坏配置容错、反馈等级、TUI 共用。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { writeJson, setupSandbox, createSessionInstance, lastNoticeText } from "../helpers/harness.ts";

const CONFIG = {
  presets: {
    "alpha-p": { description: "Alpha preset for tests", extensions: ["alpha"] },
    "beta-p": { extensions: ["beta"], exclude: ["edit"] },
  },
};

function spyCustom(s: any): () => number {
  let count = 0;
  const orig = s.ctx.ui.custom;
  s.ctx.ui.custom = (...args: unknown[]) => {
    count++;
    return orig(...args);
  };
  return () => count;
}

describe("无头 /preset 子命令、反馈与旧具名别名", () => {
  it("无配置可直接使用内置模式，同名配置优先，保存副本不写入其他内置项", async (t) => {
    const sb = setupSandbox(t, "builtins");
    const s = await createSessionInstance({ cwd: sb.cwd, mode: "rpc", hasUI: false });
    await s.sessionStart("startup");
    assert.match(lastNoticeText(await s.command("list")), /default（当前）, zero, minimal$/);
    await s.command("use minimal");
    assert.deepEqual(s.getActive(), ["read", "bash", "edit", "write"]);
    assert.deepEqual((await s.beforeAgentStart()).options.skills, []);
    await s.command("use zero");
    assert.deepEqual(s.getActive(), []);
    assert.equal(existsSync(sb.configPath), false);
    writeJson(sb.configPath, { presets: { minimal: { onlyTools: ["read"] } } });
    await s.command("use minimal");
    assert.deepEqual(s.getActive(), ["read"]);
    await s.command("save copy");
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(sb.configPath, "utf8")).presets).sort(), ["copy", "minimal"]);
  });

  it("print 与 rpc 无头模式下 list/status/show/use/reset/enable/disable 全部可用且不开 TUI", async (t) => {
    for (const mode of ["print", "rpc"] as const) {
      await t.test(`mode=${mode}`, async (st) => {
        const sb = setupSandbox(st, `headless-${mode}`);
        writeJson(sb.configPath, CONFIG);
        const diskBefore = readFileSync(sb.configPath, "utf8");
        const s = await createSessionInstance({ cwd: sb.cwd, mode, hasUI: false });
        const customCount = spyCustom(s);
        await s.sessionStart("startup");

        // list
        const list = await s.command("list");
        assert.ok(list.some((n) => n.type === "info"), `${mode}: list 给 info 反馈`);
        const listText = lastNoticeText(list);
        for (const name of ["default", "alpha-p", "beta-p"]) assert.ok(listText.includes(name), `list 文本应含 ${name}: ${listText}`);

        // status（初始 default）
        const st1 = await s.command("status");
        assert.ok(st1.some((n) => n.type === "info" && n.message.includes("default")), `status 反馈当前预设: ${lastNoticeText(st1)}`);

        // show
        const showOk = await s.command("show alpha-p");
        assert.ok(showOk.some((n) => n.type === "info" && n.message.includes("alpha-p")), `show 反馈详情: ${lastNoticeText(showOk)}`);
        const showMissing = await s.command("show ghost-preset");
        assert.ok(showMissing.some((n) => n.type === "warning" && n.message.includes("ghost-preset")), `show 不存在给 warning: ${lastNoticeText(showMissing)}`);
        const showCurrent = await s.command("show");
        assert.ok(showCurrent.some((n) => n.type === "info" && n.message.includes("default")), "show 无参显示当前预设");

        // use（临时切换，不写盘）
        const useOk = await s.command("use alpha-p");
        assert.ok(useOk.some((n) => n.type === "info" && n.message.includes("alpha-p")), `use 成功给 info: ${lastNoticeText(useOk)}`);
        assert.ok(s.getActive().includes("alpha_run"), "use 后 alpha_run 激活");
        assert.equal(readFileSync(sb.configPath, "utf8"), diskBefore, "use 不写盘");

        const beforeBadUse = s.getActive();
        const useMissing = await s.command("use no-such-preset");
        assert.ok(useMissing.some((n) => n.type === "warning" && n.message.includes("no-such-preset")), `未知预设给 warning: ${lastNoticeText(useMissing)}`);
        assert.deepEqual(s.getActive(), beforeBadUse, "切换失败不改变激活工具");
        const useNoArg = await s.command("use");
        assert.ok(useNoArg.some((n) => n.type === "warning"), "use 缺参数给 warning 反馈");

        // enable / disable 临时调整工具
        const dis = await s.command("disable edit");
        assert.ok(dis.some((n) => n.type === "info"), `disable 成功给 info: ${lastNoticeText(dis)}`);
        assert.ok(!s.getActive().includes("edit"), "disable edit 后 edit 不在激活集");
        const en = await s.command("enable edit");
        assert.ok(en.some((n) => n.type === "info"), "enable 成功给 info");
        assert.ok(s.getActive().includes("edit"), "enable edit 后恢复激活");
        assert.ok((await s.command("disable no-such-tool-xyz")).some((n) => n.type === "warning"), "disable 未注册工具给 warning");
        assert.ok((await s.command("enable no-such-tool-xyz")).some((n) => n.type === "warning"), "enable 未注册工具给 warning");
        assert.ok((await s.command("enable")).some((n) => n.type === "warning"), "enable 缺参数给 warning");

        // reset
        const reset = await s.command("reset");
        assert.ok(reset.some((n) => n.type === "info"), "reset 给 info 反馈");
        assert.ok(!s.getActive().includes("alpha_run"), "reset 回到 default 不干预基准");
        assert.equal(readFileSync(sb.configPath, "utf8"), diskBefore, "enable/disable/reset 均不写盘");

        assert.equal(customCount(), 0, `${mode} 无头下任何这些子命令都不得调用 ui.custom`);
      });
    }
  });

  it("旧具名别名 /preset <name>、/preset ? 与无参 /preset 无头回退", async (t) => {
    const sb = setupSandbox(t, "legacy-aliases");
    writeJson(sb.configPath, CONFIG);
    const s = await createSessionInstance({ cwd: sb.cwd, mode: "print", hasUI: false });
    const customCount = spyCustom(s);
    await s.sessionStart("startup");

    const aliasUse = await s.command("alpha-p");
    assert.ok(aliasUse.some((n) => n.type === "info"), `具名别名反馈成功: ${lastNoticeText(aliasUse)}`);
    assert.ok(s.getActive().includes("alpha_run"), "/preset alpha-p 等价于 /preset use alpha-p");

    const q = await s.command("?");
    assert.ok(q.some((n) => n.type === "info" && n.message.includes("alpha-p")), "`?` 等价于 status");

    const noArg = await s.command("");
    assert.ok(noArg.some((n) => n.type === "info" && n.message.includes("alpha-p")), "无头无参 /preset 输出状态");
    assert.equal(customCount(), 0, "无头无参不开面板");
  });
});

describe("显式 save 安全写盘与坏配置处理", () => {
  it("临时调整仅会话，显式 save 才安全写盘并保留其他预设、不写 active", async (t) => {
    const sb = setupSandbox(t, "explicit-save");
    writeJson(sb.configPath, { presets: { ...CONFIG.presets, keepme: { appendPrompt: "KEEP_ME" } } });
    const diskBefore = readFileSync(sb.configPath, "utf8");
    const s = await createSessionInstance({ cwd: sb.cwd });
    await s.sessionStart("startup");

    // default 下无参 save 拒绝写盘
    const saveDefault = await s.command("save");
    assert.ok(saveDefault.some((n) => n.type === "warning"), "default 下无参 save 给 warning");
    assert.equal(readFileSync(sb.configPath, "utf8"), diskBefore);

    await s.command("use alpha-p");
    await s.command("disable read");
    await s.command("enable beta_run");
    assert.equal(readFileSync(sb.configPath, "utf8"), diskBefore, "save 之前的临时调整绝不落盘");

    const savedAs = await s.command("save saved-copy");
    assert.ok(savedAs.some((n) => n.type === "info" && n.message.includes("saved-copy")), `save 成功给 info: ${lastNoticeText(savedAs)}`);
    const parsed = JSON.parse(readFileSync(sb.configPath, "utf8"));
    assert.equal("active" in parsed, false, "写盘 JSON 不含 active 字段");
    assert.ok(parsed.presets["saved-copy"] && typeof parsed.presets["saved-copy"] === "object", "新预设已写入");
    assert.equal(parsed.presets.keepme?.appendPrompt, "KEEP_ME", "原有其他预设完整保留");
    assert.ok(parsed.presets["alpha-p"], "原有 alpha-p 未被误删");

    // 无参 save 保存到当前非 default 预设
    const savedCurrent = await s.command("save");
    assert.ok(savedCurrent.some((n) => n.type === "info"), "有当前预设时无参 save 成功");
    const parsed2 = JSON.parse(readFileSync(sb.configPath, "utf8"));
    assert.equal("active" in parsed2, false);
    assert.equal(parsed2.presets.keepme?.appendPrompt, "KEEP_ME");
  });

  it("save 写盘失败报 error 且不抛出、不破坏会话；恢复后重试 save 成功", async (t) => {
    const sb = setupSandbox(t, "save-fail-retry");
    writeJson(sb.configPath, CONFIG);
    const s = await createSessionInstance({ cwd: sb.cwd });
    await s.sessionStart("startup");
    await s.command("use alpha-p");

    // 让目标路径成为目录，任何写文件/原子替换算法都必然失败（跨平台确定性）
    rmSync(sb.configPath, { force: true });
    mkdirSync(sb.configPath);

    let threw = false;
    let notices: Array<{ message: string; type: string }> = [];
    try {
      notices = await s.command("save alpha-p");
    } catch {
      threw = true;
    }
    assert.equal(threw, false, "写盘异常必须被捕获，不得抛出 handler");
    assert.ok(notices.some((n) => n.type === "error"), `写盘失败须给 error 通知: ${lastNoticeText(notices)}`);
    assert.ok(s.getActive().includes("alpha_run"), "写盘失败不改变当前会话已生效的预设工具");

    // 移除故障目录后重试（重试场景）
    rmSync(sb.configPath, { recursive: true, force: true });
    const retry = await s.command("save alpha-p");
    assert.ok(retry.some((n) => n.type === "info"), `重试 save 成功给 info: ${lastNoticeText(retry)}`);
    assert.ok(existsSync(sb.configPath) && statSync(sb.configPath).isFile());
    const parsed = JSON.parse(readFileSync(sb.configPath, "utf8"));
    assert.ok(parsed.presets["alpha-p"]);
    assert.equal("active" in parsed, false);
  });

  it("坏 JSON 配置不崩溃、状态回退 default 不干预、不覆盖坏文件并给出反馈", async (t) => {
    const sb = setupSandbox(t, "corrupt-json");
    const badText = "{ definitely broken json\n  ";
    writeFileSync(sb.configPath, badText, "utf8");

    const initial = ["read", "bash", "edit", "write"];
    const s = await createSessionInstance({ cwd: sb.cwd, activeTools: initial });
    await s.sessionStart("startup");
    assert.deepEqual(s.getActive(), initial, "坏配置下不应用任何工具裁剪");

    const st = await s.command("status");
    const list = await s.command("list");
    assert.ok(list.length > 0, "坏配置下 list 仍有反馈");
    const allText = lastNoticeText([...s.notices, ...st, ...list]);
    assert.match(allText, /损坏|配置/, `坏配置须给出损坏/配置相关反馈（启动警告或状态文本）: ${allText}`);

    const useTry = await s.command("use alpha-p");
    assert.ok(useTry.length > 0, "坏配置下 use 给反馈而不抛异常");
    assert.equal(readFileSync(sb.configPath, "utf8"), badText, "坏配置文件不被静默覆盖");
  });

  it("字段类型非法与 startup 指向不存在预设时安全降级，合法预设仍可用", async (t) => {
    const sb = setupSandbox(t, "semantic-bad");
    writeJson(sb.configPath, {
      startup: "ghost-startup-preset",
      presets: {
        brokenTypes: { extensions: 42, skills: "not-array", exclude: [1, null] },
        goodOne: { extensions: ["alpha"] },
      },
    });
    const s = await createSessionInstance({ cwd: sb.cwd });
    await s.sessionStart("startup"); // 不应抛错，且 startup 目标不存在 -> default 回退
    assert.ok(s.getActive().length > 0);

    await s.command("use brokenTypes");
    assert.ok(s.getActive().length > 0, "字段类型非法的预设不得把工具集清空或弄崩");

    await s.command("use goodOne");
    assert.ok(s.getActive().includes("alpha_run"), "同文件中的合法预设正常生效");
  });
});

describe("TUI 与无头共用逻辑", () => {
  it("TUI 模式下的 use/disable/enable 与无头产生相同状态，且无参 /preset 打开 TUI 面板", async (t) => {
    const sb = setupSandbox(t, "tui-shared");
    writeJson(sb.configPath, CONFIG);
    const headless = await createSessionInstance({ cwd: sb.cwd, mode: "print", hasUI: false });
    const tui = await createSessionInstance({ cwd: sb.cwd, mode: "tui", hasUI: true });
    await headless.sessionStart("startup");
    await tui.sessionStart("startup");

    for (const cmd of ["use alpha-p", "disable read", "enable beta_run"]) {
      await headless.command(cmd);
      await tui.command(cmd);
    }
    assert.deepEqual(tui.getActive(), headless.getActive(), "TUI 与无头执行同一组命令得到相同工具状态");
    assert.ok(existsSync(sb.configPath) && !("active" in JSON.parse(readFileSync(sb.configPath, "utf8"))));

    const customCount = spyCustom(tui);
    await tui.command("");
    assert.ok(customCount() >= 1, "TUI 模式无参 /preset 应通过 ui.custom 打开共享面板");
  });
});
