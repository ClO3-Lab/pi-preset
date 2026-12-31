/** 扩展入口：会话状态、恢复、无头/TUI 命令与工具/技能/提示接线。 */
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  CONFIG_FILE_NAME,
  DEFAULT_PRESET_NAME,
  SESSION_ENTRY_TYPE,
  appendPromptOnce,
  filterSkills,
  isFreshSession,
  mcpGroupIds,
  selectTargetTools,
  toolExtensionSource,
  type PresetConfig,
  type PresetDef,
} from "../core/preset-core.ts";
import { loadPresetConfig, updatePresetConfig } from "../core/preset-store.ts";
import { openPresetPanel } from "../ui/panel.ts";

type NotifyLevel = "info" | "warning" | "error";

const PI_DEFAULT_TOOL_NAMES = ["read", "bash", "edit", "write"];

/** 对齐 pi 1.10.0 resolveDefaultTools：纯名列表替换默认表，+name/-name 修饰符按序叠加。 */
function resolveDefaultToolSetting(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [...PI_DEFAULT_TOOL_NAMES];
  const entries = raw.filter((n): n is string => typeof n === "string");
  const plain = entries.filter((n) => !n.startsWith("+") && !n.startsWith("-"));
  const out = plain.length > 0 || entries.length === 0 ? [...plain] : [...PI_DEFAULT_TOOL_NAMES];
  for (const entry of entries) {
    if (!entry.startsWith("+") && !entry.startsWith("-")) continue;
    const name = entry.slice(1);
    const index = out.indexOf(name);
    if (entry.startsWith("+") && index === -1 && name) out.push(name);
    else if (entry.startsWith("-") && index !== -1) out.splice(index, 1);
  }
  return [...new Set(out)];
}

interface SessionPresetState {
  preset: string;
  enable: string[];
  disable: string[];
  baseline?: string[];
}

/** 面板第四参数 descriptions：只映射真实存在的 description 字段，无描述则不编造（返回 undefined）。 */
export function buildPresetDescriptions(
  presets: Record<string, PresetDef> | undefined,
  names: readonly string[],
): ReadonlyMap<string, string> | undefined {
  const map = new Map<string, string>();
  for (const name of names) {
    const desc = presets?.[name]?.description;
    if (typeof desc === "string" && desc.trim().length > 0) map.set(name, desc);
  }
  return map.size > 0 ? map : undefined;
}

const RESERVED_COMMANDS = new Set([
  "use",
  "list",
  "status",
  "show",
  "reset",
  "enable",
  "disable",
  "save",
]);

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item): item is string => typeof item === "string" && item.length > 0))];
}

function sameMembers(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(b);
  return a.every((item) => set.has(item));
}

function configFilePath(): string {
  const dir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  return join(dir, CONFIG_FILE_NAME);
}

