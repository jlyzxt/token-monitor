// @ts-check
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { hashKey } = require('../../hashKey');
const { isFreshClaudeLocalQuota } = require('./localQuotaFreshness');

const MAX_BYTES = 4096;
const MAX_EPOCH_SECONDS = 253402300799;
const WINDOW_NAMES = /** @type {const} */ (['five_hour', 'seven_day']);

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
  for (const name of WINDOW_NAMES) {
    const item = objectRecord(snapshot[name]);
    if (!item) continue;
    const used = item.used_percentage;
    if (typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 100) continue;
    const reset = epochSeconds(item.resets_at);
    if (item.resets_at !== null && (reset === null || reset * 1000 <= now)) continue;
    windows[name] = { usedPercent: used, resetsAt: reset === null ? null : new Date(reset * 1000).toISOString() };
  }
  return Object.keys(windows).length ? { updatedAt: new Date(observedMs).toISOString(), windows } : null;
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
 * Never infer an account from the cache. Its producer does not attest to one.
 * An unbound cache gets a separate, device-specific history identity.
 * @param {{claudeLocalQuotaAccountKey?: string, deviceId?: string}} options
 */
function localQuotaAccountKey(options) {
  return normalizeClaudeLocalQuotaAccountKey(options.claudeLocalQuotaAccountKey)
    || hashKey('claude-local-quota', options.deviceId || os.hostname());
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

module.exports = { decodeLocalQuota, fenceClaudeTransport, isClaudeNetworkUrl, localQuotaAccountKey, normalizeClaudeLocalQuotaAccountKey, readLocalQuota };
