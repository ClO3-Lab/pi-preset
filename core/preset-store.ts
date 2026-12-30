/**
 * 配置读写：只处理调用方给出的绝对/显式路径，不读项目级配置或真实环境变量。
 * 保存先写同目录临时文件再原子替换（Windows 瞬时占用做有界退避重试）；
 * 多进程写通过同目录 .lock 互斥并在锁内重读合并；坏配置与同名重复键绝不静默覆盖。
 */
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { parsePresetConfig, type PresetConfig } from "./preset-core.ts";

const LOCK_TIMEOUT_MS = 3000;
const LOCK_POLL_MS = 25;
const STALE_UNPARSEABLE_LOCK_MS = 30_000;
const RENAME_RETRY_DELAYS_MS = [20, 40, 80, 160, 240, 320];
const LOCK_OPEN_RETRY_DELAYS_MS = [5, 10, 20, 40, 80];

interface LockRecord {
  pid: number;
  token: string;
  createdAt: number;
}

/** 同步睡眠（用于同步写路径的有界退避，避免忙等自旋）。 */
function sleepSync(ms: number): void {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function lockPathFor(path: string): string {
  return `${path}.lock`;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

function readLockFile(lockPath: string): { record: LockRecord | null; raw: string } | null {
  try {
    const raw = readFileSync(lockPath, "utf8");
    try {
      const parsed = JSON.parse(raw) as Partial<LockRecord> | null;
      if (parsed && Number.isInteger(parsed.pid) && typeof parsed.token === "string" && parsed.token.length > 0) {
        return {
          record: {
            pid: parsed.pid as number,
            token: parsed.token,
            createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : 0,
          },
          raw,
        };
      }
    } catch {
      // 持锁者正在写入或内容损坏：按无记录处理，走保守存活判定
    }
    return { record: null, raw };
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    return { record: null, raw: "" };
  }
}

/** 只回收可确认已死亡进程留下的锁（或超时残留的无主坏锁）；存活进程锁绝不抢占。 */
function reclaimIfStaleLock(lockPath: string): void {
  const info = readLockFile(lockPath);
  if (!info) return;
  if (info.record) {
    if (isProcessAlive(info.record.pid)) return;
  } else {
    try {
      if (Date.now() - statSync(lockPath).mtimeMs < STALE_UNPARSEABLE_LOCK_MS) return;
    } catch {
      return;
    }
  }
  const again = readLockFile(lockPath);
  if (!again || again.raw !== info.raw) return;
  try {
    rmSync(lockPath, { force: true });
  } catch {
    // 下一轮再试
  }
}

function acquireLock(lockPath: string, timeoutMs: number): LockRecord {
  mkdirSync(dirname(lockPath), { recursive: true });
  const rec: LockRecord = { pid: process.pid, token: randomBytes(16).toString("hex"), createdAt: Date.now() };
  const payload = JSON.stringify(rec);
  const deadline = Date.now() + timeoutMs;
  let transientOpenRetries = 0;
  let lastTransientOpenErr: unknown;

  for (;;) {
    let fd: number | undefined;
    let openErr: unknown;
    try {
      fd = openSync(lockPath, "wx", 0o600);
    } catch (err) {
      openErr = err;
    }

    if (!fd) {
      const code = (openErr as NodeJS.ErrnoException | undefined)?.code;
      if (code === "EPERM" || code === "EBUSY") {
        // Windows NTFS 删除待定或瞬时句柄占用会让 O_EXCL 创建抛 EPERM/EBUSY。
        // 只退避重试，绝不 rmSync 该路径（可能是刚释放或仍存活持有者的锁）。
        lastTransientOpenErr = openErr;
        if (Date.now() >= deadline) throw lastTransientOpenErr;
        const delay = LOCK_OPEN_RETRY_DELAYS_MS[Math.min(transientOpenRetries, LOCK_OPEN_RETRY_DELAYS_MS.length - 1)];
        transientOpenRetries++;
        sleepSync(delay + Math.floor(Math.random() * 5));
        continue;
      }
      if (code !== "EEXIST") {
        // ENOSPC / EACCES / ENOENT 等非瞬时永久错误：立即抛出原错误码，不空转也不掩盖。
        throw openErr;
      }
      transientOpenRetries = 0;
      reclaimIfStaleLock(lockPath);
      if (Date.now() >= deadline) {
        throw new Error(`获取配置写锁超时（${timeoutMs}ms 内其他进程持续持有写锁）: ${lockPath}`);
      }
      sleepSync(LOCK_POLL_MS + Math.floor(Math.random() * 15));
      continue;
    }

    // openSync 成功拿到我们独占创建的 fd：写锁内容失败只清理自己刚建的锁。
    transientOpenRetries = 0;
    try {
      writeSync(fd, payload);
      closeSync(fd);
      return rec;
    } catch (err) {
      try { closeSync(fd); } catch { /* 忽略 */ }
      try { rmSync(lockPath, { force: true }); } catch { /* 忽略 */ }
      throw err;
    }
  }
}

function releaseLock(lockPath: string, token: string): void {
  try {
    const info = readLockFile(lockPath);
    if (info && info.record?.token === token) rmSync(lockPath, { force: true });
  } catch {
    // 尽力释放；不掩盖原调用结果或异常
  }
}

function withLock<T>(path: string, timeoutMs: number, fn: () => T): T {
  const lockPath = lockPathFor(path);
  const rec = acquireLock(lockPath, timeoutMs);
  try {
    return fn();
  } finally {
    releaseLock(lockPath, rec.token);
  }
}

function writeAtomicFile(path: string, data: string): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);

  let fd: number | undefined;
  try {
    fd = openSync(tmp, "wx", 0o600);
    const bytes = Buffer.from(data, "utf8");
    let offset = 0;
    while (offset < bytes.length) {
      offset += writeSync(fd, bytes, offset, bytes.length - offset);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;

    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmp, path);
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code ?? "";
        const transient = code === "EPERM" || code === "EBUSY" || code === "EACCES";
        if (!transient || attempt >= RENAME_RETRY_DELAYS_MS.length) throw err;
        sleepSync(RENAME_RETRY_DELAYS_MS[attempt]);
      }
    }
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // 忽略关闭失败，保留原始错误
      }
    }
    try {
      rmSync(tmp, { force: true });
    } catch {
      // 忽略清理失败，保留原始错误
    }
    throw err;
  }

  // 尽力刷盘目录项；不支持目录 fsync 的平台忽略。
  try {
    const dirFd = openSync(dir, "r");
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  } catch {
    // 平台不支持时不影响已完成的原子替换
  }
}

