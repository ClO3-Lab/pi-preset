/**
 * 测试夹具：真实 pi 1.10.0 加载器与 SessionManager + 内存隔离的 pi API。
 * 所有文件读写只发生在测试自建的临时 agentDir / cwd 中，绝不触碰真实 ~/.pi。
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));

export interface ToolLike {
  name: string;
  description?: string;
  parameters?: unknown;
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

let cachedModules: any = null;
let cachedPiRoot: string | null = null;

export function findPiPackageRoot(): string {
  if (cachedPiRoot) return cachedPiRoot;
  const candidates: string[] = [];
  if (process.env.PI_CODING_AGENT_PKG) candidates.push(process.env.PI_CODING_AGENT_PKG);
  for (const dir of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const clean = dir.replace(/^"|"$/g, "");
    candidates.push(join(clean, "node_modules", "@earendil-works", "pi-coding-agent"));
    candidates.push(join(dirname(clean), "lib", "node_modules", "@earendil-works", "pi-coding-agent"));
  }
  candidates.push("/usr/local/lib/node_modules/@earendil-works/pi-coding-agent");
  for (const candidate of candidates) {
    const pkgPath = join(candidate, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
        if (pkg.name === "@earendil-works/pi-coding-agent") {
          cachedPiRoot = candidate;
          return candidate;
        }
      } catch {
        // 继续找下一个候选
      }
    }
  }
  throw new Error("未找到本机已安装的 @earendil-works/pi-coding-agent（测试环境前置条件失败，不应计作红测）");
}

export async function getPiModules() {
  if (cachedModules) return cachedModules;
  const root = findPiPackageRoot();
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const imp = (rel: string) => import(pathToFileURL(join(root, rel)).href);
  const [loader, bus, core, sys] = await Promise.all([
    imp("dist/core/extensions/loader.js"),
    imp("dist/core/event-bus.js"),
    imp("dist/index.js"),
    imp("dist/core/system-prompt.js"),
  ]);
  // 与 pi TUI 启动一致初始化主题；enableWatcher=false 避免测试进程残留文件监听。
  if (typeof core.initTheme === "function") core.initTheme("dark", false);
  cachedModules = {
    piPkgRoot: root,
    version: pkg.version as string,
    loadExtensions: loader.loadExtensions,
    createExtensionRuntime: loader.createExtensionRuntime,
    createEventBus: bus.createEventBus,
    SessionManager: core.SessionManager,
    normalizeBuildSystemPromptOptions: sys.normalizeBuildSystemPromptOptions,
    buildSystemPrompt: sys.buildSystemPrompt,
  };
  return cachedModules;
}

/** 环境前置自检：只有它通过后才运行红测，确保后续失败是行为断言而非环境错误。 */
export async function preflightEnvironment(): Promise<{ version: string; node: string }> {
  assert.ok(process.features.typescript, "Node 需支持原生 TypeScript 类型擦除");
  const m = await getPiModules();
  assert.equal(m.version, "1.10.0", `测试目标 pi 版本应为 1.10.0，实际 ${m.version}`);
  assert.equal(typeof m.SessionManager.inMemory, "function");
  assert.equal(typeof m.buildSystemPrompt, "function");
  return { version: m.version, node: process.version };
}

export interface EnvSandbox {
  root: string;
  agentDir: string;
  cwd: string;
  configPath: string;
  legacyConfigPath: string;
}

/** 建立隔离临时目录并绑定 PI_CODING_AGENT_DIR，测试结束后恢复并清理。 */
export function setupSandbox(t: { after: (fn: () => void) => void }, prefix = "pi-preset-test"): EnvSandbox {
  const root = mkdtempSync(join(tmpdir(), `${prefix}-`));
  const agentDir = join(root, "agent");
  const cwd = join(root, "work");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevProfileEnv = process.env.PI_CONTEXT_PROFILE;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  delete process.env.PI_CONTEXT_PROFILE;
  t.after(() => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevProfileEnv === undefined) delete process.env.PI_CONTEXT_PROFILE;
    else process.env.PI_CONTEXT_PROFILE = prevProfileEnv;
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    agentDir,
    cwd,
    configPath: join(agentDir, "pi-preset.json"),
    legacyConfigPath: join(agentDir, "context-budget.json"),
  };
}

