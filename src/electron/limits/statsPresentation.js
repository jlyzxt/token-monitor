'use strict';

const { aggregateLimits, isProviderStale, normalizeLimitsSummary, projectLimitPlanLabels } = require('../../shared/limits/core');
const { DEFAULT_STALE_AFTER_MS } = require('../../shared/syncUploadInterval');
const { HUB_QUOTA_PROVIDERS, hubQuotaTargetDeviceId, isHubQuotaSourceActive } = require('../../shared/limits/hubQuotaSource');
const { isClaudeLocalWindowReset } = require('../../shared/providers/claude/localQuotaFreshness');
const { normalizeAntigravityQuotaSource, antigravityQuotaSourceAllows } = require('../../shared/providers/antigravity/quotaSource');

const OPENCODE_COMPONENT_PROVENANCE_DETAIL = 'managed';

function normalizeEnumId(value) {
  return String(value || '').trim().toLowerCase();
}

function normalizeDeviceId(value) {
  return String(value || '').trim();
}

function hasQuotaEstimate(provider) {
  return (Array.isArray(provider?.windows) && provider.windows.length > 0)
    || provider?.balance !== null && provider?.balance !== undefined
    || provider?.balanceUsd !== null && provider?.balanceUsd !== undefined;
}

function hasLocalQuotaEstimate(provider) {
  if (!hasQuotaEstimate(provider)) return false;
  if (normalizeEnumId(provider?.source) === 'local') return true;
  return (provider.windows || []).some((window) => normalizeEnumId(window?.source) === 'local');
}

function isLocalDeviceProvider(provider, options = {}) {
  if (typeof options.localDeviceProvider === 'boolean') return options.localDeviceProvider;
  const sourceDeviceId = normalizeDeviceId(provider?.sourceDeviceId);
  const localDeviceId = normalizeDeviceId(options.localDeviceId);
  if (sourceDeviceId) return Boolean(localDeviceId && sourceDeviceId === localDeviceId);
  // Older aggregate snapshots have no provenance. Preserve them in sync mode
  // rather than claiming they came from this device and hiding remote data.
  return options.syncActive !== true;
}

function isOpenCodeRemoteQuotaSource(value) {
  const source = normalizeEnumId(value);
  return source === 'web' || source === 'api' || source === 'oauth';
}

function windowIsLocalOrUnknown(window, provider) {
  const source = normalizeEnumId(window?.source);
  if (source) return source !== 'web';
  // Hubs released before component provenance preserve the provider source but
  // strip windows[].source. Only collectors carrying the compatibility marker
  // may use that envelope: pre-marker collectors emitted source:web for mixed
  // local/Web rows, so trusting their source would leak the local estimate.
  const hasCompatibilityMarker = normalizeEnumId(provider?.sourceDetail)
    === OPENCODE_COMPONENT_PROVENANCE_DETAIL;
  return !hasCompatibilityMarker || !isOpenCodeRemoteQuotaSource(provider?.source);
}

function projectLimitProviderForDisplay(provider, options = {}) {
  if (normalizeEnumId(provider?.provider) !== 'opencode'
    || options.opencodeLocalLimitsEnabled === true
    || !isLocalDeviceProvider(provider, options)
    || !hasQuotaEstimate(provider)) {
    return provider;
  }

  // New collectors identify every OpenCode window as Web or local. Older Hubs
  // strip that component provenance, so untagged windows fall back to the
  // provider-level source retained by the legacy schema.
  const windows = (provider.windows || []).filter((window) => !windowIsLocalOrUnknown(window, provider));
  const hasWebBalance = provider?.balance !== null && provider?.balance !== undefined
    || provider?.balanceUsd !== null && provider?.balanceUsd !== undefined;
  if (windows.length > 0 || hasWebBalance) {
    // Preserve the source and identity of an entirely remote reading.
    // Go API key and OAuth reads carry their own accountKey without a cookie.
    if (windows.length === (provider.windows || []).length
      && isOpenCodeRemoteQuotaSource(provider.source)) {
      return provider;
    }
    return {
      ...provider,
      // Once the local component is gone, its DB-path hash is not a valid Web
      // identity. Modern collectors preserve the Web identity independently;
      // legacy mixed snapshots fail closed instead of mislabelling that hash.
      accountKey: String(provider.webAccountKey || ''),
      source: 'web',
      windows
    };
  }

  return {
    ...provider,
    status: 'disabled',
    stale: false,
    windows: [],
    balance: null,
    balanceUsd: null
  };
}

function isLocalDeviceRecord(device, options = {}) {
  const localDeviceId = normalizeDeviceId(options.localDeviceId);
  if (localDeviceId) return normalizeDeviceId(device?.deviceId) === localDeviceId;
  return options.syncActive !== true;
}

