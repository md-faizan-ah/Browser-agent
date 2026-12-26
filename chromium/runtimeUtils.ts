import { chromium } from 'patchright';
import { spawn, execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

export interface ChromeVersionInfo {
  majorVersion: string;
  fullVersion: string;
}

let chromiumInstallPromise: Promise<void> | null = null;
let cachedChromeVersionInfo: ChromeVersionInfo | null = null;

function isWritableDir(dirPath: string): boolean {
  try {
    fs.mkdirSync(dirPath, { recursive: true });
    fs.accessSync(dirPath, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function getDefaultWritableBrowsersPath(): string {
  return path.join(os.homedir(), '.cache', 'ms-playwright');
}

function findInstalledChromiumInDir(baseDir: string): string | null {
  try {
    if (!baseDir || !fs.existsSync(baseDir)) return null;
    const entries = fs.readdirSync(baseDir, { withFileTypes: true }).filter((e) => e.isDirectory());

    const parseRev = (name: string): number => {
      const m = name.match(/-(\d+)$/);
      return m ? Number(m[1]) : 0;
    };

    const candidates: Array<{ exe: string; isFull: boolean; rev: number }> = [];
    for (const entry of entries) {
      const dir = path.join(baseDir, entry.name);
      if (entry.name.startsWith('chromium-')) {
        for (const rel of [
          ['chrome-linux64', 'chrome'],
          ['chrome-linux', 'chrome'],
          ['chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'],
          ['chrome-win', 'chrome.exe'],
          ['chrome-win64', 'chrome.exe'],
        ]) {
          const exe = path.join(dir, ...rel);
          if (fs.existsSync(exe)) {
            candidates.push({ exe, isFull: true, rev: parseRev(entry.name) });
          }
        }
      } else if (entry.name.startsWith('chromium_headless_shell-')) {
        for (const rel of [
          ['chrome-headless-shell-linux64', 'chrome-headless-shell'],
          ['chrome-linux', 'headless_shell'],
          ['chrome-headless-shell-mac-arm64', 'chrome-headless-shell'],
          ['chrome-headless-shell-mac-x64', 'chrome-headless-shell'],
          ['chrome-headless-shell-win64', 'chrome-headless-shell.exe'],
        ]) {
          const exe = path.join(dir, ...rel);
          if (fs.existsSync(exe)) {
            candidates.push({ exe, isFull: false, rev: parseRev(entry.name) });
          }
        }
      }
    }

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => Number(b.isFull) - Number(a.isFull) || b.rev - a.rev);
    return candidates[0].exe;
  } catch {
    return null;
  }
}

export function getDefaultPatchrightExecutablePath(): string | null {
  try {
    const exePath = (chromium.executablePath as any)({ channel: 'chromium' });
    if (exePath && fs.existsSync(exePath)) {
      return exePath;
    }
  } catch {}
  return null;
}

export function resolveChromiumExecutablePath(): string | null {
  const defaultExe = getDefaultPatchrightExecutablePath();
  if (defaultExe) return defaultExe;

  const searchDirs = Array.from(
    new Set(
      [process.env.PLAYWRIGHT_BROWSERS_PATH, getDefaultWritableBrowsersPath()].filter(
        (d): d is string => Boolean(d && d !== '0')
      )
    )
  );
  for (const dir of searchDirs) {
    const found = findInstalledChromiumInDir(dir);
    if (found) return found;
  }
  return null;
}

export function ensureChromiumInstalled(): Promise<void> {
  if (resolveChromiumExecutablePath()) {
    return Promise.resolve();
  }

  if (chromiumInstallPromise) {
    return chromiumInstallPromise;
  }

  const configuredPath = process.env.PLAYWRIGHT_BROWSERS_PATH;
  const installEnv: NodeJS.ProcessEnv = { ...process.env };
  if (configuredPath && configuredPath !== '0' && !isWritableDir(configuredPath)) {
    const fallbackPath = getDefaultWritableBrowsersPath();
    installEnv.PLAYWRIGHT_BROWSERS_PATH = fallbackPath;
    console.warn(
      `[Patchright Engine] PLAYWRIGHT_BROWSERS_PATH (${configuredPath}) is not writable; installing into ${fallbackPath}...`
    );
  } else {
    console.warn('[Patchright Engine] Missing browser executable detected! Auto-downloading Patchright Chromium asynchronously...');
  }

  chromiumInstallPromise = new Promise<void>((resolve, reject) => {
    const localCli = path.resolve(process.cwd(), 'node_modules', 'patchright', 'cli.js');
    const useLocalCli = fs.existsSync(localCli);
    const cmd = useLocalCli ? process.execPath : 'npx';
    const args = useLocalCli ? [localCli, 'install', 'chromium'] : ['--no-install', 'patchright', 'install', 'chromium'];

    const child = spawn(cmd, args, {
      stdio: 'inherit',
      env: installEnv,
      shell: !useLocalCli && process.platform === 'win32',
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`patchright install chromium exited with code ${code}`));
      }
    });
  }).finally(() => {
    chromiumInstallPromise = null;
  });

  return chromiumInstallPromise;
}