export function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value, null, 2), "utf8");
}

const objParams = { type: "object", properties: {} };
const builtinSource = (name: string) => ({
  path: `builtin:${name}`,
  source: "builtin",
  scope: "temporary",
  origin: "top-level",
});

/** 覆盖 builtin、多个扩展、两个 MCP 组、MCP 资源工具与未知来源工具的标准夹具。 */
export function defaultToolsFixture(): ToolLike[] {
  return [
    { name: "read", description: "read", parameters: objParams, exposure: "direct", sourceInfo: builtinSource("read") },
    { name: "bash", description: "bash", parameters: objParams, exposure: "direct", sourceInfo: builtinSource("bash") },
    { name: "edit", description: "edit", parameters: objParams, exposure: "direct", sourceInfo: builtinSource("edit") },
    { name: "write", description: "write", parameters: objParams, exposure: "direct", sourceInfo: builtinSource("write") },
    { name: "grep", description: "grep", parameters: objParams, exposure: "direct", sourceInfo: builtinSource("grep") },
    {
      name: "alpha_run", description: "alpha tool", parameters: objParams, exposure: "direct",
      sourceInfo: { path: "/extensions/alpha/index.ts", baseDir: "/extensions/alpha", source: "local", scope: "user", origin: "top-level" },
    },
    {
      name: "beta_run", description: "beta tool", parameters: objParams, exposure: "direct",
      sourceInfo: { path: "/extensions/beta/index.ts", baseDir: "/extensions/beta", source: "local", scope: "user", origin: "top-level" },
    },
    {
      name: "mcp__parallel__web_search", description: "web search", parameters: objParams, exposure: "direct",
      namespace: { name: "mcp__parallel", aliases: ["parallel"] }, sourceInfo: builtinSource("mcp"),
    },
    {
      name: "mcp__parallel__web_fetch", description: "web fetch", parameters: objParams, exposure: "direct",
      namespace: { name: "mcp__parallel", aliases: ["parallel"] }, sourceInfo: builtinSource("mcp"),
    },
    {
      name: "mcp__docs__search", description: "docs search", parameters: objParams, exposure: "direct",
      namespace: { name: "mcp__docs", aliases: ["docs"] }, sourceInfo: builtinSource("mcp"),
    },
    {
      name: "list_mcp_resources", description: "mcp resources", parameters: objParams, exposure: "direct",
      sourceInfo: builtinSource("mcp"),
    },
    {
      name: "mystery_tool", description: "mystery", parameters: objParams, exposure: "direct",
      sourceInfo: { path: "", source: "unknown", scope: "temporary", origin: "top-level" },
    },
    { name: "nosource_tool", description: "no source", parameters: objParams, exposure: "direct" },
  ];
}

export function defaultSkillsFixture() {
  return [
    { name: "alpha-skill", description: "Alpha skill", filePath: "/skills/alpha-skill/SKILL.md" },
    { name: "beta-skill", description: "Beta skill", filePath: "/skills/beta-skill/SKILL.md" },
    { name: "keep-skill", description: "Keep skill", filePath: "/skills/keep-skill/SKILL.md" },
  ];
}

export interface NoticeRec {
  message: string;
  type: string;
}

export interface SessionInstanceOptions {
  cwd: string;
  allTools?: ToolLike[];
  activeTools?: string[];
  skills?: Array<{ name: string; description: string; filePath: string }>;
  mcpServers?: Array<{ name: string; config: unknown }>;
  mode?: "tui" | "rpc" | "json" | "print";
  hasUI?: boolean;
  isIdle?: boolean;
  sessionManager?: any;
  entryPath?: string; // 默认 <REPO_ROOT>/index.ts
}