function hidesLocalAntigravityReading(provider, options) {
  return normalizeEnumId(provider?.provider) === 'antigravity'
    && !antigravityQuotaSourceAllows(normalizeAntigravityQuotaSource(options.antigravityQuotaSource), normalizeEnumId(provider?.source))
    && isLocalDeviceProvider(provider, options);
}

function hidesLocalHubOnlyReading(provider, options) {
  const providerId = normalizeEnumId(provider?.provider);
  return HUB_QUOTA_PROVIDERS.includes(providerId)
    && isHubQuotaSourceActive(options, providerId, options.platform)
    && isLocalDeviceProvider(provider, options);
}

function hubQuotaStatusRow(providerId, { status, stale = false, hubQuotaState, deviceId = '', updatedAt = null }) {
  return {
    provider: providerId,
    accountKey: '',
    accountLabel: '',
    planLabel: '',
    accountName: '',
    accountEmail: '',
    workspaceKind: '',
    status,
    source: '',
    sourceDetail: '',
    sourceDeviceId: deviceId,
    stale,
    updatedAt,
    windows: [],
    balanceUsd: null,
    balance: null,
    resetCredits: null,
    region: '',
    hubQuotaOnly: true,
    hubQuotaState,
    hubQuotaDeviceId: deviceId
  };
}

function isHubQuotaUsableRow(row) {
  return row.status !== 'disabled'
    && row.status !== 'notConfigured'
    && ((Array.isArray(row.windows) && row.windows.length > 0)
      || (normalizeEnumId(row.provider) === 'claude'
        && normalizeEnumId(row.source) === 'local'
        && normalizeEnumId(row.sourceDetail) === 'reset')
      || (row.balanceUsd !== null && row.balanceUsd !== undefined)
      || (row.balance !== null && row.balance !== undefined));
}

function projectClaudeLocalResetWindows(provider, nowMs) {
  if (normalizeEnumId(provider?.provider) !== 'claude'
    || normalizeEnumId(provider?.source) !== 'local'
    || provider?.status === 'disabled'
    || provider?.status === 'notConfigured') {
    return provider;
  }
  const windows = Array.isArray(provider.windows) ? provider.windows : [];
  const activeWindows = [];
  const resetKinds = Array.isArray(provider.localResetKinds) ? [...provider.localResetKinds] : [];
  for (const window of windows) {
    if (isClaudeLocalWindowReset(window?.resetsAt, nowMs)) {
      const kind = normalizeEnumId(window?.kind);
      if (kind && !resetKinds.includes(kind)) resetKinds.push(kind);
    } else {
      activeWindows.push(window);
    }
  }
  const allReset = activeWindows.length === 0
    && (resetKinds.length > 0 || normalizeEnumId(provider.sourceDetail) === 'reset');
  const suppressResetNote = provider?.hubQuotaOnly === true
    && Boolean(provider?.hubQuotaState)
    && provider.hubQuotaState !== 'ok';
  const nextResetKinds = suppressResetNote ? [] : resetKinds;
  const nextAllReset = suppressResetNote ? false : allReset;
  if (activeWindows.length === windows.length
    && nextResetKinds.length === 0
    && !nextAllReset
    && !Array.isArray(provider.localResetKinds)
    && provider.localAllReset !== true) {
    return provider;
  }
  if (activeWindows.length === windows.length
    && Array.isArray(provider.localResetKinds)
    && provider.localResetKinds.length === nextResetKinds.length
    && provider.localAllReset === nextAllReset) {
    return provider;
  }
  return {
    ...provider,
    windows: activeWindows,
    localResetKinds: nextResetKinds,
    localAllReset: nextAllReset
  };
}

function statsHaveClaudeLocalRow(stats) {
  const isLocal = (row) => normalizeEnumId(row?.provider) === 'claude' && normalizeEnumId(row?.source) === 'local';
  if (Array.isArray(stats?.limits?.providers) && stats.limits.providers.some(isLocal)) return true;
  if (Array.isArray(stats?.devices)) {
    for (const device of stats.devices) {
      if (Array.isArray(device?.limits?.providers) && device.limits.providers.some(isLocal)) return true;
    }
  }
  return false;
}

