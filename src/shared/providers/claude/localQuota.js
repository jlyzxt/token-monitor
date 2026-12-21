// @ts-check
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { hashKey } = require('../../hashKey');
const { listRunningWslDistros } = require('../../wslUsage');
const { isFreshClaudeLocalQuota } = require('./localQuotaFreshness');

const MAX_BYTES = 4096;
const MAX_EPOCH_SECONDS = 253402300799;
const WINDOW_NAMES = /** @type {const} */ (['five_hour', 'seven_day']);
const SHARED_LOCAL_QUOTA_ACCOUNT_KEY = hashKey('claude-local-quota', 'shared');
const WSL_LOCAL_QUOTA_REL_PATH = '.local\\share\\ccguard-quota\\usage.json';

/** @param {unknown} value */
function normalizeClaudeLocalQuotaAccountKey(value) {
  return typeof value === 'string' && /^sha256:[0-9a-f]{64}$/.test(value) ? value : '';
}

/** @param {unknown} value */
function objectRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? /** @type {Record<string, unknown>} */ (value) : null;
}

/** @param {unknown} value */
function epochSeconds(value) {
  return typeof value === 'number' && value > 0 && value < MAX_EPOCH_SECONDS ? value : null;
}

/** @param {unknown} input @param {number} now */
function decodeLocalQuota(input, now) {
  const data = objectRecord(input);
  const observed = epochSeconds(data?.observed_at);
  const snapshot = objectRecord(data?.windows);
  if (data?.version !== 1 || observed === null || !snapshot) return null;
  const observedMs = Math.floor(observed * 1000);
  if (!isFreshClaudeLocalQuota(observedMs, now)) return null;
  /** @type {Partial<Record<typeof WINDOW_NAMES[number], { usedPercent: number, resetsAt: string | null }>>} */
  const windows = {};
  /** @type {Array<typeof WINDOW_NAMES[number]>} */
  const resetWindowNames = [];
  for (const name of WINDOW_NAMES) {
    const item = objectRecord(snapshot[name]);
    if (!item) continue;
    const used = item.used_percentage;
    if (typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 100) continue;
    const reset = epochSeconds(item.resets_at);
    if (item.resets_at !== null && (reset === null || reset * 1000 <= observedMs)) continue;
    if (reset !== null && reset * 1000 <= now) {
      resetWindowNames.push(name);
    }
    windows[name] = { usedPercent: used, resetsAt: reset === null ? null : new Date(reset * 1000).toISOString() };
  }
  const windowCount = Object.keys(windows).length;
  if (!windowCount) return null;
  return {
    updatedAt: new Date(observedMs).toISOString(),
    windows,
    allReset: resetWindowNames.length === windowCount,
    resetWindowNames
  };
}

/**
 * The producer replaces usage.json atomically. Open the leaf without following
 * links and check the opened descriptor, not a prior stat of the pathname.
 * @param {string} home @param {number} now
 */
async function readLocalQuota(home, now) {
  const directory = path.join(home, 'Library', 'Application Support', 'CCGuard Quota');
  let handle;
  try {
    const uid = process.getuid?.();
    const parent = await fs.promises.lstat(directory);
    if (!parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o777) !== 0o700) {
      return /** @type {const} */ ({ status: 'unavailable' });
    }
    handle = await fs.promises.open(path.join(directory, 'usage.json'),
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== uid || (info.mode & 0o777) !== 0o600 || info.size > MAX_BYTES) {
      return /** @type {const} */ ({ status: 'unavailable' });
    }
    const bytes = Buffer.alloc(MAX_BYTES + 1);
    // Same descriptor and hard bound even if a writer disregards atomic replace.
    let count = 0;
    while (count < bytes.length) {
      const { bytesRead } = await handle.read(bytes, count, bytes.length - count, count);
      if (bytesRead === 0) break;
      count += bytesRead;
    }
    const reading = count <= MAX_BYTES && decodeLocalQuota(JSON.parse(bytes.toString('utf8', 0, count)), now);
    return reading ? /** @type {const} */ ({ status: 'ok', reading })
      : /** @type {const} */ ({ status: 'unavailable' });
  } catch (error) {
    return /** @type {const} */ ({
      status: /** @type {NodeJS.ErrnoException} */ (error)?.code === 'ENOENT' ? 'notConfigured' : 'unavailable'
    });
  } finally {
    if (handle) await handle.close();
  }
}

/**
 * Enumerate CCGuard quota cache files inside running WSL distributions.
 * Leaves stopped distributions untouched.
 * @param {{ wslQuotaPaths?: string[], readdirSync?: typeof fs.readdirSync, exec?: Function, platform?: string }} [deps]
 * @returns {{ distrosRunning: boolean, paths: string[] }}
 */
function wslLocalQuotaPaths(deps = {}) {
  if (Array.isArray(deps.wslQuotaPaths)) {
    return { distrosRunning: true, paths: deps.wslQuotaPaths };
  }
  const distros = listRunningWslDistros(deps);
  if (distros.length === 0) return { distrosRunning: false, paths: [] };
  const readdirSync = deps.readdirSync || fs.readdirSync;
  /** @type {string[]} */
  const paths = [];
  for (const distro of distros) {
    const homeDir = `\\\\wsl$\\${distro}\\home`;
    try {
      for (const user of readdirSync(homeDir)) {
        paths.push(`\\\\wsl$\\${distro}\\home\\${user}\\${WSL_LOCAL_QUOTA_REL_PATH}`);
      }
    } catch (_) { /* distro has no /home or it is unreadable */ }
    paths.push(`\\\\wsl$\\${distro}\\root\\${WSL_LOCAL_QUOTA_REL_PATH}`);
  }
  return { distrosRunning: true, paths };
}

