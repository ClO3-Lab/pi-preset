# pi-preset 行为契约

本文描述当前实现的真实契约。核心纯函数在 `core/preset-core.ts`，配置读写在 `core/preset-store.ts`，事件与命令接线在 `runtime/extension.ts`，单层 TUI 面板在 `ui/panel.ts`。

## 1. 定位与硬性边界

- pi 1.10.0 纯扩展，零新增运行依赖；入口 `index.ts` 导出 `runtime/extension.ts` 默认工厂。
- 会话级工作模式选择器：无头优先（`print`/`rpc`/`json` 或 `hasUI=false` 不调用 `ctx.ui.custom`）；仅 `mode === "tui" && hasUI` 且无参 `/preset` 打开单层选择面板。
- **工具过滤不是扩展卸载**：只调 `pi.setActiveTools` 改激活声明，保留扩展、服务与 Hook。
- **技能目录不是权限**：只筛 `systemPromptOptions.skills`，不限制磁盘文件访问。
- **MCP 不管连接**：不调 `registerMcpServer`/`unregisterMcpServer`，不连接或断开服务器；不调用 `ctx.abort()`/`ctx.shutdown()`，不注册取消类 `session_before_*` 钩子。

## 2. 配置解析与存储

配置路径：`process.env.PI_CODING_AGENT_DIR`（缺省 `<home>/.pi/agent`）下 `pi-preset.json`。

### `parsePresetConfig(text: string | null)`（纯函数）

返回 `{ config: { startup?, presets }, corrupt }`：
- `text === null`：`corrupt: false`，`presets: {}`。
- JSON 解析失败、根为 `null`/非对象/数组、或任意嵌套层级存在重复键：返回 `corrupt: true`、`presets: {}`。
- 顶层只提取 `startup`（字符串才保留）与 `presets`（普通对象才展开）；顶层 `active` 与其他字段一律丢弃。
- 单个预设 `normalizePresetDef` 只接收普通对象，保留 7 个字段：
  - `description`、`appendPrompt`：字符串才保留；
  - `extensions`、`mcp`、`exclude`、`onlyTools`、`skills`：数组才保留，过滤非字符串并按首次出现去重（空数组保留：`skills: []` 是空目录，`onlyTools: []` 是严格空工具白名单；`onlyTools` 非数组被丢弃即回到缺省行为）。
  - 非对象/数组的预设项跳过；`__proto__` 类键通过 `Object.defineProperty` 安全写入，防原型污染。

### 磁盘存储（`core/preset-store.ts`）

- `loadPresetConfig(path)`：文件不存在（`ENOENT`）返回 `parsePresetConfig(null)`；其他读错误或损坏返回 `corrupt: true`、`presets: {}`。
- `savePresetConfig` / `updatePresetConfig`：写前校验待写对象经 `parsePresetConfig` 合法；用 `<path>.lock`（`wx` 创建，记录 `pid`/`token`/`createdAt`，仅回收确认死进程的锁或超时无主坏锁）跨进程互斥；锁内**再次检查现有文件未损坏**并重读最新配置合并；写入同目录随机 `.tmp` 文件、`fsyncSync`、原子 `renameSync`（Windows 瞬时占用码有界退避），失败清理临时文件。坏 JSON/重复键现有文件拒绝覆盖并抛错。写出的 JSON 格式化缩进为 2 空格加末尾换行，只含 `startup`（有则写）与 `presets`，无 `active`。

## 3. 共享纯函数真实规则

