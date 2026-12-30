![Preset](docs/images/preset.svg)

# pi-preset

[简体中文](README.md) · [English](README.en.md) · [日本語](README.ja.md) · [Español](README.es.md)

**给每个 pi 会话选一套工具。**

一个窗口在改代码，另一个窗口只想读懂它。输入 `/preset`，给第二个窗口换个工作模式，第一个窗口照常工作。

一个模式可以选工具、筛选展示给模型的技能，再加一段提示词。切换只影响当前会话。重新打开会话时，pi-preset 会沿当前分支找回你的选择。

## 第一次用，试试「读代码」

1. 把发布包 `pi-preset.tar.gz` 解压到 `~/.pi/agent/extensions/pi-preset/`，确认该目录下直接能看到 `index.ts`（不要再多套一层目录）。如果装过旧版 `context-budget`，先把旧扩展移到 `extensions` 目录外，避免两个 `/preset` 同时加载。旧配置可以留着。
2. 在 `~/.pi/agent/pi-preset.json` 里加一个模式。如果文件已存在，只把 `review` 这一项合进原来的 `presets`，别覆盖其他设置。

```json
{
  "presets": {
    "review": {
      "description": "读代码，解释它是怎么工作的",
      "onlyTools": ["read"],
      "skills": [],
      "appendPrompt": "先解释代码在做什么，再指出值得留意的地方。"
    }
  }
}
```

3. 在 pi 里输入 `/reload`，再输入 `/preset`。选中 `review`，按 Enter。输入 `/preset status`，看看当前模式和工具数量。

![工作模式面板示意：方向键移动光标，Enter 应用，Esc 取消](docs/images/panel.svg)

界面目前为中文（面板标题为「工作模式」，底部提示为「↑↓ 选择 Enter 应用 Esc 取消」）。`● 当前` 标出正在用的模式，箭头指向你准备选的模式。移动光标不会切换，按 Esc 就能原样退出。

**想回到原来的状态？** 输入 `/preset reset`。它会恢复这个会话原来的工具集，也会清掉临时开关。

如果设置过 `PI_CODING_AGENT_DIR`，上面两处的 `~/.pi/agent` 都换成你设置的目录。

## 不开面板也能用

在支持 pi 命令的客户端里，逐行试试：

```text
/preset list
/preset show review
/preset use review
/preset status
/preset reset
```

想临时少用一个工具，输入 `/preset disable bash`。要加回来，用 `/preset enable bash`。**临时开关会跟着当前会话走**，切到 `default` 也会保留。想彻底撤销，请用 `reset`。

切换不会改共享配置。只有打算把调整留给其他会话复用时，才用 `/preset save 新名字`。保存前先用 `list` 看一眼，避免覆盖同名预设。

接入 JSONL-RPC 时，请读取 `type` 为 `extension_ui_request`、`method` 为 `notify` 的消息中的 `notifyType` 和 `message`。请求返回 `success: true` 只说明 pi 处理了命令，保存失败也可能收到这个响应。

## 从两个模板开始

刚装好只看到 `default`？这是正常的。下面两个模板随项目提供，按需把它们的 `presets` 条目加到配置里即可。

| 模板 | 适合做什么 |
| --- | --- |
| [zero](skills/pi-preset/zero.json) | 从空工具列表和空技能目录开始，适合只讨论你贴进来的内容。 |
| [minimal](skills/pi-preset/minimal.json) | 保留基础读写、编辑和终端工具。装有对应扩展时，也可用后台任务和 `recall`。 |

两个模板都不追加提示词。要准确体验模板本身，先 `/preset reset`，再 `/preset use zero` 或 `/preset use minimal`。

想让 pi 帮你设计一个？把整个 [pi-preset 技能目录](skills/pi-preset/) 复制到 `~/.pi/agent/skills/pi-preset/`，在 `default` 下 `/reload`，然后试着说：

> 从 minimal 开始，帮我配一个适合审阅代码的模式。先告诉我会留下哪些工具，不要写入配置。

## 自己改一个模式

复制上面的 `review`，换个名字，按任务调整 `onlyTools`。省略 `skills` 会保留原来的技能目录，写成 `[]` 才会清空。若希望按扩展或 MCP 工具组来选，先去掉 `onlyTools`，再用 `extensions` 和 `mcp`。

这里的开关决定模型能看到哪些工具和技能，**不是安全沙箱**。扩展的事件监听器仍可能运行，MCP 服务不会因此断开，技能文件也仍在磁盘上。

二次开发文档为中文。

[二次开发指南](docs/develop.md) · [配置与命令参考](docs/contract.md) · [Apache-2.0](LICENSE)
