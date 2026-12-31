---
name: pi-preset
description: "会话级工作模式（预设）选择与定制。当用户想切换工作模式、按任务设计或精简或恢复工具组合、开关 MCP 工具组、调整技能目录或追加会话提示时使用。以模板为基底设计新预设，验证并获显式授权后仅用真实入口采用。"
---

# pi-preset

## 能力核对
- 用 read 只读全局配置 `<PI_CODING_AGENT_DIR>/pi-preset.json`（未设该变量时为 `<home>/.pi/agent/pi-preset.json`）：可用预设包含 `default`、内置 `zero` 和 `minimal`，以及 `presets` 里的自定义项；同名配置优先；再只读与 SKILL.md 同目录（仓库内为 `skills/pi-preset/`）的 `zero.json` 和 `minimal.json` 模板。
- 只用 7 个支持字段（`description`、`extensions`、`mcp` 字符串组数组、`exclude`、`onlyTools`、`skills`、`appendPrompt`）设计；其中 `onlyTools` 是严格工具白名单（数组时忽略来源/默认基底，`[]` 清空全部预设工具），不写才按来源选。不假定自己能发 slash 命令，需确认加载时请用户运行 `/preset list`。

## 按需提案
- 不能仅推荐已有预设：先按用户具体任务选模板基底（`zero` 是 `onlyTools: []` 加空技能，`minimal` 是 4 工具 `onlyTools` 加空技能），再按任务增改 `onlyTools` 或 `extensions`/`mcp`、`exclude`、`skills`、`appendPrompt`，拟出**新名字的预设草案**。
- 提案写明预期工具/技能/提示变化及边界：优先级为会话临时 `disable` > 临时 `enable` > 预设 `exclude` > `onlyTools`；白名单不复活宿主 `-name` 禁止或缺失/`hidden` 工具；提案不改 `default` 与 `startup`。

## 授权与操作边界
- **先验证后授权**：采用前用只读离线校验确认草案经 `parsePresetConfig` 解析 `corrupt=false` 且只含 7 个支持字段（可用 bash 在临时目录跑 node 内存校验并清理），向用户展示预期变化；用户显式同意具体草案后才采用，仅询问时不动手。
- **走真实采用入口**：未写入配置的草案不能直接 `/preset use`（只能切换内置模式或配置中已有的模式）。仅会话近似微调可用 `/preset enable`/`disable`（无法表达技能白名单或提示时如实说明）；采用完整新预设须获**单独明确授权写共享配置**后合并进全局 `pi-preset.json` 的 `presets`（保留原 `startup` 与其他预设、不覆盖个人数据），再请用户执行 `/preset use <新名>`。
- 不用 bash 另起 pi 进程冒充本会话；仅在有已验证本会话命令通道时按授权代发，否则给用户可复制步骤（`/preset use <名>`、`/preset reset` 等）。工具过滤非卸载/权限，技能目录非权限，MCP 不管连接。

## 确认结果
- 采用后核对返回通知，或请用户运行 `/preset status`（必要时 `/preset show <新名>`）并贴回结果；未见成功反馈前不声称已生效，失败时如实转述并给出回退方式。
