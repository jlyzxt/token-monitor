// @ts-check
'use strict';

const { isClaudeNetworkUrl } = require('../providers/claude/localQuota');

const HUB_QUOTA_PROVIDERS = Object.freeze(['claude', 'antigravity']);
const MAX_HUB_QUOTA_DEVICE_ID_LENGTH = 256;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

const ANTIGRAVITY_EXACT_HOSTS = new Set([
  'accounts.google.com',
  'oauth2.googleapis.com',
  'www.googleapis.com',
  'cloudcode-pa.googleapis.com',
  'daily-cloudcode-pa.googleapis.com',
  'daily-cloudcode-pa.sandbox.googleapis.com'
]);

const ANTIGRAVITY_DOMAIN_SUFFIXES = Object.freeze([
  '.cloudcode-pa.googleapis.com',
  '.cloudcode-pa.sandbox.googleapis.com'
]);

/**
 * @param {unknown} providerId
 * @returns {boolean}
 */
function isHubQuotaProvider(providerId) {
  return HUB_QUOTA_PROVIDERS.includes(/** @type {any} */ (String(providerId || '').trim().toLowerCase()));
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function normalizeHubQuotaDeviceId(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_HUB_QUOTA_DEVICE_ID_LENGTH || CONTROL_CHAR_PATTERN.test(trimmed)) return '';
  return trimmed;
}

/**
 * @param {string} [platform]
 * @returns {boolean}
 */
function isHubQuotaPlatformSupported(platform = process.platform) {
  return platform === 'win32';
}

/**
 * @param {Record<string, any> | null | undefined} settings
 * @param {string} [platform]
 * @returns {boolean}
 */
function isHubQuotaClientMode(settings, platform = process.platform) {
  return isHubQuotaPlatformSupported(platform) && settings?.hubMode === 'client';
}

/**
 * @param {Record<string, any> | null | undefined} settings
 * @param {string} providerId
 * @param {string} [platform]
 * @returns {boolean}
 */
function isHubQuotaSourceActive(settings, providerId, platform = process.platform) {
  if (!settings || typeof settings !== 'object') return false;
  const id = String(providerId || '').trim().toLowerCase();
  if (id === 'claude' && settings.claudeHubQuotaOnly === true) return true;
  if (id === 'antigravity' && settings.antigravityHubQuotaOnly === true) return true;
  if (!isHubQuotaClientMode(settings, platform)) return false;
  if (id === 'claude') return settings.claudeHubQuotaEnabled === true;
  if (id === 'antigravity') return settings.antigravityHubQuotaEnabled === true;
  return false;
}

/**
 * @param {Record<string, any> | null | undefined} settings
 * @param {string} providerId
 * @param {string} [platform]
 * @returns {string}
 */
function hubQuotaTargetDeviceId(settings, providerId, platform = process.platform) {
  if (!isHubQuotaSourceActive(settings, providerId, platform)) return '';
  const id = String(providerId || '').trim().toLowerCase();
  const key = id === 'claude' ? 'claudeHubQuotaDeviceId'
    : id === 'antigravity' ? 'antigravityHubQuotaDeviceId' : '';
  if (!key) return '';
  const target = normalizeHubQuotaDeviceId(settings?.[key]);
  if (!target) return '';
  const local = normalizeHubQuotaDeviceId(settings?.deviceId);
  if (local && target === local) return '';
  return target;
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isAntigravityNetworkUrl(value) {
  try {
    const raw = value instanceof URL
      ? value
      : new URL(String(value && typeof value === 'object' && 'url' in value ? value.url : value));
    const host = raw.hostname.toLowerCase().replace(/\.$/, '');
    if (ANTIGRAVITY_EXACT_HOSTS.has(host)) return true;
    return ANTIGRAVITY_DOMAIN_SUFFIXES.some((suffix) => host.endsWith(suffix));
  } catch (_) {
    return false;
  }
}

/**
 * @template {any[]} Args
 * @template Result
 * @param {(...args: Args) => Result} fetchFn
 * @param {{ blockClaude?: () => boolean, blockAntigravity?: () => boolean }} [options]
 * @returns {(...args: Args) => Result}
 */
function fenceProviderNetworkTransport(fetchFn, options = {}) {
  const { blockClaude, blockAntigravity } = options;
  return (/** @type {Args} */ ...args) => {
    if (blockClaude?.() && isClaudeNetworkUrl(args[0])) {
      throw Object.assign(new Error('Claude network access is disabled'), { status: 'unavailable' });
    }
    if (blockAntigravity?.() && isAntigravityNetworkUrl(args[0])) {
      throw Object.assign(new Error('Antigravity network access is disabled'), { status: 'unavailable' });
    }
    return fetchFn(...args);
  };
}

module.exports = {
  HUB_QUOTA_PROVIDERS,
  fenceProviderNetworkTransport,
  hubQuotaTargetDeviceId,
  isAntigravityNetworkUrl,
  isHubQuotaClientMode,
  isHubQuotaPlatformSupported,
  isHubQuotaProvider,
  isHubQuotaSourceActive,
  normalizeHubQuotaDeviceId
};
