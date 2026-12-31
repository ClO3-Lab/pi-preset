/**
 * 零额外依赖、可复现的白名单打包脚本（仅使用 Node 内置模块）。
 * - 产品源码：固定白名单 5 个产品运行时 .ts 文件（取自当前检出工作树，保持相对目录结构）。
 * - 文档与技能：同样取自当前检出工作树白名单（README.md、README.en.md、README.ja.md、
 *   README.es.md、LICENSE、docs/contract.md、docs/develop.md、docs/images/preset.svg、
 *   docs/images/panel.png、skills/pi-preset/SKILL.md、zero.json、minimal.json），
 *   不读取其他分支、历史提交或个人路径；
 *   来源在 MANIFEST.json 中分开标明。
 * - 固定 ustar 元数据（uid/gid/uname/gname 为空、mtime=0、固定权限与排序）+ gzip(mtime=0, level=9)，
 *   保证相同输入两次构建字节完全一致。
 * - 绝不打包 .git/历史、tests/、AGENTS.md、scripts/、node_modules、个人绝对路径、.tmp/.lock 等中间态。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { homedir } from "node:os";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const PRODUCT_WHITELIST = [
  "core/preset-core.ts",
  "core/preset-store.ts",
  "index.ts",
  "runtime/extension.ts",
  "ui/panel.ts",
];
const DOC_WHITELIST = [
  "LICENSE",
  "README.md",
  "README.en.md",
  "README.ja.md",
  "README.es.md",
  "docs/contract.md",
  "docs/develop.md",
  "docs/images/panel.png",
  "docs/images/preset.svg",
];
const SKILL_WHITELIST = [
  "skills/pi-preset/SKILL.md",
  "skills/pi-preset/minimal.json",
  "skills/pi-preset/zero.json",
];

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--") && argv[i].includes("=")) {
      const idx = argv[i].indexOf("=");
      out[argv[i].slice(2, idx)] = argv[i].slice(idx + 1);
    } else if (argv[i].startsWith("--")) {
      out[argv[i].slice(2)] = argv[i + 1];
      i++;
    }
  }
  return out;
}

const sha256Hex = (buf) => createHash("sha256").update(buf).digest("hex");

function octal(value, len) {
  const s = value.toString(8);
  if (s.length > len - 1) throw new Error(`tar 数值超出字段范围: ${value}`);
  return s.padStart(len - 1, "0") + "\0";
}

function ustarHeader(name, size) {
  const nameBytes = Buffer.byteLength(name, "utf8");
  if (nameBytes === 0 || nameBytes > 100 || name.startsWith("/") || name.includes("..")) {
    throw new Error(`非法或不支持超长的打包路径: ${name}`);
  }
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, 100, "utf8");
  h.write(octal(0o644, 8), 100, 8, "utf8");
  h.write(octal(0, 8), 108, 8, "utf8");
  h.write(octal(0, 8), 116, 8, "utf8");
  h.write(octal(size, 12), 124, 12, "utf8");
  h.write(octal(0, 12), 136, 12, "utf8");
  h.fill(" ", 148, 156);
  h.write("0", 156, 1, "utf8");
  h.write("ustar\0", 257, 6, "utf8");
  h.write("00", 263, 2, "utf8");
  h.write(octal(0, 8), 329, 8, "utf8");
  h.write(octal(0, 8), 337, 8, "utf8");
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += h[i];
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "utf8");
  return h;
}

function buildTarGz(entries) {
  // entries: [{ path, content: Buffer }]，按字节序固定排序，与文件系统遍历顺序无关
  const sorted = [...entries].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  const chunks = [];
  for (const e of sorted) {
    const content = Buffer.isBuffer(e.content) ? e.content : Buffer.from(e.content, "utf8");
    chunks.push(ustarHeader(e.path, content.length));
    chunks.push(content);
    const rem = content.length % 512;
    if (rem !== 0) chunks.push(Buffer.alloc(512 - rem, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  const tar = Buffer.concat(chunks);
  return gzipSync(tar, { level: 9, mtime: 0 });
}

export function runBuild(options = {}) {
  const outPath = resolve(options.out ?? process.env.PI_PRESET_BUILD_OUT ?? join(root, "tmp/build/pi-preset.tar.gz"));
  const entries = [];
  const manifestFiles = [];

  for (const rel of PRODUCT_WHITELIST) {
    const abs = join(root, rel);
    if (!existsSync(abs)) throw new Error(`产品白名单文件缺失: ${rel}`);
    const content = readFileSync(abs);
    if (content.includes(Buffer.from(homedir(), "utf8"))) {
      throw new Error(`产品文件包含个人 home 路径，拒绝打包: ${rel}`);
    }
    entries.push({ path: rel, content });
    manifestFiles.push({ path: rel, size: content.length, sha256: sha256Hex(content), source: "product(worktree)" });
  }

  const docFiles = [];
  for (const rel of DOC_WHITELIST) {
    const abs = join(root, rel);
    if (!existsSync(abs)) throw new Error(`白名单文档文件缺失: ${rel}`);
    const content = readFileSync(abs);
    if (content.includes(Buffer.from(homedir(), "utf8"))) {
      throw new Error(`文档文件包含个人 home 路径，拒绝打包: ${rel}`);
    }
    entries.push({ path: rel, content });
    docFiles.push(rel);
    manifestFiles.push({ path: rel, size: content.length, sha256: sha256Hex(content), source: "docs(checkout)" });
  }

  const skillFiles = [...SKILL_WHITELIST];
  for (const rel of skillFiles) {
    const abs = join(root, rel);
    if (!existsSync(abs)) throw new Error(`白名单技能文件缺失: ${rel}`);
    const content = readFileSync(abs);
    if (content.includes(Buffer.from(homedir(), "utf8"))) {
      throw new Error(`技能文件包含个人 home 路径，拒绝打包: ${rel}`);
    }
    entries.push({ path: rel, content });
    manifestFiles.push({ path: rel, size: content.length, sha256: sha256Hex(content), source: "skills(checkout)" });
  }

  const manifest = {
    format: "pi-preset-lite-build/v1",
    provenance: {
      productSource: "当前检出工作树白名单 5 文件",
      docsAndSkillsSource: "当前检出工作树白名单文档与技能文件（不读取其他分支、历史提交或个人路径）",
      skillsNote: `打包 ${skillFiles.length} 个白名单技能文件（SKILL.md 与 zero/minimal 模板）`,
    },
    productFiles: PRODUCT_WHITELIST,
    docsFiles: docFiles,
    skillFiles,
    files: manifestFiles.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
  };
  const manifestBuf = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  entries.push({ path: "MANIFEST.json", content: manifestBuf });

  // 白名单兜底自检：绝无历史、测试、内部协作文档、脚本或临时文件混入
  const paths = entries.map((e) => e.path);
  for (const p of paths) {
    if (p.includes("..") || p.startsWith("/") || /(^|\/)(\.git|tests|node_modules)(\/|$)/.test(p) || /\.(tmp|lock)$/.test(p)) {
      throw new Error(`白名单自检拒绝路径: ${p}`);
    }
  }

  const archive = buildTarGz(entries);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, archive);

  return {
    out: outPath,
    bytes: archive.length,
    archiveSha256: sha256Hex(archive),
    entryCount: entries.length,
    productFileCount: PRODUCT_WHITELIST.length,
    docsFiles: docFiles,
    skillsCount: skillFiles.length,
    skillFiles,
    manifestFilesCount: manifest.files.length,
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const summary = runBuild({ out: args.out });
    process.stdout.write(JSON.stringify(summary) + "\n");
  } catch (err) {
    process.stderr.write(`[build] 失败: ${err?.stack ?? err}\n`);
    process.exit(1);
  }
}