function applyClaudeLocalResetProjection(stats, nowMs) {
  if (!stats || !statsHaveClaudeLocalRow(stats)) return stats;
  let next = stats;
  if (Array.isArray(stats.limits?.providers)) {
    let changed = false;
    const providers = stats.limits.providers.map((row) => {
      const projected = projectClaudeLocalResetWindows(row, nowMs);
      if (projected !== row) changed = true;
      return projected;
    });
    if (changed) next = { ...next, limits: { ...next.limits, providers } };
  }
  if (Array.isArray(stats.devices)) {
    let devicesChanged = false;
    const devices = stats.devices.map((device) => {
      const providers = device?.limits?.providers;
      if (!Array.isArray(providers)) return device;
      let changed = false;
      const nextProviders = providers.map((row) => {
        const projected = projectClaudeLocalResetWindows(row, nowMs);
        if (projected !== row) changed = true;
        return projected;
      });
      if (!changed) return device;
      devicesChanged = true;
      return { ...device, limits: { ...device.limits, providers: nextProviders } };
    });
    if (devicesChanged) next = { ...next, devices };
  }
  return next;
}

function projectHubOnlyProvider(stats, providerId, options, nowMs, staleAfterMs) {
  const targetDeviceId = hubQuotaTargetDeviceId(options, providerId, options.platform);
  const hubUrl = options.hubUrl === undefined ? undefined : String(options.hubUrl || '').trim();
  const hubConnected = options.hubConnected !== false && (hubUrl === undefined || Boolean(hubUrl));

  if (!targetDeviceId) {
    return [hubQuotaStatusRow(providerId, {
      status: hubConnected ? 'notConfigured' : 'unavailable',
      hubQuotaState: hubConnected ? 'unselected' : 'disconnected',
      deviceId: ''
    })];
  }

  const devices = Array.isArray(stats?.devices) ? stats.devices : [];
  const targetDevice = devices.find((device) => normalizeDeviceId(device?.deviceId) === targetDeviceId) || null;

  if (targetDevice) {
    const summary = normalizeLimitsSummary(targetDevice.limits);
    const singleDevice = {
      ...targetDevice,
      limits: {
        ...summary,
        providers: summary.providers.filter((provider) => provider.provider === providerId)
      }
    };
    const aggregated = aggregateLimits([singleDevice], staleAfterMs, nowMs).providers
      .filter((provider) => provider.provider === providerId && isHubQuotaUsableRow(provider));
    if (aggregated.length > 0) {
      return aggregated.map((row) => {
        const observedAtMs = Date.parse(row.updatedAt || '');
        const missingObservedAt = !Number.isFinite(observedAtMs);
        const stale = !hubConnected
          || missingObservedAt
          || row.stale === true
          || isProviderStale(row, summary, targetDevice, staleAfterMs, nowMs);
        const hubQuotaState = !hubConnected
          ? 'disconnected'
          : (stale ? 'expired' : (row.status === 'ok' ? 'ok' : 'noData'));
        return projectClaudeLocalResetWindows({
          ...row,
          sourceDeviceId: targetDeviceId,
          stale,
          hubQuotaOnly: true,
          hubQuotaDeviceId: targetDeviceId,
          hubQuotaState
        }, nowMs);
      });
    }
  }

  if (!hubConnected) {
    return [hubQuotaStatusRow(providerId, {
      status: 'unavailable',
      hubQuotaState: 'disconnected',
      deviceId: targetDeviceId
    })];
  }
  if (!targetDevice) {
    return [hubQuotaStatusRow(providerId, {
      status: 'noSyncedData',
      hubQuotaState: 'deviceMissing',
      deviceId: targetDeviceId
    })];
  }
  const deviceStale = targetDevice.stale === true;
  return [hubQuotaStatusRow(providerId, {
    status: 'noSyncedData',
    stale: deviceStale,
    hubQuotaState: deviceStale ? 'expired' : 'noData',
    deviceId: targetDeviceId
  })];
}

function projectProviders(providers, options, changedProviders) {
  let changed = false;
  const visible = providers.flatMap((provider) => {
    if (hidesLocalHubOnlyReading(provider, options)) {
      changed = true;
      changedProviders?.add(normalizeEnumId(provider?.provider));
      return [];
    }
    if (hidesLocalAntigravityReading(provider, options)) {
      changed = true;
      changedProviders?.add('antigravity');
      return [];
    }
    const projected = projectLimitProviderForDisplay(provider, options);
    if (projected !== provider) {
      changed = true;
      changedProviders?.add('opencode');
    }
    return [projected];
  });
  return changed ? visible : providers;
}

function projectDeviceForDisplay(device, options, changedProviders) {
  const providers = device?.limits?.providers;
  if (!Array.isArray(providers) || !isLocalDeviceRecord(device, options)) return device;
  const visibleProviders = projectProviders(providers, { ...options, localDeviceProvider: true }, changedProviders);
  if (visibleProviders === providers) return device;
  return { ...device, limits: { ...device.limits, providers: visibleProviders } };
}