function assertExistingFileNotCorrupt(path: string): void {
  let existing: string | undefined;
  try {
    existing = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
      throw new Error(`现有配置不可读，拒绝覆盖: ${path}`);
    }
    return;
  }
  if (parsePresetConfig(existing).corrupt) {
    throw new Error(`savePresetConfig: 现有配置文件损坏或含重复键，拒绝覆盖: ${path}`);
  }
}

function normalizeAndSerialize(config: PresetConfig): { config: PresetConfig; text: string } {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new TypeError("配置必须是对象");
  }
  const raw = JSON.stringify(config);
  if (typeof raw !== "string") throw new TypeError("配置无法序列化");
  const parsed = parsePresetConfig(raw);
  if (parsed.corrupt) throw new Error("配置校验失败");
  return { config: parsed.config, text: `${JSON.stringify(parsed.config, null, 2)}\n` };
}

export function loadPresetConfig(path: string): { config: PresetConfig; corrupt: boolean } {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return parsePresetConfig(null);
    return { config: { presets: {} }, corrupt: true };
  }
  return parsePresetConfig(text);
}

export function savePresetConfig(path: string, config: PresetConfig): void {
  if (typeof path !== "string" || path.length === 0) {
    throw new TypeError("savePresetConfig: path 必须是非空字符串");
  }
  const { text } = normalizeAndSerialize(config);
  withLock(path, LOCK_TIMEOUT_MS, () => {
    assertExistingFileNotCorrupt(path);
    writeAtomicFile(path, text);
  });
}

/**
 * 跨进程锁内重读-合并-原子写：并发保存不同预设时互斥串行执行，杜绝读-改-写丢失更新。
 * 任一步骤抛错都会在 finally 释放自己的锁、保留磁盘旧文件且不遗留临时文件。
 */
export function updatePresetConfig(
  path: string,
  update: (current: PresetConfig) => PresetConfig,
  options?: { timeoutMs?: number },
): void {
  if (typeof path !== "string" || path.length === 0) {
    throw new TypeError("updatePresetConfig: path 必须是非空字符串");
  }
  if (typeof update !== "function") {
    throw new TypeError("updatePresetConfig: update 必须是函数");
  }
  const timeoutMs = options?.timeoutMs ?? LOCK_TIMEOUT_MS;
  withLock(path, timeoutMs, () => {
    assertExistingFileNotCorrupt(path);
    const current = loadPresetConfig(path);
    if (current.corrupt) {
      throw new Error(`updatePresetConfig: 现有配置文件损坏，拒绝覆盖: ${path}`);
    }
    const next = update(current.config);
    const { text } = normalizeAndSerialize(next);
    writeAtomicFile(path, text);
  });
}