export default function (pi: ExtensionAPI) {
  // 全部状态都放在扩展实例闭包内：不同会话实例即使同 cwd/agentDir 也互不共享。
  let currentPreset: string = DEFAULT_PRESET_NAME;
  let sessionEnable: string[] = [];
  let sessionDisable: string[] = [];
  let baselineTools: string[] = [];
  let nativeBaselineTools: string[] = [];
  let initialized = false;
  let corrupt = false;
  let cachedConfig: PresetConfig = { presets: {} };

  function readConfig(): PresetConfig {
    const loaded = loadPresetConfig(configFilePath());
    corrupt = loaded.corrupt;
    cachedConfig = loaded.corrupt ? loaded.config : {
      ...loaded.config,
      presets: {
        zero: { description: "不提供工具和技能目录", onlyTools: [], skills: [] },
        minimal: { description: "仅保留 pi 原生的四个工具，不含技能和 MCP 工具", onlyTools: [...PI_DEFAULT_TOOL_NAMES], skills: [] },
        ...loaded.config.presets,
      },
    };
    return cachedConfig;
  }

  function availablePresetNames(config = cachedConfig): string[] {
    const rest = Object.keys(config.presets ?? {}).filter((name) => name !== DEFAULT_PRESET_NAME);
    return [DEFAULT_PRESET_NAME, ...rest];
  }

  function presetDef(name = currentPreset): PresetDef | undefined {
    if (name === DEFAULT_PRESET_NAME || corrupt) return undefined;
    const presets = cachedConfig.presets ?? {};
    return Object.hasOwn(presets, name) ? presets[name] : undefined;
  }

  /** 宿主显式禁用（settings.defaultTools 中 -name 修饰符）的工具集：恢复基准时绝不将其复活。 */
  function hostExplicitlyDisabledTools(): Set<string> {
    const out = new Set<string>();
    try {
      const settings = pi.getSettings() as { defaultTools?: unknown } | undefined;
      if (Array.isArray(settings?.defaultTools)) {
        for (const entry of settings.defaultTools) {
          if (typeof entry === "string" && entry.startsWith("-") && entry.length > 1) out.add(entry.slice(1));
        }
      }
    } catch {
      // 宿主不支持 getSettings 时由已注册非隐藏工具过滤兜底
    }
    return out;
  }

  /** 清洗基准快照：去重、仅保留当前已注册非隐藏且未被宿主显式禁用的工具，避免移除/禁用后复活。 */
  function sanitizeBaselineTools(names: readonly string[]): string[] {
    const enabled = new Set(pi.getAllTools().filter((t) => t.exposure !== "hidden").map((t) => t.name));
    const hostDisabled = hostExplicitlyDisabledTools();
    return stringList(names).filter((n) => enabled.has(n) && !hostDisabled.has(n));
  }

  function appendSessionEntry(): void {
    // 会话基准随 Session 分支条目记录（不写共享配置文件），供跨进程重开重建同一基准。
    const data: Record<string, unknown> = { version: 1, preset: currentPreset, baseline: [...baselineTools] };
    if (sessionEnable.length > 0) data.enable = [...sessionEnable];
    if (sessionDisable.length > 0) data.disable = [...sessionDisable];
    pi.appendEntry(SESSION_ENTRY_TYPE, data);
  }

  /** 宿主真实默认工具集（解析 defaultTools 修饰符，且仅取已注册非隐藏工具，不越过宿主工具注册限制）。 */
  function computeHostDefaultTools(allTools: Array<{ name: string; exposure?: string; sourceInfo?: any }>, initialActive: readonly string[]): string[] {
    const registered = new Set(allTools.filter((t) => t.exposure !== "hidden").map((t) => t.name));
    try {
      const settings = pi.getSettings() as { defaultTools?: unknown } | undefined;
      return resolveDefaultToolSetting(settings?.defaultTools).filter((name) => registered.has(name));
    } catch {
      // 特殊宿主不支持 getSettings 时回退到 builtin 来源过滤。
      return initialActive.filter((name) => {
        const tool = allTools.find((t) => t.name === name);
        return !!tool && toolExtensionSource(tool) === "builtin" && mcpGroupIds(tool).length === 0;
      });
    }
  }

  /** 计算当前预设叠加会话 enable/disable 后的绝对目标集（保持顺序、无重复）。 */
  function targetTools(): string[] {
    const allTools = pi.getAllTools();
    const def = presetDef();
    const hostDisabled = hostExplicitlyDisabledTools();
    const base =
      def === undefined
        ? [...baselineTools]
        : selectTargetTools({
            preset: def,
            allTools,
            currentActive: pi.getActiveTools(),
            baselineTools: nativeBaselineTools,
            forbiddenTools: [...hostDisabled],
          }) ?? [...nativeBaselineTools];

    const disabled = new Set(sessionDisable);
    const enabledTools = new Set(
      allTools.filter((t) => t.exposure !== "hidden").map((t) => t.name),
    );
    const out: string[] = [];
    const seen = new Set<string>();
    const add = (name: string) => {
      if (!name || disabled.has(name) || seen.has(name) || !enabledTools.has(name)) return;
      seen.add(name);
      out.push(name);
    };
    for (const name of base) add(name);
    // 会话临时 enable 优先级高于预设 exclude/onlyTools，但同样不复活宿主 -name 显式禁止的工具。
    for (const name of sessionEnable) {
      if (!hostDisabled.has(name)) add(name);
    }
    return out;
  }

  /** 幂等应用：目标集与当前激活集相同时不调用 setActiveTools。 */
  function applyTools(): void {
    const next = targetTools();
    if (!sameMembers(pi.getActiveTools(), next)) pi.setActiveTools(next);
  }

  function readBranchState(entries: ReadonlyArray<any>): SessionPresetState | undefined {
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (!entry || entry.type !== "custom" || entry.customType !== SESSION_ENTRY_TYPE) continue;
      const data = entry.data;
      if (!data || typeof data !== "object" || typeof data.preset !== "string") continue;
      const disable = stringList(data.disable);
      const disabledSet = new Set(disable);
      return {
        preset: data.preset,
        enable: stringList(data.enable).filter((name) => !disabledSet.has(name)),
        disable,
        baseline: Array.isArray(data.baseline) ? stringList(data.baseline) : undefined,
      };
    }
    return undefined;
  }

  /** 分支上最近一次记录的会话基准快照（跳过没有 baseline 字段的旧格式条目；无则 undefined）。 */
  function readBranchBaseline(entries: ReadonlyArray<any>): string[] | undefined {
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (!entry || entry.type !== "custom" || entry.customType !== SESSION_ENTRY_TYPE) continue;
      if (entry.data && Array.isArray(entry.data.baseline)) return stringList(entry.data.baseline);
    }
    return undefined;
  }

  function applyBranchRestore(state: SessionPresetState | undefined, onTree: boolean): void {
    sessionEnable = state ? [...state.enable] : [];
    sessionDisable = state ? [...state.disable] : [];
    if (state?.baseline !== undefined) baselineTools = sanitizeBaselineTools(state.baseline);
    const requested = state?.preset ?? DEFAULT_PRESET_NAME;
    currentPreset =
      requested === DEFAULT_PRESET_NAME || (!corrupt && Object.hasOwn(cachedConfig.presets, requested))
        ? requested
        : DEFAULT_PRESET_NAME;

    if (currentPreset === DEFAULT_PRESET_NAME && sessionEnable.length === 0 && sessionDisable.length === 0) {
      // 非新会话 session_start 落在完全无 pi-preset 记录的分支时不干预工具；
      // 有明确 default/reset 记录或 session_tree 分支切换时按会话基准幂等恢复（卸下其他分支残留工具）。
      if (onTree || state !== undefined) applyTools();
      return;
    }
    applyTools();
  }

  function statusText(): string {
    const def = presetDef();
    const detail = currentPreset === DEFAULT_PRESET_NAME || !def ? "不干预" : JSON.stringify(def);
    const broken = corrupt ? " · 配置文件损坏，已按 default 处理" : "";
    return `当前预设：${currentPreset} · ${pi.getActiveTools().length} 个激活工具 · ${detail}${broken}`;
  }

  function showPreset(ctx: ExtensionContext, name: string): void {
    const config = readConfig();
    if (name !== DEFAULT_PRESET_NAME && (corrupt || !Object.hasOwn(config.presets, name))) {
      ctx.ui.notify(`预设不存在：${name}${corrupt ? "（配置文件损坏）" : ""}`, "warning");
      return;
    }
    if (name === DEFAULT_PRESET_NAME) {
      ctx.ui.notify("预设 default：不干预原生工具、技能与系统提示。", "info");
      return;
    }
    const def = config.presets[name];
    ctx.ui.notify(`预设 ${name}：${JSON.stringify(def)}`, "info");
  }

  /** 会话内切换预设的唯一入口（命令、具名别名、TUI 面板共用），绝不写盘。 */
  function usePreset(name: string, ctx: ExtensionContext): boolean {
    const config = readConfig();
    if (name !== DEFAULT_PRESET_NAME && (corrupt || !Object.hasOwn(config.presets, name))) {
      ctx.ui.notify(`无法切换，预设不存在：${name}${corrupt ? "（配置文件损坏）" : ""}`, "warning");
      return false;
    }

    const wasNonDefault = currentPreset !== DEFAULT_PRESET_NAME;
    currentPreset = name;
    if (name === DEFAULT_PRESET_NAME) {
      // 切回 default 恢复会话基准并保留临时开关；若原本就是纯 default 则不干预。
      if (wasNonDefault || sessionEnable.length > 0 || sessionDisable.length > 0) applyTools();
    } else {
      applyTools();
    }
    appendSessionEntry();
    ctx.ui.notify(`已切换预设 ${name}（仅本会话生效，未写盘）`, "info");
    return true;
  }

  function resetSession(ctx: ExtensionContext): void {
    currentPreset = DEFAULT_PRESET_NAME;
    sessionEnable = [];
    sessionDisable = [];
    applyTools();
    appendSessionEntry();
    ctx.ui.notify("已重置为 default，恢复会话基准工具并清空临时开关（仅本会话，未写盘）", "info");
  }

  function adjustTool(kind: "enable" | "disable", rawName: string, ctx: ExtensionContext): void {
    const name = rawName.trim();
    const registered = pi.getAllTools().some((t) => t.name === name);
    if (!name || !registered) {
      ctx.ui.notify(
        name ? `工具未注册：${name}` : `用法：/preset ${kind} <tool>`,
        "warning",
      );
      return;
    }
    if (kind === "enable") {
      sessionEnable = [...new Set([...sessionEnable, name])];
      sessionDisable = sessionDisable.filter((item) => item !== name);
    } else {
      sessionDisable = [...new Set([...sessionDisable, name])];
      sessionEnable = sessionEnable.filter((item) => item !== name);
    }
    applyTools();
    appendSessionEntry();
    ctx.ui.notify(`已在本会话${kind === "enable" ? "启用" : "禁用"}工具 ${name}（未写盘）`, "info");
  }

  /** 把当前预设与临时 enable/disable 整理为可落盘的 PresetDef。 */
  function effectivePresetDef(): PresetDef {
    const base = presetDef();
    const out: PresetDef = base ? structuredClone(base) : {};
    const allTools = pi.getAllTools();

    const exclude = new Set(out.exclude ?? []);
    for (const name of sessionDisable) exclude.add(name);
    for (const name of sessionEnable) exclude.delete(name);
    if (out.exclude !== undefined || exclude.size > 0) out.exclude = [...exclude];

    // 白名单模式直接把会话 enable/disable 整理进 onlyTools 与 exclude，保留 6/7 字段语义且新会话一致。
    if (Array.isArray(out.onlyTools)) {
      const disabledSet = new Set(sessionDisable);
      out.onlyTools = [
        ...new Set([
          ...out.onlyTools.filter((n) => !disabledSet.has(n) && !exclude.has(n)),
          ...sessionEnable.filter((n) => !disabledSet.has(n)),
        ]),
      ];
      return out;
    }

    const extensions = new Set(out.extensions ?? []);
    const mcp = new Set(out.mcp ?? []);
    const covered = new Set(
      selectTargetTools({
        preset: { ...out, exclude: [...exclude] },
        allTools,
        currentActive: [],
        baselineTools: nativeBaselineTools,
      }) ?? nativeBaselineTools,
    );
    for (const name of sessionEnable) {
      if (covered.has(name)) continue;
      for (const tool of allTools.filter((t) => t.name === name)) {
        const source = toolExtensionSource(tool);
        if (source && source !== "builtin") extensions.add(source);
        for (const group of mcpGroupIds(tool)) mcp.add(group);
      }
    }
    if (out.extensions !== undefined || extensions.size > 0) out.extensions = [...extensions];
    if (out.mcp !== undefined || mcp.size > 0) out.mcp = [...mcp];
    return out;
  }

  function saveSessionPreset(rawName: string, ctx: ExtensionContext): void {
    const explicit = rawName.trim();
    const targetName = explicit || (currentPreset !== DEFAULT_PRESET_NAME ? currentPreset : "");
    if (!targetName) {
      ctx.ui.notify("当前为 default，拒绝无参保存；请先 /preset use <name> 或指定 /preset save <name>", "warning");
      return;
    }

    try {
      const path = configFilePath();
      const loaded = loadPresetConfig(path);
      // 坏 JSON 文件原样保留（锁内还会再校验一次）；非普通文件（如目录）交给写盘抛错走 error 反馈。
      if (loaded.corrupt && existsSync(path) && statSync(path).isFile()) {
        ctx.ui.notify("配置文件损坏，未覆盖原文件；未执行保存", "warning");
        return;
      }
      const def = effectivePresetDef();
      // 跨进程锁内重读最新磁盘配置再合并当前预设，避免并发保存互相覆盖。
      updatePresetConfig(path, (current) => ({
        ...(current.startup !== undefined ? { startup: current.startup } : {}),
        presets: {
          ...current.presets,
          [targetName]: def,
        },
      }));
      // 保存成功仅落盘，不改变会话当前预设名或临时开关状态。
      ctx.ui.notify(`已保存预设 ${targetName} 到全局 pi-preset.json（未写 active）`, "info");
    } catch (error) {
      ctx.ui.notify(`保存预设 ${targetName} 失败：${(error as Error)?.message ?? String(error)}`, "error");
    }
  }

  pi.on("session_start", async (event, ctx) => {
    const branch = ctx.sessionManager.getBranch();
    const isNewSession =
      event.reason === "new" || (event.reason === "startup" && isFreshSession(branch));

    if (!initialized || event.reason === "new") {
      const allTools = pi.getAllTools();
      const activeAtStart = [...pi.getActiveTools()];
      if (isNewSession) {
        // 全新会话：pi.getActiveTools() 是未被预设过滤的会话初始快照（含宿主自动激活工具），清洗后作会话基准。
        baselineTools = sanitizeBaselineTools(activeAtStart);
        nativeBaselineTools = computeHostDefaultTools(allTools, activeAtStart).filter((n) => baselineTools.includes(n));
      } else {
        // 非新会话首次启动（resume/--continue/fork 等）：优先取分支上记录的会话基准快照（保证跨进程重开与进程内一致）；
        // 纯旧格式记录无快照时回退宿主真实 defaultTools（含修饰符），不拿已被预设过滤的 transcript 激活集当基准。
        const recordedBaseline = readBranchBaseline(branch);
        baselineTools = recordedBaseline !== undefined
          ? sanitizeBaselineTools(recordedBaseline)
          : computeHostDefaultTools(allTools, activeAtStart);
        nativeBaselineTools = computeHostDefaultTools(allTools, activeAtStart);
      }
      initialized = true;
    }
    sessionEnable = [];
    sessionDisable = [];
    currentPreset = DEFAULT_PRESET_NAME;

    const branchState = readBranchState(branch);
    const config = readConfig();

    if (isNewSession) {
      if (corrupt) {
        ctx.ui.notify("配置文件损坏，已回退 default（不干预工具、技能与提示）", "warning");
        return;
      }
      const startup = config.startup;
      if (typeof startup === "string" && startup !== DEFAULT_PRESET_NAME) {
        if (Object.hasOwn(config.presets, startup)) {
          currentPreset = startup;
          applyTools();
          appendSessionEntry();
          ctx.ui.notify(`已应用新会话启动预设 ${startup}（仅本会话）`, "info");
        } else {
          ctx.ui.notify(`startup 指向的预设不存在：${startup}，已回退 default`, "warning");
        }
      }
      return;
    }

    // resume / fork / reload / 非全新 startup：只按分支记录恢复，绝不套用 startup 或全局 active。
    if (corrupt) {
      ctx.ui.notify("配置文件损坏，分支状态回退 default（不干预工具）", "warning");
      currentPreset = DEFAULT_PRESET_NAME;
      return;
    }
    applyBranchRestore(branchState, false);
  });

  pi.on("session_tree", async (event, ctx) => {
    readConfig();
    const entries =
      event.newLeafId === null
        ? ctx.sessionManager.getBranch()
        : ctx.sessionManager.getBranch(event.newLeafId);
    applyBranchRestore(readBranchState(entries), true);
  });

  pi.on("before_agent_start", async (event) => {
    // 重入时保持会话目标集（含临时 enable/disable），幂等不重复 setActiveTools。
    applyTools();
    const def = presetDef();
    if (def === undefined) return undefined; // default 不干预技能与提示，也不返回 systemPrompt

    const options = event.systemPromptOptions;
    if (Array.isArray(def.skills)) {
      options.skills = filterSkills(options.skills ?? [], def);
    }
    if (typeof def.appendPrompt === "string" && def.appendPrompt.length > 0) {
      options.appendSystemPrompt = appendPromptOnce(options.appendSystemPrompt ?? "", def.appendPrompt);
    }
    return undefined;
  });

  pi.registerCommand("preset", {
    description: "会话内预设选择、状态查看、临时工具开关与显式保存",
    handler: async (rawArgs, ctx) => {
      const input = rawArgs.trim();
      if (!input) {
        if (ctx.mode === "tui" && ctx.hasUI) {
          const names = availablePresetNames(readConfig());
          const descriptions = buildPresetDescriptions(cachedConfig.presets, names);
          // 可选第四参数 descriptions（ui/panel.ts 支持时消费；当前版本多传参数不影响运行）。
          const openPanel = openPresetPanel as (
            ctx: ExtensionContext,
            names: string[],
            current: string,
            descriptions?: ReadonlyMap<string, string>,
          ) => Promise<string | undefined>;
          const chosen = descriptions
            ? await openPanel(ctx, names, currentPreset, descriptions)
            : await openPanel(ctx, names, currentPreset);
          if (typeof chosen === "string" && chosen.length > 0) usePreset(chosen, ctx);
          return;
        }
        ctx.ui.notify(statusText(), "info");
        return;
      }

      const [head, ...restParts] = input.split(/\s+/);
      const rest = restParts.join(" ");

      if (head === "?" || head === "status") {
        readConfig();
        ctx.ui.notify(statusText(), "info");
        return;
      }
      if (head === "list") {
        const config = readConfig();
        const names = availablePresetNames(config);
        const shown = names.map((n) => (n === currentPreset ? `${n}（当前）` : n)).join(", ");
        const broken = corrupt ? "（警告：配置文件损坏，当前回退 default）" : "";
        ctx.ui.notify(`可用预设：${shown}${broken}`, "info");
        return;
      }
      if (head === "show") {
        showPreset(ctx, rest || currentPreset);
        return;
      }
      if (head === "use") {
        if (!rest) {
          ctx.ui.notify("用法：/preset use <name>", "warning");
          return;
        }
        usePreset(rest, ctx);
        return;
      }
      if (head === "reset") {
        resetSession(ctx);
        return;
      }
      if (head === "enable" || head === "disable") {
        adjustTool(head, rest, ctx);
        return;
      }
      if (head === "save") {
        saveSessionPreset(rest, ctx);
        return;
      }

      // 旧具名别名：/preset <name>（保留子命令名已在上方优先处理）。
      if (restParts.length === 0 && !RESERVED_COMMANDS.has(head)) {
        usePreset(head, ctx);
        return;
      }
      ctx.ui.notify(`未知或非法 /preset 用法：${input}`, "warning");
    },
  });
}