function projectionNowMs(stats, options = {}) {
  if (Number.isFinite(options.nowMs)) return options.nowMs;
  const timestamp = Date.parse(stats?.limits?.updatedAt || stats?.updatedAt || '');
  return Number.isFinite(timestamp) ? timestamp : Date.now();
}

function projectionStaleAfterMs(stats) {
  if (Number.isFinite(stats?.staleAfterMs)) return stats.staleAfterMs;
  // Old Hubs do not publish their threshold. Reuse the shared Hub default so
  // re-aggregation cannot stale a candidate sooner than the Hub that supplied
  // it; interval-synced devices can still extend this floor independently.
  return DEFAULT_STALE_AFTER_MS;
}

function replaceProviders(currentProviders, aggregateProviders, providerId) {
  const replacements = (aggregateProviders || [])
    .filter((provider) => normalizeEnumId(provider?.provider) === providerId);
  const providers = [];
  let inserted = false;
  for (const provider of currentProviders || []) {
    if (normalizeEnumId(provider?.provider) !== providerId) {
      providers.push(provider);
      continue;
    }
    if (!inserted) providers.push(...replacements);
    inserted = true;
  }
  if (!inserted) providers.push(...replacements);
  return providers;
}

function projectAggregateProviders(stats, options = {}) {
  const providers = stats?.limits?.providers;
  if (!Array.isArray(providers)) return stats;
  const visibleProviders = projectProviders(providers, options);
  if (visibleProviders === providers) return stats;
  return { ...stats, limits: { ...stats.limits, providers: visibleProviders } };
}

function projectQuotaSources(stats, options) {
  const activeHubProviders = HUB_QUOTA_PROVIDERS.filter((providerId) => (
    isHubQuotaSourceActive(options, providerId, options.platform)
  ));
  if (!Array.isArray(stats?.devices)) {
    const base = projectAggregateProviders(stats, options);
    if (activeHubProviders.length === 0) return base;
    const nowMs = projectionNowMs(stats, options);
    const staleAfterMs = projectionStaleAfterMs(stats);
    let providers = Array.isArray(base?.limits?.providers) ? base.limits.providers : [];
    for (const providerId of activeHubProviders) {
      const hubRows = projectHubOnlyProvider(stats, providerId, options, nowMs, staleAfterMs);
      providers = replaceProviders(providers, hubRows, providerId);
    }
    return {
      ...(base || {}),
      limits: {
        ...(base?.limits || {}),
        providers
      }
    };
  }

  const changedProviders = new Set();
  const visibleDevices = stats.devices.map(device => projectDeviceForDisplay(device, options, changedProviders));
  // A Hub snapshot can still carry an aggregate from the previous source mode.
  if (stats.limits?.providers?.some(provider => hidesLocalAntigravityReading(provider, options))) {
    changedProviders.add('antigravity');
  }
  for (const providerId of activeHubProviders) {
    if (stats.limits?.providers?.some(provider => hidesLocalHubOnlyReading(provider, options) && normalizeEnumId(provider?.provider) === providerId)) {
      changedProviders.add(providerId);
    }
  }
  if (changedProviders.size === 0 && activeHubProviders.length === 0) return stats;

  const nowMs = projectionNowMs(stats, options);
  const staleAfterMs = projectionStaleAfterMs(stats);
  let providers = stats?.limits?.providers;
  let updatedAt = stats?.limits?.updatedAt;

  const nonHubChanged = [...changedProviders].filter((providerId) => !activeHubProviders.includes(providerId));
  if (nonHubChanged.length > 0) {
    const limits = aggregateLimits(visibleDevices, staleAfterMs, nowMs);
    updatedAt = limits.updatedAt;
    for (const providerId of nonHubChanged) providers = replaceProviders(providers, limits.providers, providerId);
  }
  for (const providerId of activeHubProviders) {
    const hubRows = projectHubOnlyProvider(stats, providerId, options, nowMs, staleAfterMs);
    providers = replaceProviders(providers, hubRows, providerId);
  }
  return {
    ...stats,
    devices: visibleDevices,
    limits: {
      ...stats.limits,
      updatedAt,
      providers
    }
  };
}

function projectLimitStatsForDisplay(stats, options = {}) {
  const projected = projectQuotaSources(stats, options);
  const nowMs = projectionNowMs(stats, options);
  return projectLimitPlanLabels(applyClaudeLocalResetProjection(projected, nowMs), options.accountPresentation);
}

module.exports = {
  hasLocalQuotaEstimate,
  isLocalDeviceProvider,
  projectLimitProviderForDisplay,
  projectLimitStatsForDisplay
};
