/**
 * 共享纯函数：解析配置、判定来源、选择工具/技能与追加提示。
 * 不读写文件、不读环境变量、不调 pi API、不修改入参。
 */

export const DEFAULT_PRESET_NAME = "default";
export const CONFIG_FILE_NAME = "pi-preset.json";
export const SESSION_ENTRY_TYPE = "pi-preset";

export interface PresetDef {
  description?: string;
  extensions?: string[];
  mcp?: string[];
  exclude?: string[];
  /** 可选严格工具白名单：数组时替代来源/原生默认基底；空数组清空全部预设工具。 */
  onlyTools?: string[];
  skills?: string[];
  appendPrompt?: string;
}

export interface PresetConfig {
  startup?: string;
  presets: Record<string, PresetDef>;
}

export interface ToolLike {
  name: string;
  exposure?: string;
  sourceInfo?: {
    path?: string;
    source?: string;
    scope?: string;
    origin?: string;
    baseDir?: string;
  };
  namespace?: { name: string; aliases?: readonly string[] };
}

const MCP_RESOURCE_TOOLS = new Set([
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
]);

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string" || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

/** 宽容规范化单个预设项：非法字段丢弃，未知字段忽略，不改入参。 */
export function normalizePresetDef(raw: unknown): PresetDef | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const x = raw as Record<string, unknown>;
  const out: PresetDef = {};
  if (typeof x.description === "string") out.description = x.description;
  if (typeof x.appendPrompt === "string") out.appendPrompt = x.appendPrompt;
  const extensions = stringArray(x.extensions);
  if (extensions) out.extensions = extensions;
  const mcp = stringArray(x.mcp);
  if (mcp) out.mcp = mcp;
  const exclude = stringArray(x.exclude);
  if (exclude) out.exclude = exclude;
  const onlyTools = stringArray(x.onlyTools);
  if (onlyTools) out.onlyTools = onlyTools;
  const skills = stringArray(x.skills);
  if (skills) out.skills = skills;
  return out;
}

function normalizePresetConfig(raw: unknown): PresetConfig {
  const x = raw as Record<string, unknown>;
  const config: PresetConfig = { presets: {} };
  if (typeof x.startup === "string") config.startup = x.startup;
  if (x.presets && typeof x.presets === "object" && !Array.isArray(x.presets)) {
    for (const [name, def] of Object.entries(x.presets as Record<string, unknown>)) {
      const normalized = normalizePresetDef(def);
      if (!normalized) continue;
      Object.defineProperty(config.presets, name, {
        value: normalized,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return config;
}

/** 扫描 JSON 文本中的重复对象键；JSON.parse 会静默后者覆盖前者。 */
function hasDuplicateJsonKeys(text: string): boolean {
  let i = 0;
  const skipWs = () => {
    while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) i++;
  };
  const readString = (): string => {
    const start = i;
    i++;
    while (i < text.length) {
      const ch = text[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      i++;
      if (ch === '"') break;
    }
    return JSON.parse(text.slice(start, i)) as string;
  };
  let duplicate = false;
  const parseValue = (): void => {
    skipWs();
    const ch = text[i];
    if (ch === "{") {
      i++;
      const keys = new Set<string>();
      skipWs();
      if (text[i] === "}") {
        i++;
        return;
      }
      while (i < text.length) {
        skipWs();
        if (text[i] !== '"') {
          i++;
          return;
        }
        const key = readString();
        if (keys.has(key)) duplicate = true;
        else keys.add(key);
        skipWs();
        if (text[i] !== ":") return;
        i++;
        parseValue();
        skipWs();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "}") {
          i++;
          return;
        }
        return;
      }
      return;
    }
    if (ch === "[") {
      i++;
      skipWs();
      if (text[i] === "]") {
        i++;
        return;
      }
      while (i < text.length) {
        parseValue();
        skipWs();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "]") {
          i++;
          return;
        }
        return;
      }
      return;
    }
    if (ch === '"') {
      readString();
      return;
    }
    // 数字、true/false/null：读到分隔符为止
    while (i < text.length && !/[\s,\]}]/.test(text[i])) i++;
  };
  parseValue();
  return duplicate;
}

export function parsePresetConfig(text: string | null): { config: PresetConfig; corrupt: boolean } {
  if (text === null) return { config: { presets: {} }, corrupt: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { config: { presets: {} }, corrupt: true };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { config: { presets: {} }, corrupt: true };
  }
  if (hasDuplicateJsonKeys(text)) {
    return { config: { presets: {} }, corrupt: true };
  }
  return { config: normalizePresetConfig(parsed), corrupt: false };
}

export function isFreshSession(
  entries: ReadonlyArray<{ type: string; customType?: string }>,
): boolean {
  for (const entry of entries) {
    if (entry.type === "message") return false;
    if (entry.customType === SESSION_ENTRY_TYPE) return false;
  }
  return true;
}

function pathSegment(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const parts = value.split(/[\\/]+/).filter(Boolean);
  const last = parts[parts.length - 1];
  if (!last || (last.startsWith("<") && last.endsWith(">"))) return undefined;
  return last;
}