- `DEFAULT_PRESET_NAME = "default"`，`CONFIG_FILE_NAME = "pi-preset.json"`，`SESSION_ENTRY_TYPE = "pi-preset"`。
- `isFreshSession(entries)`：分支中不存在 `type === "message"` 且不存在 `entry.customType === "pi-preset"` 时返回 `true`（其他类型条目不影响全新判定）。
- `mcpGroupIds(tool)`：按顺序收集并去重：`namespace.name` 去掉 `mcp__` 前缀、`namespace.aliases` 中字符串项、`tool.name` 匹配 `/^mcp__(.+?)__/` 的服务器段。三个 MCP 资源工具（`list_mcp_resources`、`list_mcp_resource_templates`、`read_mcp_resource`）无 `namespace` 与 `mcp__` 前缀时返回 `[]`。
- `toolExtensionSource(tool)`：
  - MCP 资源工具、名字以 `mcp__` 开头或 `mcpGroupIds(tool)` 非空 -> `undefined`；
  - 无 `sourceInfo` -> `undefined`；
  - `sourceInfo.source === "builtin"` 或 `path` 以 `builtin:` 开头 -> `"builtin"`；
  - 否则依次取 `baseDir` 末段、`path` 父目录末段（跳过 `<...>` 合成段）、非 `"unknown"` 的 `sourceInfo.source`；都没有返回 `undefined`。
- `selectTargetTools({ preset, allTools, currentActive, baselineTools, forbiddenTools? })`（`forbiddenTools` 为可选只读字符串数组，不可被白名单复活的名字）：
  - `preset` 为 `undefined`（含 `default`）返回 `null`。
  - **`onlyTools` 严格白名单分支**（`Array.isArray(preset.onlyTools)`，与预设名无关）：只遍历 `preset.onlyTools`（保持声明顺序并去重），仅保留在 `allTools` 中已注册、`exposure !== "hidden"`、不在 `forbiddenTools` 且不在 `exclude` 中的名字后直接返回；不加入 `baselineTools`、`extensions`、`mcp` 或 `currentActive` 未知工具。`onlyTools: []` 返回 `[]`。
  - **缺省分支**（`preset.onlyTools` 非数组）：保持原逻辑——`baselineTools` → 若 `extensions` 非空加入非 `hidden` 且来源命中的工具 → 若 `mcp` 非空加入非 `hidden` 且组命中的工具 → 加入 `currentActive` 中“未知来源”或已不在 `allTools` 中的名字；全程排除 `exclude`。
- `filterSkills(skills, preset)`：`preset.skills` 为数组时返回仅含白名单名字的新数组（保持原顺序），否则返回浅拷贝；不改入参。
- `appendPromptOnce(currentAppend, extra)`：`extra` 为空直接返回 `currentAppend`；`currentAppend` 为空或已按完整段落包含 `extra`（等于 `extra`、以 `extra\n\n` 开头、以 `\n\n` + `extra` 结尾或含 `\n\n` + `extra` + `\n\n`）时原样返回；否则返回 `currentAppend + "\n\n" + extra`。

## 4. 运行时状态与生命周期

### 闭包内会话状态与工具基准

每个扩展实例闭包独立持有：`currentPreset`（初始 `default`）、`sessionEnable`/`sessionDisable`（初始空数组）、`baselineTools`（会话基准快照）、`nativeBaselineTools`（宿主默认基准）、`initialized`、`corrupt`、`cachedConfig`。

- `baselineTools`：全新会话首次启动取 `sanitizeBaselineTools(pi.getActiveTools())`（去重、仅保留已注册非 `hidden` 且未被 `settings.defaultTools` 的 `-name` 显式禁用的工具）；非新会话首次启动优先取分支最近记录的 `data.baseline` 清洗结果，无记录则回退宿主默认工具表。
- `nativeBaselineTools`：解析 `settings.defaultTools`（纯名列表替换默认 `read/bash/edit/write`，`+name`/`-name` 按序增减）后取已注册非 `hidden` 项；全新会话再与 `baselineTools` 取交集。
- `targetTools()`：`presetDef()` 为 `undefined`（`default`、损坏或缺失定义）时基准取 `baselineTools`；否则调 `selectTargetTools`（传入 `baselineTools: nativeBaselineTools`、当前 `pi.getActiveTools()` 与 `forbiddenTools` = 宿主 `settings.defaultTools` 中 `-name` 显式禁用集合 `hostExplicitlyDisabledTools()`）。随后叠加会话开关：先剔除 `sessionDisable`，再追加 `sessionEnable` 中已注册非 `hidden` 且不在 `hostDisabled` 中的名字（`add` 再过滤一次 `sessionDisable` 与去重）。
- **工具优先级（从高到低）**：会话临时 `disable` > 会话临时 `enable`（高于预设 `exclude` 与白名单，但不越宿主 `-name` 禁用、缺失或 `hidden` 上限）> 预设 `exclude` > 预设 `onlyTools` 白名单（或缺省时的来源/原生默认基底）。
- `applyTools()`：当目标集与 `pi.getActiveTools()` 成员集合相同（无视顺序）时**不调用** `setActiveTools`。
- `presetDef()`：`name === "default"` 或配置 `corrupt` 时恒返回 `undefined`，故 `presets.default` 字段不生效。

