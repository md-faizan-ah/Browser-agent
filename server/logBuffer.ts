import fs from 'node:fs';
import path from 'node:path';
import util from 'node:util';

export interface ServerLogEntry {
  ts: string;
  level: 'log' | 'warn' | 'error';
  message: string;
}

const MAX_LOG_ENTRIES = 300;
export const DEFAULT_MAX_LOG_FILE_BYTES = 10 * 1024 * 1024; // 10 MB per file (20 MB total with .1 backup)
const logEntries: ServerLogEntry[] = [];
let captureInstalled = false;
let processHooksInstalled = false;
let customLogFilePath: string | null = null;
let customMaxFileBytes: number | null = null;

export function getCoreLogFilePath(): string {
  if (customLogFilePath) return customLogFilePath;
  const envPath = String(process.env.CORE_LOG_FILE || '').trim();
  if (envPath) return path.resolve(envPath);
  return path.resolve(process.cwd(), '.core-logs', 'server.log');
}

export function getMaxLogFileBytes(): number {
  if (customMaxFileBytes !== null) return customMaxFileBytes;
  const envMax = Number(process.env.CORE_LOG_MAX_BYTES);
  if (Number.isFinite(envMax) && envMax > 0) {
    return Math.floor(envMax);
  }
  return DEFAULT_MAX_LOG_FILE_BYTES;
}

export function configureServerLogFile(filePath: string | null, maxBytes?: number): void {
  customLogFilePath = filePath ? path.resolve(filePath) : null;
  customMaxFileBytes = typeof maxBytes === 'number' && maxBytes > 0 ? Math.floor(maxBytes) : null;
}

function sanitizeLogText(text: string): string {
  return text
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{12,})\b/g, '[REDACTED_KEY]');
}

function writeLogEntryToFile(entry: ServerLogEntry): void {
  try {
    const filePath = getCoreLogFilePath();
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });

    const line = `[${entry.ts}] [${entry.level.toUpperCase()}] ${entry.message}\n`;
    const maxBytes = getMaxLogFileBytes();

    try {
      const stat = fs.statSync(filePath);
      if (stat.size + Buffer.byteLength(line, 'utf8') > maxBytes) {
        const backupPath = `${filePath}.1`;
        try {
          fs.rmSync(backupPath, { force: true });
        } catch {}
        fs.renameSync(filePath, backupPath);
      }
    } catch {}

    fs.appendFileSync(filePath, line, 'utf8');
  } catch {}
}

function appendEntry(level: ServerLogEntry['level'], args: unknown[]): void {
  try {
    const formatted = sanitizeLogText(util.format(...args));
    const entry: ServerLogEntry = {
      ts: new Date().toISOString(),
      level,
      message: formatted.length > 4000 ? `${formatted.slice(0, 4000)}...[truncated]` : formatted,
    };
    logEntries.push(entry);
    if (logEntries.length > MAX_LOG_ENTRIES) {
      logEntries.splice(0, logEntries.length - MAX_LOG_ENTRIES);
    }
    writeLogEntryToFile(entry);
  } catch {}
}

export function installServerLogCapture(): void {
  if (!captureInstalled) {
    captureInstalled = true;

    const origLog = console.log.bind(console);
    const origWarn = console.warn.bind(console);
    const origError = console.error.bind(console);

    console.log = (...args: unknown[]) => {
      appendEntry('log', args);
      origLog(...args);
    };
    console.warn = (...args: unknown[]) => {
      appendEntry('warn', args);
      origWarn(...args);
    };
    console.error = (...args: unknown[]) => {
      appendEntry('error', args);
      origError(...args);
    };
  }

  if (!processHooksInstalled) {
    processHooksInstalled = true;
    process.on('uncaughtExceptionMonitor', (err, origin) => {
      appendEntry('error', [`[Process ${origin}] Uncaught exception:`, err]);
    });
    process.on('unhandledRejection', (reason) => {
      appendEntry('error', ['[Process] Unhandled promise rejection:', reason]);
    });
  }
}

export function getRecentServerLogs(limit = 150): ServerLogEntry[] {
  const safeLimit = Math.max(1, Math.min(MAX_LOG_ENTRIES, Math.floor(limit || 150)));
  return logEntries.slice(-safeLimit);
}

installServerLogCapture();
