/**
 * 无头测试专用 JSONL-RPC 宿主（测试脚本，非产品代码）。
 * 仅通过普通 `node` 启动，直接调用 pi 1.10.0 包根公开导出的
 * `createAgentSessionRuntime` 与 `runRpcMode`，绝不启动 `pi`/`cli.js` 编码代理 CLI。
 * stdin/stdout 由官方 runRpcMode 使用官方 JSONL 帧处理；所有路径均由测试显式传入并隔离。
 */
import net from "node:net";
import tls from "node:tls";
import http from "node:http";
import https from "node:https";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// 硬性离线护栏：禁止任何出站 socket / HTTP / fetch（模型目录仅允许本地离线刷新）。
const noNetwork = () => {
  throw new Error("offline rpc-test-host: outbound network call is forbidden");
};
net.createConnection = noNetwork;
net.connect = noNetwork;
tls.connect = noNetwork;
http.request = noNetwork;
https.request = noNetwork;
globalThis.fetch = noNetwork;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i];
    if (!k?.startsWith("--")) throw new Error(`非法参数: ${k}`);
    out[k.slice(2)] = argv[i + 1];
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
for (const req of ["pi-root", "entry", "agent-dir", "cwd", "session-mode"]) {
  if (!args[req]) throw new Error(`缺少参数 --${req}`);
}

const piRoot = args["pi-root"];
const entryPath = args.entry;
const agentDir = args["agent-dir"];
const cwd = args.cwd;
const mode = args["session-mode"];

process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = "1";
process.env.PI_SKIP_VERSION_CHECK = "1";
mkdirSync(agentDir, { recursive: true });
mkdirSync(cwd, { recursive: true });

const core = await import(pathToFileURL(join(piRoot, "dist/index.js")).href);
core.initTheme("dark", false);

const createRuntime = async ({ cwd: c, agentDir: a, sessionManager, sessionStartEvent }) => {
  const settingsManager = core.SettingsManager.create(c, a, { projectTrusted: true });
  const services = await core.createAgentSessionServices({
    cwd: c,
    agentDir: a,
    settingsManager,
    resourceLoaderOptions: {
      additionalExtensionPaths: [entryPath],
      // 注册一个真实扩展工具供 enable/disable/use 的可观察工具数验证（不依赖任何外部编码工具）。
      extensionFactories: [
        {
          name: "headless-test-alpha-tool",
          hidden: true,
          factory: (pi) => {
            pi.registerTool({
              name: "alpha_run",
              label: "alpha_run",
              description: "headless test tool",
              parameters: { type: "object", properties: {} },
              execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
            });
          },
        },
      ],
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    },
  });
  const created = await core.createAgentSessionFromServices({ services, sessionManager, sessionStartEvent });
  const diagnostics = [...(services.diagnostics ?? [])];
  for (const err of services.resourceLoader.getExtensions().errors ?? []) {
    diagnostics.push({ type: "error", message: `extension load error: ${err.path}: ${err.error}` });
  }
  return { ...created, services, diagnostics };
};

let sessionManager;
let sessionStartEvent;
if (mode === "inmem") {
  sessionManager = core.SessionManager.inMemory(cwd);
  sessionStartEvent = { type: "session_start", reason: "startup" };
} else if (mode === "disk-new") {
  const sessionDir = args["session-dir"];
  if (!sessionDir) throw new Error("disk-new 需要 --session-dir");
  sessionManager = core.SessionManager.create(cwd, sessionDir);
  sessionStartEvent = { type: "session_start", reason: "startup" };
} else if (mode === "disk-open") {
  const sessionFile = args["session-file"];
  if (!sessionFile) throw new Error("disk-open 需要 --session-file");
  sessionManager = core.SessionManager.open(sessionFile);
  sessionStartEvent = { type: "session_start", reason: process.env.TEST_SESSION_REASON || "resume" };
} else {
  throw new Error(`未知 session-mode: ${mode}`);
}

const runtime = await core.createAgentSessionRuntime(createRuntime, {
  cwd,
  agentDir,
  sessionManager,
  sessionStartEvent,
});

if (mode === "disk-new") {
  // 真实用户消息仅用于让 pi 的 SessionManager 落盘 .jsonl（不触发任何模型调用）。
  sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "seed persistence" }], timestamp: Date.now() });
  // 默认 session_start 在 runRpcMode rebind 时发出（分支含消息，isFreshSession=false 属非新会话，语义明确）。
}

const loadErrors = runtime.diagnostics.filter((d) => d.type === "error");
if (loadErrors.length > 0) {
  process.stderr.write(`RPC_HOST_LOAD_ERRORS ${JSON.stringify(loadErrors)}\n`);
}
process.stderr.write(`RPC_HOST_READY ${process.pid} session=${runtime.session.sessionId} file=${runtime.session.sessionFile ?? ""}\n`);

// runRpcMode 负责 attach stdin JSONL 解析、rebindSession（发出 session_start）、信号与 EOF 优雅退出。
await core.runRpcMode(runtime);