export async function resolveChromeVersionInfo(): Promise<ChromeVersionInfo> {
  if (cachedChromeVersionInfo) return cachedChromeVersionInfo;

  const readVersionFromBinary = (): Promise<ChromeVersionInfo | null> =>
    new Promise((resolve) => {
      try {
        const exePath = resolveChromiumExecutablePath();
        if (!exePath || !fs.existsSync(exePath)) {
          resolve(null);
          return;
        }
        execFile(exePath, ['--version'], { encoding: 'utf8', timeout: 5000 }, (err, stdout) => {
          if (err) {
            resolve(null);
            return;
          }
          const m = String(stdout || '').match(/((\d+)\.\d+\.\d+\.\d+)/);
          resolve(m ? { majorVersion: m[2], fullVersion: m[1] } : null);
        });
      } catch {
        resolve(null);
      }
    });

  let info = await readVersionFromBinary();
  if (!info && !resolveChromiumExecutablePath()) {
    try {
      await ensureChromiumInstalled();
      info = await readVersionFromBinary();
    } catch (err: any) {
      console.warn('[Patchright Engine] Async Chromium install notice:', err?.message || err);
    }
  }
  if (info) {
    cachedChromeVersionInfo = info;
    return info;
  }
  return { majorVersion: '153', fullVersion: '153.0.0.0' };
}

export async function resolveChromeMajorVersion(): Promise<string> {
  const info = await resolveChromeVersionInfo();
  return info.majorVersion;
}

export function cleanStaleProfileLocks(userDataDir: string): void {
  try {
    fs.mkdirSync(userDataDir, { recursive: true });
    for (const lockName of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
      const lockPath = path.join(userDataDir, lockName);
      try {
        fs.rmSync(lockPath, { force: true });
      } catch {}
    }
  } catch {}
}

export function normalizeTargetId(raw: string): string {
  const trimmed = String(raw || '')
    .trim()
    .replace(/^\[+/, '')
    .replace(/\]+$/, '')
    .trim();
  const elMatch = trimmed.match(/^(?:el[-_\s]?(\d+))(?:\s+.*)?$/i);
  if (elMatch) {
    return `el-${elMatch[1]}`;
  }
  return trimmed;
}

export function quadToBox(quad: number[]): { x: number; y: number; width: number; height: number } | null {
  if (!Array.isArray(quad) || quad.length < 8) return null;
  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  return {
    x: minX,
    y: minY,
    width: Math.max(0, maxX - minX),
    height: Math.max(0, maxY - minY),
  };
}

export function isNoisyAdFrameUrl(rawUrl: string): boolean {
  if (!rawUrl || rawUrl === 'about:blank') return true;
  if (/^(?:chrome|chrome-error|devtools|javascript):/i.test(rawUrl)) return true;
  return /doubleclick\.net|googlesyndication\.com|amazon-adsystem\.com|criteo\.|taboola\.|outbrain\.|adnxs\.com|adsafeprotected\.com|scorecardresearch\.com|googletagmanager\.com|google-analytics\.com|facebook\.com\/tr|bat\.bing\.com|rubiconproject\.com|pubmatic\.com|casalemedia\.com|openx\.net/i.test(
    rawUrl
  );
}

export function normalizeObservedUrl(rawUrl: string): string | null {
  const raw = String(rawUrl || '').trim();
  if (!raw || !/^https?:\/\//i.test(raw)) return null;
  try {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    const port = u.port ? `:${u.port}` : '';
    let pathname = u.pathname || '/';
    if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.slice(0, -1);
    return `${u.protocol}//${host}${port}${pathname}${u.search}`;
  } catch {
    return null;
  }
}

export function recordObservedUrlToSet(observedUrls: Set<string>, rawUrl: string): void {
  const norm = normalizeObservedUrl(rawUrl);
  if (!norm) return;
  if (observedUrls.has(norm)) {
    observedUrls.delete(norm);
  } else if (observedUrls.size >= 2500) {
    const first = observedUrls.values().next().value;
    if (first) observedUrls.delete(first);
  }
  observedUrls.add(norm);
}

export function normalizeKeyboardShortcut(rawKey: string): string {
  const cleaned = String(rawKey || '').trim();
  if (!cleaned) return 'Enter';

  const parts = cleaned
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return 'Enter';

  const modAliasMap: Record<string, string> = {
    ctrl: 'Control',
    control: 'Control',
    cmd: 'Meta',
    command: 'Meta',
    meta: 'Meta',
    super: 'Meta',
    win: 'Meta',
    alt: 'Alt',
    option: 'Alt',
    shift: 'Shift',
    controlormeta: 'ControlOrMeta',
  };

  const keyAliasMap: Record<string, string> = {
    enter: 'Enter',
    return: 'Enter',
    esc: 'Escape',
    escape: 'Escape',
    tab: 'Tab',
    space: 'Space',
    ' ': 'Space',
    spacebar: 'Space',
    backspace: 'Backspace',
    del: 'Delete',
    delete: 'Delete',
    arrowdown: 'ArrowDown',
    down: 'ArrowDown',
    arrowup: 'ArrowUp',
    up: 'ArrowUp',
    arrowleft: 'ArrowLeft',
    left: 'ArrowLeft',
    arrowright: 'ArrowRight',
    right: 'ArrowRight',
    home: 'Home',
    end: 'End',
    pageup: 'PageUp',
    pgup: 'PageUp',
    pagedown: 'PageDown',
    pgdn: 'PageDown',
    insert: 'Insert',
    ins: 'Insert',
  };

  const hasShift = parts.some((p) => p.toLowerCase() === 'shift');
  const hasModifier = parts.length > 1;

  const normalized = parts.map((part, idx) => {
    const lower = part.toLowerCase();
    if (idx < parts.length - 1 && modAliasMap[lower]) {
      return modAliasMap[lower];
    }
    if (keyAliasMap[lower]) {
      return keyAliasMap[lower];
    }
    if (/^f([1-9]|1[0-2])$/i.test(part)) {
      return part.toUpperCase();
    }
    if (part.length === 1 && hasModifier) {
      return hasShift ? part.toUpperCase() : part.toLowerCase();
    }
    return part;
  });

  return normalized.join('+');
}