function parentDirSegment(path: string | undefined): string | undefined {
  if (typeof path !== "string" || path.length === 0) return undefined;
  const parts = path.split(/[\\/]+/).filter(Boolean);
  if (parts.length < 2) return undefined;
  const parent = parts[parts.length - 2];
  if (!parent || (parent.startsWith("<") && parent.endsWith(">"))) return undefined;
  return parent;
}

export function mcpGroupIds(tool: ToolLike): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const add = (value: string | undefined) => {
    if (!value || seen.has(value)) return;
    seen.add(value);
    ids.push(value);
  };
  const nsName = tool?.namespace?.name;
  if (typeof nsName === "string" && nsName.startsWith("mcp__")) {
    add(nsName.slice("mcp__".length));
  }
  const aliases = tool?.namespace?.aliases;
  if (Array.isArray(aliases)) {
    for (const alias of aliases) {
      if (typeof alias === "string") add(alias);
    }
  }
  const name = tool?.name;
  if (typeof name === "string") {
    const match = /^mcp__(.+?)__/.exec(name);
    if (match) add(match[1]);
  }
  return ids;
}

export function toolExtensionSource(tool: ToolLike): string | undefined {
  if (!tool) return undefined;
  if (MCP_RESOURCE_TOOLS.has(tool.name)) return undefined;
  if (typeof tool.name === "string" && tool.name.startsWith("mcp__")) return undefined;
  if (mcpGroupIds(tool).length > 0) return undefined;

  const info = tool.sourceInfo;
  if (!info) return undefined;
  if (info.source === "builtin" || (typeof info.path === "string" && info.path.startsWith("builtin:"))) {
    return "builtin";
  }
  const fromBase = pathSegment(info.baseDir);
  if (fromBase) return fromBase;
  const fromPath = parentDirSegment(info.path);
  if (fromPath) return fromPath;
  if (typeof info.source === "string" && info.source !== "unknown") return info.source;
  return undefined;
}

function isUnknownTool(tool: ToolLike): boolean {
  return toolExtensionSource(tool) === undefined && mcpGroupIds(tool).length === 0;
}

export function selectTargetTools(args: {
  preset: PresetDef | undefined;
  allTools: ToolLike[];
  currentActive: readonly string[];
  baselineTools: readonly string[];
  /** 不可由预设白名单复活的名字（如宿主 settings.defaultTools 中 -name 显式禁用项）。 */
  forbiddenTools?: readonly string[];
}): string[] | null {
  const { preset, allTools, currentActive, baselineTools } = args;
  if (!preset) return null;

  const exclude = new Set(preset.exclude ?? []);
  const extensions = new Set(preset.extensions ?? []);
  const mcpGroups = new Set(preset.mcp ?? []);
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (name: string | undefined) => {
    if (typeof name !== "string" || !name || seen.has(name) || exclude.has(name)) return;
    seen.add(name);
    out.push(name);
  };

  // 严格白名单模式：onlyTools 为数组时（含空数组）只取其中已注册非 hidden 且非宿主禁止的名字，
  // 忽略原生默认基底、extensions、mcp 与当前激活的未知工具；缺省则走下方原逻辑。
  if (Array.isArray(preset.onlyTools)) {
    const activatable = new Set(allTools.filter((t) => t.exposure !== "hidden").map((t) => t.name));
    const forbidden = new Set(args.forbiddenTools ?? []);
    for (const name of preset.onlyTools) {
      if (activatable.has(name) && !forbidden.has(name)) add(name);
    }
    return out;
  }

  for (const name of baselineTools) add(name);

  if (extensions.size > 0) {
    for (const tool of allTools) {
      if (tool.exposure === "hidden") continue;
      const source = toolExtensionSource(tool);
      if (source !== undefined && extensions.has(source)) add(tool.name);
    }
  }

  if (mcpGroups.size > 0) {
    for (const tool of allTools) {
      if (tool.exposure === "hidden") continue;
      if (mcpGroupIds(tool).some((id) => mcpGroups.has(id))) add(tool.name);
    }
  }

  for (const name of currentActive) {
    const matches = allTools.filter((tool) => tool.name === name);
    if (matches.length === 0 || matches.some(isUnknownTool)) add(name);
  }

  return out;
}

export function filterSkills<T extends { name: string }>(
  skills: readonly T[],
  preset: PresetDef | undefined,
): T[] {
  if (Array.isArray(preset?.skills)) {
    const allow = new Set(preset.skills);
    return skills.filter((skill) => allow.has(skill.name));
  }
  return [...skills];
}

export function appendPromptOnce(currentAppend: string, extra: string | undefined): string {
  if (!extra) return currentAppend;
  if (!currentAppend) return extra;
  if (currentAppend === extra) return currentAppend;
  if (
    currentAppend.startsWith(`${extra}\n\n`) ||
    currentAppend.endsWith(`\n\n${extra}`) ||
    currentAppend.includes(`\n\n${extra}\n\n`)
  ) {
    return currentAppend;
  }
  return `${currentAppend}\n\n${extra}`;
}