/**
 * 通过 pi 1.10.0 真实 loadExtensions 加载一个独立扩展实例。
 * 每个实例拥有独立 runtime、activeTools、SessionManager 与 handlers 闭包，可模拟并存会话。
 */
export async function createSessionInstance(opts: SessionInstanceOptions) {
  const m = await getPiModules();
  const entry = opts.entryPath ?? join(REPO_ROOT, "index.ts");
  const allTools = (opts.allTools ?? defaultToolsFixture()).map((t) => structuredClone(t));
  let activeTools = [...(opts.activeTools ?? ["read", "bash", "edit", "write"])];
  const skills = (opts.skills ?? defaultSkillsFixture()).map((s) => ({ ...s }));
  let mcpServers = (opts.mcpServers ?? [
    { name: "alpha-srv", config: { url: "http://127.0.0.1:43211" } },
    { name: "beta-srv", config: { url: "http://127.0.0.1:43212" } },
  ]).map((s) => ({ ...s }));

  const setActiveToolsCalls: string[][] = [];
  const mcpCalls: Array<{ kind: string; name: string }> = [];
  const forbiddenCalls: string[] = [];
  const appendedEntries: Array<{ id: string; customType: string; data: any }> = [];
  const notices: NoticeRec[] = [];
  const sentMessages: any[] = [];
  const sm = opts.sessionManager ?? m.SessionManager.inMemory(opts.cwd);
  let lastCustomComponent: any = null;

  const runtime = m.createExtensionRuntime();
  runtime.getAllTools = () => allTools.map((t) => structuredClone(t));
  runtime.getActiveTools = () => [...activeTools];
  runtime.setActiveTools = (names: string[]) => {
    setActiveToolsCalls.push([...names]);
    const known = new Set(allTools.filter((t) => t.exposure !== "hidden").map((t) => t.name));
    activeTools = [...new Set(names.filter((n) => known.has(n)))];
  };
  runtime.getSettings = () => ({ defaultTools: ["read", "bash", "edit", "write"] });
  runtime.getMcpServers = () => mcpServers.map((s) => ({ ...s }));
  runtime.registerMcpServer = (name: string, config: unknown) => {
    mcpCalls.push({ kind: "register", name });
    mcpServers = [...mcpServers.filter((s) => s.name !== name), { name, config }];
  };
  runtime.unregisterMcpServer = (name: string) => {
    mcpCalls.push({ kind: "unregister", name });
    mcpServers = mcpServers.filter((s) => s.name !== name);
  };
  runtime.appendEntry = (customType: string, data: unknown) => {
    const id = sm.appendCustomEntry(customType, data);
    appendedEntries.push({ id, customType, data });
    return id;
  };
  runtime.sendMessage = (msg: unknown) => { sentMessages.push(msg); };
  runtime.sendUserMessage = (msg: unknown) => { sentMessages.push(msg); };

  const loaded = await m.loadExtensions([entry], opts.cwd, m.createEventBus(), runtime);
  if (loaded.errors.length > 0 || loaded.extensions.length === 0) {
    assert.fail(`扩展入口加载失败（非红测预期形态，应先修加载问题）: ${JSON.stringify(loaded.errors)}`);
  }
  const ext = loaded.extensions[0];

  const fakeTui = { requestRender() {}, terminal: { columns: 100, rows: 40 } };
  const ctx: any = {
    cwd: opts.cwd,
    mode: opts.mode ?? "print",
    hasUI: opts.hasUI ?? false,
    sessionManager: sm,
    ui: {
      notify(message: string, type = "info") { notices.push({ message: String(message), type }); },
      async custom(factory: any, _opts?: unknown) {
        return await new Promise((resolvePromise, rejectPromise) => {
          let settled = false;
          const done = (value: unknown) => {
            if (!settled) { settled = true; resolvePromise(value); }
          };
          try {
            const comp = factory(fakeTui, {}, {}, done);
            lastCustomComponent = comp;
            if (comp && typeof comp.render === "function") comp.render(100);
            done(null);
          } catch (err) {
            if (!settled) { settled = true; rejectPromise(err); }
          }
        });
      },
      setStatus() {},
      setWidget() {},
      async confirm() { return false; },
      async select() { return undefined; },
      async input() { return undefined; },
      async editor() { return undefined; },
    },
    isIdle: () => opts.isIdle ?? true,
    getSystemPromptOptions: () => ({
      cwd: opts.cwd,
      skills: skills.map((s) => ({ ...s })),
      appendSystemPrompt: "",
      selectedTools: [...activeTools],
    }),
    getSystemPrompt: () => m.buildSystemPrompt(m.normalizeBuildSystemPromptOptions({ cwd: opts.cwd, skills })),
    abort: () => { forbiddenCalls.push("abort"); },
    shutdown: () => { forbiddenCalls.push("shutdown"); },
    isProjectTrusted: () => true,
    getSignal: () => undefined,
    hasPendingMessages: () => false,
    getContextUsage: () => undefined,
    compact: () => {},
  };

  const handlersFor = (eventName: string): Array<(e: any, c: any) => Promise<any>> =>
    [...(ext.handlers.get(eventName) ?? [])];

  return {
    ext,
    ctx,
    sessionManager: sm,
    notices,
    mcpCalls,
    forbiddenCalls,
    setActiveToolsCalls,
    appendedEntries,
    sentMessages,
    getLastCustomComponent: () => lastCustomComponent,
    getActive: (): string[] => [...activeTools],
    getMcpServerNames: (): string[] => mcpServers.map((s) => s.name),

    async emit(eventName: string, eventData: Record<string, unknown>): Promise<any[]> {
      const out: any[] = [];
      for (const fn of handlersFor(eventName)) {
        const r = await fn({ type: eventName, ...eventData }, ctx);
        out.push(r);
      }
      return out;
    },

    async sessionStart(reason: string): Promise<any[]> {
      return await this.emit("session_start", { type: "session_start", reason });
    },

    /** 按 pi 1.10.0 runner.emitBeforeAgentStart 的真实规则驱动 before_agent_start。 */
    async beforeAgentStart(options?: {
      skills?: Array<{ name: string; description: string; filePath: string }>;
      appendSystemPrompt?: string;
      customPrompt?: string;
      existingOptions?: any;
      messageType?: "user" | "custom";
    }) {
      const base = options?.existingOptions ?? m.normalizeBuildSystemPromptOptions({
        cwd: opts.cwd,
        skills: (options?.skills ?? skills).map((s) => ({ ...s })),
        appendSystemPrompt: options?.appendSystemPrompt ?? "",
        customPrompt: options?.customPrompt,
        selectedTools: [...activeTools],
      });
      const trigger = options?.messageType === "custom"
        ? { messageType: "custom", message: { role: "custom", customType: "test", content: "hi", display: false, timestamp: Date.now() } }
        : { messageType: "user", prompt: "hello", images: [] };
      const event = {
        ...trigger,
        type: "before_agent_start",
        get systemPrompt() { return m.buildSystemPrompt(base); },
        systemPromptOptions: base,
      };
      const results: any[] = [];
      for (const fn of handlersFor("before_agent_start")) {
        const r = await fn(event, ctx);
        results.push(r);
        if (r && typeof r.systemPrompt === "string") base.forceSystemPrompt = r.systemPrompt;
      }
      return { options: base, results, prompt: m.buildSystemPrompt(base), event };
    },

    /** 调用已注册的 /preset 命令，返回本次新增的 notifications。 */
    async command(args: string): Promise<NoticeRec[]> {
      const cmd = ext.commands.get("preset");
      assert.ok(cmd, "扩展应注册 /preset 命令");
      const before = notices.length;
      await cmd.handler(args, ctx);
      return notices.slice(before);
    },
  };
}

export function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  return haystack.split(needle).length - 1;
}

export function lastNoticeText(notices: NoticeRec[]): string {
  return notices.map((n) => n.message).join("\n");
}

export function shortDirName(p: string): string {
  return basename(dirname(p)) || basename(p);
}
