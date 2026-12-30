# 开发指南：加一个模式并验证它

写给想给 pi-preset 加工作模式的开发者。先分清楚你要做的是哪一类：

- **加一个新模式（改数据，不改代码）**：在全局 `pi-preset.json` 的 `presets` 里加一个键就行，产品代码完全不用动。本页下面就用一个小例子走完“加模式 → 离线校验 → 无头跑通看通知”的全流程。
- **加一种新能力或新字段（改代码）**：才需要改 `core/` 或 `runtime/` 并补测试。改动范围见文末[代码分工](#代码分工)。

## 一个可验证的小例子：加 `paper-reader` 模式

需求：加一个读论文模式 `paper-reader`，只留 `read` 和 `grep` 两个工具，并给模型追加一条回答规则。

把它放进配置文件（真实使用就是放进 `~/.pi/agent/pi-preset.json` 的 `presets` 里）：

```json
{
  "presets": {
    "paper-reader": {
      "description": "读论文专用：只留读文件与搜索，并追加一条回答规则",
      "onlyTools": ["read", "grep"],
      "appendPrompt": "先给结论，再引用原文页码。"
    }
  }
}
```

这一步不需要改任何 `.ts` 文件。注意 `paper-reader` 只是普通预设名，运行时没有任何按名字写死的特殊逻辑；换成别的名字效果一样。

### 离线跑一遍验证脚本

在仓库根目录新建一个临时文件 `check-preset.mjs`，把下面这段原样贴进去：

```js
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { getPiModules, REPO_ROOT } from "./tests/helpers/harness.ts";

// 1. 临时配置与 agent 目录：全程隔离，不碰你的真实 ~/.pi/agent
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-preset-dev-"));
const agentDir = path.join(tmp, "agent");
fs.mkdirSync(agentDir, { recursive: true });
const prevEnv = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;

const example = {
  presets: {
    "paper-reader": {
      description: "读论文专用：只留读文件与搜索，并追加一条回答规则",
      onlyTools: ["read", "grep"],
      appendPrompt: "先给结论，再引用原文页码。",
    },
  },
};
fs.writeFileSync(path.join(agentDir, "pi-preset.json"), JSON.stringify(example, null, 2));

try {
  // 2. 先用真实解析器确认字段合法（corrupt 必须为 false，onlyTools 原样保留）
  const { parsePresetConfig } = await import(pathToFileURL(path.join(REPO_ROOT, "core/preset-core.ts")).href);
  const parsed = parsePresetConfig(fs.readFileSync(path.join(agentDir, "pi-preset.json"), "utf8"));
  assert.equal(parsed.corrupt, false);
  assert.deepEqual(parsed.config.presets["paper-reader"].onlyTools, ["read", "grep"]);

  // 3. 用 pi 公开扩展加载器加载真实 index.ts，搭一个无头（mode: "print"）会话
  const m = await getPiModules();
  const allTools = ["read", "grep", "bash", "edit"].map((name) => ({
    name, exposure: "direct", sourceInfo: { path: `builtin:${name}`, source: "builtin" },
  }));
  let active = ["read", "bash", "edit"];
  const sm = m.SessionManager.inMemory(tmp);
  const rt = m.createExtensionRuntime();
  rt.getAllTools = () => allTools;
  rt.getActiveTools = () => [...active];
  rt.setActiveTools = (names) => { active = [...new Set(names.filter((n) => allTools.some((t) => t.name === n)))]; };
  rt.getSettings = () => ({});
  rt.getMcpServers = () => [];
  rt.appendEntry = (type, data) => sm.appendCustomEntry(type, data);

  const loaded = await m.loadExtensions([path.join(REPO_ROOT, "index.ts")], tmp, m.createEventBus(), rt);
  assert.deepEqual(loaded.errors, []);
  const ext = loaded.extensions[0];
  const notices = [];
  const ctx = {
    cwd: tmp, mode: "print", hasUI: false, sessionManager: sm,
    ui: { notify: (message, type = "info") => notices.push({ message, type }) },
    isIdle: () => true,
  };
  for (const fn of ext.handlers.get("session_start") ?? []) await fn({ type: "session_start", reason: "startup" }, ctx);
  const run = (args) => ext.commands.get("preset").handler(args, ctx);

  // 4. 无头以通知（ctx.ui.notify 收到的文本）为准断言结果
  await run("use paper-reader");
  assert.deepEqual(notices.at(-1), { message: "已切换预设 paper-reader（仅本会话生效，未写盘）", type: "info" });
  assert.deepEqual(active, ["read", "grep"]);

  await run("disable read");
  assert.deepEqual(notices.at(-1), { message: "已在本会话禁用工具 read（未写盘）", type: "info" });
  assert.deepEqual(active, ["grep"]);

  await run("list");
  assert.deepEqual(notices.at(-1), { message: "可用预设：default, paper-reader（当前）", type: "info" });
  console.log("OK paper-reader 验证通过：" + notices.map((n) => n.message).join(" | "));
} finally {
  if (prevEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevEnv;
  fs.rmSync(tmp, { recursive: true, force: true });
}
```

在仓库根目录运行（脚本依赖 `tests/helpers/harness.ts` 定位本机 pi 1.10.0 包）：

```bash
node --disable-warning=ExperimentalWarning check-preset.mjs
```

预期：退出码为 `0`，打印 `OK paper-reader 验证通过：已切换预设 paper-reader（仅本会话生效，未写盘） | 已在本会话禁用工具 read（未写盘） | 可用预设：default, paper-reader（当前）`。跑完把临时文件删掉即可：

```bash
rm check-preset.mjs
```

### 为什么无头测试要盯“通知”而不是屏幕文字

无头模式（`print`、`rpc`、`json`，或 `ctx.hasUI === false`）下，扩展**不会调用 `ctx.ui.custom` 画面板**，所有 `/preset` 结果都走 `ctx.ui.notify(message, level)` 回调返回。

所以写无头测试时：

- 把 `ctx.ui.notify` 收到的调用收集成数组，断言最近一条（或全部）的 `{ message, type }`；
- `type` 有 `"info"`（正常切换、列表、保存成功）、`"warning"`（预设不存在、参数错、配置损坏回退、保存被拒）和 `"error"`（写盘失败）三档，失败路径别只看文本还要断言级别；
- 不要拿整屏终端渲染字符串或假定模型会替你敲 slash 命令当验收依据——Agent 不一定能发 slash 命令，用户自己敲命令或测试直接调 `handler` 才是确定入口。

如果新增一个预设后还想把它**写进共享配置文件**，用 `/preset save <名字>` 或存储层的 `updatePresetConfig`（锁内合并写），不要绕过锁自己 `writeFileSync` 覆盖 `pi-preset.json`；`save` 也从不写顶层 `active`。

## 代码分工

需要改产品逻辑时，按这四层各归各位（详细签名与行为以 [contract.md](contract.md) 为准）：

| 文件 | 管什么 | 改这里要注意 |
|---|---|---|
| [`core/preset-core.ts`](../core/preset-core.ts) | 纯函数：配置解析与字段规范化（`parsePresetConfig`）、工具/技能/提示选择（`selectTargetTools`、`filterSkills`、`appendPromptOnce`） | 无文件 I/O、无会话状态；加字段先在这里做宽容规范化（不合法就丢弃，不让整份配置崩掉） |
| [`core/preset-store.ts`](../core/preset-store.ts) | 全局配置文件读写、锁与原子替换（`loadPresetConfig`、`savePresetConfig`、`updatePresetConfig`） | 序列化复用 `parsePresetConfig`，新字段若被解析器丢弃，保存时也会被抹掉；损坏文件绝不覆盖 |
| [`runtime/extension.ts`](../runtime/extension.ts) | 扩展入口：会话状态与分支恢复、`/preset` 子命令与通知文本、工具/技能/提示接线 | 切换预设统一走 `usePreset`，让命令、别名和 TUI 面板共用同一路径与通知文案；临时开关写会话分支记录，别写全局文件 |
| [`ui/panel.ts`](../ui/panel.ts) | 单层 TUI 选择列表（`SelectList`） | 只返回选中的预设名或 `undefined`，不写盘、不 `notify`、不改会话状态；面板无参调用只在 TUI 打开 |

## 跑仓库测试与提交纪律

改完代码或测试后在仓库根目录离线跑测试：

```bash
npm_config_offline=true npm test
```

- `npm test` 跑全部 `tests/red/` 测试（Windows 下偶发同目录锁文件瞬时 `EPERM` 属于已知并发抖动，重跑确认；功能失败不要靠重跑糊弄过去）。新加白名单、开关优先级等行为时，参考 [`tests/red/only-tools-templates.test.ts`](../tests/red/only-tools-templates.test.ts) 或 [`tests/red/shared-core.test.ts`](../tests/red/shared-core.test.ts) 补隔离测试，临时目录放好后务必自清。
- 新增或修改行为断言时，先确认测试能暴露目标行为的缺口，再实现到通过；环境或语法报错不能冒充行为断言失败。
- 提交前确认工作树干净、测试全部通过，提交信息写清做了什么；不提交临时脚本、日志或个人路径，全程离线不碰个人安装配置。面向用户的操作说明回到 [README](../README.md)。