### 分支记录

`appendSessionEntry()` 调 `pi.appendEntry("pi-preset", data)`，其中 `data = { version: 1, preset, baseline, ...(enable.length?{enable}:{}) , ...(disable.length?{disable}:{}) }`。恢复时从分支由后往前找最后一条 `type === "custom" && customType === "pi-preset"` 且 `data.preset` 为字符串的记录（`enable` 自动剔除同时在 `disable` 中的项，`baseline` 仅数组时有效）。

### `session_start` 细则

- 新会话判定：`event.reason === "new"`，或（`event.reason === "startup"` 且 `isFreshSession(ctx.sessionManager.getBranch())`）。重算 `baselineTools` 与 `nativeBaselineTools` 的条件是 `!initialized || reason === "new"`。
- 每次 `session_start` 先把内存的 `currentPreset` 置 `default`、临时 `enable`/`disable` 清空，再读配置（记录 `corrupt`）并找分支记录。
- **新会话分支**：
  - 配置损坏：`warning` 通知“配置文件损坏，已回退 default”，不动工具。
  - 配置了非 `"default"` 的 `startup`：存在于 `presets` 则设为当前预设、`applyTools()`、`appendSessionEntry()` 并 `info` 通知；不存在则 `warning` 通知并留 `default`（不 `applyTools`）。
  - 未配 `startup` 或 `startup === "default"`：保持纯 `default` 不干预，不写分支记录。
- **非新会话分支**（`resume`/`fork`/`reload` 及非 fresh `startup`）：
  - 配置损坏：`warning` 通知，`currentPreset = default`，不动工具。
  - 配置正常：`applyBranchRestore(branchState, false)`——设置记录的 `enable`/`disable` 并清洗基准；记录的预设名仍在当前配置 `presets` 里（或为 `default`）则采用，否则回退 `default`。若回退/恢复后为纯 `default` 且无临时开关且 `onTree === false` 且无分支记录（`state === undefined`），不调 `applyTools()`（不干预宿主重开恢复的激活集）；其余情况 `applyTools()`。

### `session_tree` 与 `before_agent_start`

- `session_tree`：`readConfig()` 后按 `event.newLeafId === null ? getBranch() : getBranch(event.newLeafId)` 取分支并执行 `applyBranchRestore(state, true)`（无记录的分支也会按会话基准恢复工具，卸下其他分支残留）。
- `before_agent_start`：先 `applyTools()`（幂等，保证临时开关不被冲掉）；`presetDef()` 为 `undefined` 时直接返回 `undefined`；否则若 `skills` 为数组则赋 `options.skills = filterSkills(...)`，若 `appendPrompt` 为非空字符串则赋 `options.appendSystemPrompt = appendPromptOnce(...)`。始终返回 `undefined`，不设 `customPrompt` 或 `forceSystemPrompt`。

## 5. 命令精确契约

命令解析：`input = rawArgs.trim()`；空 `input` 时 TUI（`mode==="tui" && hasUI`）调 `openPresetPanel` 并用返回的非空字符串调 `usePreset`（`Esc`/`Ctrl+C` 返回 `undefined` 直接结束），无头则发 `statusText()` 的 `info` 通知。非空时按 `/\s+/` 切分为 `head` 与剩余参数 `rest`（多段以单空格拼接）：

