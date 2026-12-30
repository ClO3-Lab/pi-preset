![Preset](docs/images/preset.svg)

# pi-preset

[简体中文](README.md) · [English](README.en.md) · [日本語](README.ja.md) · [Español](README.es.md)

**Choose a toolset for each pi session.**

One window is editing code while another is just for understanding it. Type `/preset` to switch the second window to a different work mode; the first window keeps working as before.

A mode can select tools, filter the skills shown to the model, and append a prompt. Switching affects only the current session. When you reopen a session, pi-preset recovers your choice along the current branch.

## First try: a “code reading” mode

1. Extract the release package `pi-preset.tar.gz` into `~/.pi/agent/extensions/pi-preset/`, and make sure `index.ts` is directly inside that directory (not inside an extra nested folder). If you installed the older `context-budget` extension, move it outside the `extensions` directory first so two `/preset` commands are not loaded at once. You can keep its old config file.
2. Add a mode to `~/.pi/agent/pi-preset.json`. If the file already exists, merge only the `review` entry into your existing `presets` object—do not overwrite your other settings.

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

3. In pi, type `/reload`, then `/preset`. Select `review` and press Enter. Type `/preset status` to check the current mode and number of active tools.

![Work mode panel preview: arrow keys move the cursor, Enter applies, Esc cancels](docs/images/panel.svg)

The interface and notifications are currently in Chinese: the panel title `工作模式` means “Work mode,” and `（当前）` in command output means “(current).” `● 当前` marks the active mode, and the arrow points to the mode you are about to select. Moving the cursor does not switch modes; press Esc to leave unchanged (`Ctrl+C` also cancels).

**Want to go back to how things were?** Type `/preset reset`. It restores this session’s original tool baseline and clears the temporary toggles.

If you set `PI_CODING_AGENT_DIR`, replace `~/.pi/agent` in the paths above with your configured directory. This also applies to `~/.pi/agent/skills/` below.

## Use it without the panel

In any client that supports pi commands, try these line by line:

```text
/preset list
/preset show review
/preset use review
/preset status
/preset reset
```

To temporarily remove a tool, type `/preset disable bash`. To add it back, use `/preset enable bash`. **Temporary toggles stay with the current session**, so they remain even when you switch to `default`. Use `reset` to undo them completely.

Switching modes never changes the shared configuration file. Use `/preset save 新名字` only when you want to keep the adjustments for other sessions (replace `新名字` with your new preset name, or omit it to reuse the current non-`default` preset name). Run `list` first to avoid overwriting a preset with the same name.

For JSONL-RPC integration, read `notifyType` and `message` from messages whose `type` is `extension_ui_request` and `method` is `notify`. A `success: true` response only means pi handled the command; you can still receive that response when a save fails, so check the notification level and text too.

## Start from two templates

Only seeing `default` right after installation is normal. Two templates ship with the project; merge the `presets` entries you want from them into your config.

| Template | Best for |
| --- | --- |
| [zero](skills/pi-preset/zero.json) | Starting with an empty tool list and an empty skill catalog, useful when you only want to discuss content you paste in. |
| [minimal](skills/pi-preset/minimal.json) | Keeping basic read/write, edit, and terminal tools. Background tasks and `recall` also become available when their extensions are installed. Its skill catalog is empty. |

Neither template appends a prompt. To experience a template exactly as defined, run `/preset reset` first, then `/preset use zero` or `/preset use minimal` (this also clears any leftover temporary toggles).

Want pi to design one for you? Copy the entire [pi-preset skill directory](skills/pi-preset/) to `~/.pi/agent/skills/pi-preset/`, run `/reload` while on `default`, and then try saying:

> Starting from minimal, help me design a mode for code review. First tell me which tools will remain—do not write anything to the config.

## Customize a mode yourself

Copy `review` above, give it a new name, and adjust `onlyTools` for the task. Omitting `skills` keeps the full skill catalog; only `[]` clears it. To select tools by extension or MCP tool group instead, remove `onlyTools` first and then use `extensions` and `mcp`.

These switches control which tools and skills the model can see; they are **not a security sandbox**. Extension event listeners can still run, MCP servers do not disconnect, and skill files remain on disk.

The developer documentation is written in Chinese.

[Developer guide](docs/develop.md) · [Configuration and command reference](docs/contract.md) · [Apache-2.0](LICENSE)
