/**
 * round2 面板：单层工作模式选择面板的真实组件渲染与按键测试。
 * 通过 pi 1.10.0 扩展加载器载入仓库 ui/panel.ts，避免测试自己伪造渲染与按键。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  REPO_ROOT,
  createSessionInstance,
  findPiPackageRoot,
  setupSandbox,
  writeJson,
} from "../helpers/harness.ts";

const PANEL_URL = pathToFileURL(join(REPO_ROOT, "ui", "panel.ts")).href;
const EXT_SOURCE = `
import { openPresetPanel } from ${JSON.stringify(PANEL_URL)};
export default function (pi) {
  pi.registerCommand("panelprobe", {
    description: "TUI panel probe",
    handler: async (rawArgs, ctx) => {
      const req = JSON.parse(rawArgs);
      const descriptions = Array.isArray(req.descriptions) ? new Map(req.descriptions) : undefined;
      const chosen = await openPresetPanel(ctx, req.names, req.current, descriptions);
      ctx.ui.notify("RESULT:" + (chosen === undefined ? "undefined" : chosen), "info");
    },
  });
}
`;

const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");

let cachedVisibleWidth: ((text: string) => number) | undefined;
async function getVisibleWidth(): Promise<(text: string) => number> {
  if (cachedVisibleWidth) return cachedVisibleWidth;
  const piRoot = findPiPackageRoot();
  const candidates = [
    join(piRoot, "node_modules", "@earendil-works", "pi-tui", "dist", "index.js"),
    join(dirname(piRoot), "pi-tui", "dist", "index.js"),
  ];
  const tuiPath = candidates.find((p) => existsSync(p));
  assert.ok(tuiPath, `未找到本机 pi-tui：${candidates.join(", ")}`);
  const mod = await import(pathToFileURL(tuiPath!).href);
  cachedVisibleWidth = mod.visibleWidth;
  return cachedVisibleWidth!;
}

async function setupPanel(t: any, prefix: string) {
  const sb = setupSandbox(t, prefix);
  const extPath = join(sb.root, "panel-probe-ext.ts");
  writeFileSync(extPath, EXT_SOURCE, "utf8");
  const s = await createSessionInstance({
    cwd: sb.cwd,
    entryPath: extPath,
    mode: "tui",
    hasUI: true,
  });
  const cmd = s.ext.commands.get("panelprobe");
  assert.ok(cmd, "测试扩展应注册 panelprobe 命令");
  return { sb, s, cmd };
}

async function startPanel(
  s: any,
  cmd: any,
  request: { names: string[]; current: string; descriptions?: Array<[string, string]> },
) {
  let component: any = null;
  let customCalls = 0;
  let renderRequests = 0;
  const notifications: Array<{ message: string; type: string }> = [];
  const sideEffects: string[] = [];

  const ctx: any = {
    ...s.ctx,
    ui: {
      ...s.ctx.ui,
      custom(factory: any) {
        customCalls++;
        return new Promise((resolve) => {
          const tui = {
            requestRender() {
              renderRequests++;
            },
          };
          component = factory(tui, {}, {}, (value: unknown) => resolve(value));
        });
      },
      notify(message: string, type = "info") {
        notifications.push({ message: String(message), type });
      },
    },
    abort() {
      sideEffects.push("abort");
    },
    shutdown() {
      sideEffects.push("shutdown");
    },
  };

  const handlerPromise = cmd.handler(JSON.stringify(request), ctx);
  if (!component) await new Promise((r) => setTimeout(r, 0));
  assert.ok(component, "ui.custom 应同步创建真实面板组件");

  return {
    component,
    render(width = 120): string[] {
      return component.render(width).map(stripAnsi);
    },
    renderRaw(width = 120): string[] {
      return component.render(width);
    },
    input(data: string): void {
      component.handleInput(data);
    },
    renderRequests: () => renderRequests,
    customCalls: () => customCalls,
    notifications,
    sideEffects,
    async finish(): Promise<string | undefined> {
      await handlerPromise;
      const rec = notifications.find((n) => n.message.startsWith("RESULT:"));
      assert.ok(rec, "命令应返回选择结果");
      const raw = rec.message.slice("RESULT:".length);
      return raw === "undefined" ? undefined : raw;
    },
  };
}

describe("单层工作模式面板（真实组件渲染与按键）", () => {
  it("渲染标题、当前标记与光标、default 说明、底部提示且不编造描述", async (t) => {
    const { s, cmd } = await setupPanel(t, "panel-render");
    const run = await startPanel(s, cmd, {
      names: ["default", "alpha", "beta"],
      current: "alpha",
    });
    const lines = run.render(120);
    assert.ok(lines.length >= 3, "应含标题、列表与底部提示");
    assert.ok(lines[0].includes("工作模式"), `首行应为标题工作模式: ${JSON.stringify(lines[0])}`);
    assert.equal(
      lines[lines.length - 1].trim(),
      "↑↓ 选择  Enter 应用  Esc 取消",
      "末行应为键盘提示",
    );

    const currentLine = lines.find((l) => l.includes("alpha"));
    assert.ok(currentLine, "应渲染 alpha 行");
    assert.ok(currentLine!.includes("→"), "光标应指向当前项");
    assert.ok(currentLine!.includes("● 当前"), "当前项应有独立当前标记");

    const defaultLine = lines.find((l) => l.includes("default"));
    assert.ok(defaultLine!.includes("保持 pi 原有配置"), `default 应说明不干预: ${defaultLine}`);

    const betaLine = lines.find((l) => l.includes("beta"));
    assert.ok(betaLine, "应渲染 beta 行");
    assert.equal(betaLine!.trim(), "beta", "无描述时不编造说明");
    assert.equal(lines.filter((l) => l.includes("● 当前")).length, 1, "当前标记只出现一次");

    run.input("\u001b");
    assert.equal(await run.finish(), undefined);
  });

  it("可选 descriptions 映射显示描述，空描述不编造，default 保持固定说明", async (t) => {
    const { s, cmd } = await setupPanel(t, "panel-descriptions");
    const run = await startPanel(s, cmd, {
      names: ["default", "alpha", "beta"],
      current: "default",
      descriptions: [
        ["alpha", "来自配置的 alpha 说明"],
        ["beta", ""],
      ],
    });
    const lines = run.render(140);
    const defaultLine = lines.find((l) => l.includes("default"));
    const alphaLine = lines.find((l) => l.includes("alpha"));
    const betaLine = lines.find((l) => l.includes("beta"));
    assert.ok(defaultLine!.includes("保持 pi 原有配置"), "default 说明保持 pi 原有配置");
    assert.ok(alphaLine!.includes("来自配置的 alpha 说明"), "应显示 descriptions 中的说明");
    assert.equal(betaLine!.trim(), "beta", "空描述或缺失描述不编造文案");

    run.input("\u001b");
    await run.finish();
  });

  it("真实按键：Enter 应用当前项、移动后 Enter 应用新项、Esc 取消无副作用", async (t) => {
    const { sb, s, cmd } = await setupPanel(t, "panel-keys");
    writeJson(sb.configPath, { presets: { alpha: { appendPrompt: "KEEP" }, beta: {} } });
    const diskBefore = readFileSync(sb.configPath, "utf8");

    // Enter 直接应用预选的当前项
    const currentRun = await startPanel(s, cmd, {
      names: ["default", "alpha", "beta"],
      current: "alpha",
    });
    currentRun.input("\r");
    assert.equal(await currentRun.finish(), "alpha");
    assert.equal(currentRun.customCalls(), 1);

    // 下移到 beta：光标与当前标记必须分开
    const moveRun = await startPanel(s, cmd, {
      names: ["default", "alpha", "beta"],
      current: "alpha",
    });
    moveRun.input("\u001b[B");
    const movedLines = moveRun.render(120);
    const betaLine = movedLines.find((l) => l.includes("beta"))!;
    const alphaLine = movedLines.find((l) => l.includes("alpha"))!;
    assert.ok(betaLine.includes("→"), "移动后光标应在 beta");
    assert.ok(!betaLine.includes("● 当前"), "光标项不等于当前项");
    assert.ok(alphaLine.includes("● 当前"), "alpha 仍保留当前标记");
    assert.ok(!alphaLine.includes("→"), "光标离开后当前项不再带光标");
    moveRun.input("\r");
    assert.equal(await moveRun.finish(), "beta");
    assert.ok(moveRun.renderRequests() >= 1, "按键后应请求重渲染");

    // Esc 取消：返回 undefined，不写盘、不通知、不 abort/shutdown
    const cancelRun = await startPanel(s, cmd, {
      names: ["default", "alpha", "beta"],
      current: "alpha",
    });
    cancelRun.input("\u001b");
    assert.equal(await cancelRun.finish(), undefined);
    assert.equal(cancelRun.notifications.length, 1, "面板本身不额外通知");
    assert.deepEqual(cancelRun.sideEffects, [], "取消不得 abort/shutdown");
    assert.equal(readFileSync(sb.configPath, "utf8"), diskBefore, "取消不得改写配置");
    assert.deepEqual(readdirSync(sb.agentDir), ["pi-preset.json"], "不得留下临时文件");
  });

  it("窄屏按中英文显示宽度截断所有行，不溢出终端宽度", async (t) => {
    const widthOf = await getVisibleWidth();
    const { s, cmd } = await setupPanel(t, "panel-narrow");
    const run = await startPanel(s, cmd, {
      names: ["default", "alpha", "一个很长的中文预设名-with-long-english"],
      current: "default",
    });

    for (const width of [4, 6, 10, 16, 28]) {
      const lines = run.renderRaw(width);
      assert.ok(lines.length >= 3, `width=${width} 应含标题、列表与底部提示`);
      for (const line of lines) {
        const actual = widthOf(line);
        assert.ok(
          actual <= width,
          `width=${width} 行溢出 actual=${actual}: ${JSON.stringify(stripAnsi(line))}`,
        );
      }
    }

    const wide = run.render(120).join("\n");
    assert.ok(wide.includes("工作模式"));
    assert.ok(wide.includes("↑↓ 选择  Enter 应用  Esc 取消"));
    assert.ok(wide.includes("一个很长的中文预设名-with-long-english"));

    run.input("\u001b");
    await run.finish();
  });
});