/**
 * Read the newest valid CCGuard quota cache from running WSL distributions.
 * Windows 9P paths do not expose POSIX uid or reliable mode bits, so reject
 * symlinks/non-regular files, enforce MAX_BYTES, and strictly validate JSON.
 * @param {{ wslQuotaPaths?: string[], lstat?: typeof fs.promises.lstat, open?: typeof fs.promises.open, readdirSync?: typeof fs.readdirSync, exec?: Function, platform?: string }} [deps]
 * @param {number} [now]
 */
async function readWslLocalQuota(deps = {}, now = Date.now()) {
  const { distrosRunning, paths } = wslLocalQuotaPaths(deps);
  if (!distrosRunning) return /** @type {const} */ ({ status: 'unavailable', reason: 'wsl-not-running' });
  const lstat = deps.lstat || fs.promises.lstat;
  const open = deps.open || fs.promises.open;
  /** @type {ReturnType<typeof decodeLocalQuota>} */
  let best = null;
  let bestObservedMs = -Infinity;
  let sawInvalid = false;
  for (const filePath of paths) {
    let handle;
    try {
      const entry = await lstat(filePath);
      if (entry.isSymbolicLink() || !entry.isFile() || entry.size > MAX_BYTES) {
        sawInvalid = true;
        continue;
      }
      handle = await open(filePath, fs.constants.O_RDONLY);
      const info = await handle.stat();
      if (!info.isFile() || info.size > MAX_BYTES) {
        sawInvalid = true;
        continue;
      }
      const bytes = Buffer.alloc(MAX_BYTES + 1);
      let count = 0;
      while (count < bytes.length) {
        const { bytesRead } = await handle.read(bytes, count, bytes.length - count, count);
        if (bytesRead === 0) break;
        count += bytesRead;
      }
      if (count > MAX_BYTES) {
        sawInvalid = true;
        continue;
      }
      const reading = decodeLocalQuota(JSON.parse(bytes.toString('utf8', 0, count)), now);
      if (!reading) {
        sawInvalid = true;
        continue;
      }
      const observedMs = Date.parse(reading.updatedAt);
      if (observedMs > bestObservedMs) {
        best = reading;
        bestObservedMs = observedMs;
      }
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'ENOENT') continue;
      sawInvalid = true;
    } finally {
      if (handle) await handle.close();
    }
  }
  if (best) return /** @type {const} */ ({ status: 'ok', reading: best });
  return sawInvalid
    ? /** @type {const} */ ({ status: 'unavailable' })
    : /** @type {const} */ ({ status: 'notConfigured' });
}

/**
 * Legacy per-device identity used before Mac and Windows local caches were
 * unified under SHARED_LOCAL_QUOTA_ACCOUNT_KEY.
 * @param {{deviceId?: string}} options
 */
function localQuotaLegacyAccountKey(options) {
  return hashKey('claude-local-quota', options?.deviceId || os.hostname());
}

/**
 * Emit the legacy per-device key as an adoption alias when using the shared
 * default key so existing Mac SQLite history flows seamlessly into the shared stream.
 * @param {{claudeLocalQuotaAccountKey?: string, deviceId?: string}} options
 */
function localQuotaAccountKeyAliases(options) {
  if (normalizeClaudeLocalQuotaAccountKey(options?.claudeLocalQuotaAccountKey)) return [];
  const legacy = localQuotaLegacyAccountKey(options);
  return legacy && legacy !== SHARED_LOCAL_QUOTA_ACCOUNT_KEY ? [legacy] : [];
}

/**
 * Never infer an account from the cache. Its producer does not attest to one.
 * By default, Mac and Windows local caches share a single history identity so
 * both devices merge into one card and one trend stream.
 * @param {{claudeLocalQuotaAccountKey?: string, deviceId?: string}} options
 */
function localQuotaAccountKey(options) {
  return normalizeClaudeLocalQuotaAccountKey(options?.claudeLocalQuotaAccountKey)
    || SHARED_LOCAL_QUOTA_ACCOUNT_KEY;
}

/** @param {unknown} value */
function isClaudeNetworkUrl(value) {
  try {
    const url = value instanceof URL ? value : new URL(String(value && typeof value === 'object' && 'url' in value ? value.url : value));
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    return ['claude.ai', 'claude.com', 'anthropic.com'].some(domain => host === domain || host.endsWith('.' + domain));
  } catch (_) {
    return false;
  }
}

/** @template {any[]} Args @template Result
 * @param {(...args: Args) => Result} fetch
 * @param {() => boolean} cacheMode
 */
function fenceClaudeTransport(fetch, cacheMode) {
  return (/** @type {Args} */ ...args) => {
    if (cacheMode() && isClaudeNetworkUrl(args[0])) {
      throw Object.assign(new Error('Claude network access is disabled in local quota mode'), { status: 'unavailable' });
    }
    return fetch(...args);
  };
}

module.exports = {
  SHARED_LOCAL_QUOTA_ACCOUNT_KEY,
  decodeLocalQuota,
  fenceClaudeTransport,
  isClaudeNetworkUrl,
  localQuotaAccountKey,
  localQuotaAccountKeyAliases,
  localQuotaLegacyAccountKey,
  normalizeClaudeLocalQuotaAccountKey,
  readLocalQuota,
  readWslLocalQuota,
  wslLocalQuotaPaths
};