1. `head === "?" || head === "status"`：重读配置后发 `info` 状态（格式：`当前预设：<name> · <N> 个激活工具 · <不干预|def JSON>[ · 配置文件损坏，已按 default 处理]`）。
2. `head === "list"`：重读配置，列出 `default` 在前加 `Object.keys(config.presets)`（排除重复 `default`），当前项后缀 `（当前）`，`info` 通知；损坏时末尾附警告文字。
3. `head === "show"`：目标 `rest || currentPreset`。非 `default` 不存在或损坏给 `warning`；`default` 给固定不干预说明 `info`；其他给 `预设 <name>：<JSON>` `info`。
4. `head === "use"`：`rest` 空给 `warning` 用法；否则 `usePreset(rest)`：不存在或损坏给 `warning` 且不改变状态；否则更新 `currentPreset` 并 `applyTools()`（`default` 且之前已是纯 `default` 无临时开关时不调用）、`appendSessionEntry()`、`info` 通知“已切换预设 …（仅本会话生效，未写盘）”。`use default` 保留临时 `enable`/`disable`。
5. `head === "reset"`：`resetSession`：清临时开关、设 `default`、`applyTools()`、写分支记录、`info` 通知。
6. `head === "enable" || head === "disable"`：工具名 `rest.trim()` 为空或不在 `pi.getAllTools()` 中给 `warning`；否则更新会话 `enable`/`disable` 列表、`applyTools()`、写分支记录、`info` 通知。不写盘。
7. `head === "save"`：`saveSessionPreset(rest, ctx)`——
   - 目标名 = `rest.trim()` 或（无参且 `currentPreset !== "default"` 时的 `currentPreset`）；为空给 `warning` 拒绝保存。
   - 若配置文件存在且为普通文件但已损坏，给 `warning` 不覆盖。
   - `effectivePresetDef()`：以当前预设 def 副本（无则 `{}`）为基础，`sessionDisable` 并入 `exclude`，`sessionEnable` 移出 `exclude`；若 `out.onlyTools` 为数组（白名单预设），把 `out.onlyTools` 去掉 `sessionDisable`（与 `exclude`）后并入未在 `disable` 中的 `sessionEnable` 项，并直接返回该 def（保留 `onlyTools` 数组语义，新会话加载得到相同预设层结果）。非白名单时按原逻辑：对 `sessionEnable` 中未被当前目标覆盖的工具，把其非 `"builtin"` 来源键并入 `extensions`、`mcpGroupIds` 并入 `mcp`（相应字段有值才写出）。
   - `updatePresetConfig` 锁内合并：保留 `startup` 和磁盘其他 `presets` 键，写入目标键；不切换 `currentPreset`、不清临时开关、不改 `startup`；成功 `info`，捕获其他异常发 `error`。
8. 旧具名别名与兜底：以上子命令均未命中时，仅当 `restParts.length === 0` 且 `head` 不在保留子命令集合（`use/list/status/show/reset/enable/disable/save`）中时按 `usePreset(head)` 处理（因此含空格的名字不能用别名）；其余发 `warning`“未知或非法 /preset 用法”。

## 6. 面板与技能契约

- `openPresetPanel(ctx, names, current, descriptions?)`：`names` 为空返回 `undefined`；构建单层 `SelectList`（最多可见 14 项，标题“工作模式”，底部“↑↓ 选择 Enter 应用 Esc 取消”），`default` 描述固定为“保持 pi 原有配置”，其他项描述取 `descriptions.get(name)`（非空字符串才用，无则不编造）。当前项加 `● 当前` 并设为初始光标；`onSelect` 回传 `item.value`，`onCancel` 回传 `undefined`。面板函数本身不写盘、不 `notify`、不改会话状态。

## 7. 验证边界

- 离线验收：`npm test`（等价 `npm run test:red`，跑 `tests/red`）。测试全部使用临时目录，不读写真实 `~/.pi`。
- 实测范围：Windows 本机 pi 1.10.0 SDK 加载与测试（含无头 `print`/`rpc` 与面板组件按键测试）。**Alma ACP 真机链路未验证**；**ORCA 走 RPC 但未经端到端验证**，二者均不得宣称通过。
- 验收口径：验收以通用无头接口（`/preset` 子命令与文本通知）为目标；ACP 是可选兼容项，不是发布门槛。真实 Alma ACP 客户端未测，ORCA 真实客户端（RPC 接入）未做端到端验证，均未计为通过。
