'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { createLimitsHistoryStore } = require('../../src/electron/limits/historyStore');
const { projectLimitStatsForDisplay } = require('../../src/electron/limits/statsPresentation');
const { createServiceStatusClient } = require('../../src/electron/serviceStatus');
const { classifySettingsChange, limitsConfigFromSettings, usageConfigFromSettings } = require('../../src/electron/runtimeConfig');
const { aggregateLimits } = require('../../src/shared/limits/core');
const { probeLimitProvider } = require('../../src/shared/limits/collector');
const { createLimitsRuntime } = require('../../src/shared/limits/runtime');
const {
  fenceProviderNetworkTransport,
  hubQuotaTargetDeviceId,
  isAntigravityNetworkUrl,
  isHubQuotaSourceActive,
  normalizeHubQuotaDeviceId
} = require('../../src/shared/limits/hubQuotaSource');
const { fetchClaudeAccountsLimits, fetchClaudeLimits } = require('../../src/shared/providers/claude/limits');
const { fetchAntigravityLimits } = require('../../src/shared/providers/antigravity/limits');
const { createDefaultSettings } = require('../../src/electron/settings/defaults.mts');
const { planSettingsPublication } = require('../../src/electron/settings/publication.mts');
const { rendererSettings } = require('../fixtures/rendererSettings');
const { MESSAGES } = require('../../src/electron/renderer/i18n');

const ROOT = path.resolve(__dirname, '../..');
const BASE_MS = Date.parse('2026-12-21T12:00:00.000Z');
const RESET_ISO = '2026-12-22T00:00:00.000Z';
const MAC_ID = 'mac-hub-host-001';
const SECOND_ID = 'linux-peer-002';
const WIN_ID = 'win-client-003';
const CLAUDE_ACCOUNT_KEY = 'sha256:' + 'c'.repeat(64);
const AG_ACCOUNT_KEY = 'sha256:' + 'a'.repeat(64);

function claudeRow(overrides = {}) {
  return {
    provider: 'claude',
    accountKey: CLAUDE_ACCOUNT_KEY,
    accountLabel: 'Max',
    source: 'local',
    status: 'ok',
    updatedAt: new Date(BASE_MS - 2 * 60_000).toISOString(),
    windows: [
      { kind: 'session', windowMinutes: 300, usedPercent: 18, resetsAt: RESET_ISO },
      { kind: 'weekly', windowMinutes: 10_080, usedPercent: 42, resetsAt: RESET_ISO }
    ],
    ...overrides
  };
}

function antigravityRow(overrides = {}) {
  return {
    provider: 'antigravity',
    accountKey: AG_ACCOUNT_KEY,
    accountEmail: 'user@example.com',
    accountLabel: 'Pro',
    source: 'cli',
    status: 'ok',
    updatedAt: new Date(BASE_MS - 60_000).toISOString(),
    windows: [
      { kind: 'weekly', label: 'Gemini Weekly', usedPercent: 25, resetsAt: RESET_ISO }
    ],
    ...overrides
  };
}

function codexRow(overrides = {}) {
  return {
    provider: 'codex',
    accountKey: 'codex-local-key',
    source: 'rpc',
    status: 'ok',
    updatedAt: new Date(BASE_MS).toISOString(),
    windows: [
      { kind: 'session', windowMinutes: 300, usedPercent: 11, resetsAt: RESET_ISO }
    ],
    ...overrides
  };
}

function makeDevice(deviceId, providers, extra = {}) {
  const updatedAt = extra.updatedAt || new Date(BASE_MS).toISOString();
  return {
    deviceId,
    hostname: extra.hostname || deviceId,
    updatedAt,
    receivedAt: extra.receivedAt || updatedAt,
    stale: false,
    limits: {
      updatedAt,
      refreshMs: 5 * 60_000,
      providers,
      ...(extra.limits || {})
    },
    ...extra
  };
}

function makeStats(devices, nowMs = BASE_MS, staleAfterMs = 10 * 60_000) {
  const emptyPeriod = { totalTokens: 0, costUsd: 0, clients: {}, clientCosts: {}, models: {}, modelCosts: {} };
  return {
    updatedAt: new Date(nowMs).toISOString(),
    staleAfterMs,
    periods: { today: emptyPeriod, month: emptyPeriod, allTime: emptyPeriod },
    devices,
    limits: aggregateLimits(devices, staleAfterMs, nowMs)
  };
}

function winHubOptions(overrides = {}) {
  return {
    platform: 'win32',
    hubMode: 'client',
    hubUrl: 'https://mac-hub.local:17321',
    hubConnected: true,
    localDeviceId: WIN_ID,
    deviceId: WIN_ID,
    syncActive: true,
    claudeHubQuotaEnabled: true,
    claudeHubQuotaDeviceId: MAC_ID,
    antigravityHubQuotaEnabled: true,
    antigravityHubQuotaDeviceId: MAC_ID,
    nowMs: BASE_MS,
    ...overrides
  };
}

test('defaults stay off and Hub-only mode activates only on Windows Hub client', () => {
  const defaults = createDefaultSettings({ env: {}, platform: 'win32', getDefaultDeviceId: () => WIN_ID });
  assert.equal(defaults.claudeHubQuotaEnabled, false);
  assert.equal(defaults.claudeHubQuotaDeviceId, '');
  assert.equal(defaults.antigravityHubQuotaEnabled, false);
  assert.equal(defaults.antigravityHubQuotaDeviceId, '');

  const enabled = {
    hubMode: 'client',
    deviceId: WIN_ID,
    claudeHubQuotaEnabled: true,
    claudeHubQuotaDeviceId: MAC_ID,
    antigravityHubQuotaEnabled: true,
    antigravityHubQuotaDeviceId: MAC_ID
  };
  assert.equal(isHubQuotaSourceActive(enabled, 'claude', 'win32'), true);
  assert.equal(isHubQuotaSourceActive(enabled, 'antigravity', 'win32'), true);
  assert.equal(hubQuotaTargetDeviceId(enabled, 'claude', 'win32'), MAC_ID);
  assert.equal(hubQuotaTargetDeviceId({ ...enabled, claudeHubQuotaDeviceId: WIN_ID }, 'claude', 'win32'), '');

  for (const platform of ['darwin', 'linux']) {
    assert.equal(isHubQuotaSourceActive(enabled, 'claude', platform), false);
    assert.equal(isHubQuotaSourceActive(enabled, 'antigravity', platform), false);
  }
  for (const hubMode of ['local', 'host', 'icloud']) {
    assert.equal(isHubQuotaSourceActive({ ...enabled, hubMode }, 'claude', 'win32'), false);
    assert.equal(isHubQuotaSourceActive({ ...enabled, hubMode }, 'antigravity', 'win32'), false);
  }
  assert.equal(normalizeHubQuotaDeviceId('  mac-1  '), 'mac-1');
  assert.equal(normalizeHubQuotaDeviceId('bad\nid'), '');
  assert.equal(normalizeHubQuotaDeviceId('x'.repeat(257)), '');
});

test('projection selects exact deviceId only, never guesses by hostname, and strips old local rows', () => {
  const macClaude = claudeRow({ windows: [{ kind: 'weekly', windowMinutes: 10_080, usedPercent: 33, resetsAt: RESET_ISO }] });
  const macAg = antigravityRow({ windows: [{ kind: 'weekly', label: 'Gemini Weekly', usedPercent: 44, resetsAt: RESET_ISO }] });
  const peerClaude = claudeRow({ accountKey: 'sha256:' + 'b'.repeat(64), windows: [{ kind: 'weekly', windowMinutes: 10_080, usedPercent: 99, resetsAt: RESET_ISO }] });
  const peerAg = antigravityRow({ accountKey: 'sha256:' + 'd'.repeat(64), windows: [{ kind: 'weekly', label: 'Gemini Weekly', usedPercent: 88, resetsAt: RESET_ISO }] });
  const winOldClaude = claudeRow({ accountKey: 'win-old-claude', source: 'oauth', updatedAt: new Date(BASE_MS).toISOString(), windows: [{ kind: 'weekly', usedPercent: 77 }] });
  const winOldAg = antigravityRow({ accountKey: 'win-old-ag', source: 'cli', updatedAt: new Date(BASE_MS).toISOString(), windows: [{ kind: 'weekly', label: 'Gemini Weekly', usedPercent: 66 }] });
  const winCodex = codexRow();

  const stats = makeStats([
    makeDevice(MAC_ID, [macClaude, macAg], { hostname: 'Mac-Studio' }),
    makeDevice(SECOND_ID, [peerClaude, peerAg], { hostname: MAC_ID }),
    makeDevice(MAC_ID.toUpperCase(), [peerClaude], { hostname: 'Case-Mismatch' }),
    makeDevice(WIN_ID, [winOldClaude, winOldAg, winCodex], { hostname: 'Win-PC' })
  ]);

  const projected = projectLimitStatsForDisplay(stats, winHubOptions());
  const claudeRows = projected.limits.providers.filter((p) => p.provider === 'claude');
  const agRows = projected.limits.providers.filter((p) => p.provider === 'antigravity');
  const codexRows = projected.limits.providers.filter((p) => p.provider === 'codex');

  assert.equal(claudeRows.length, 1);
  assert.equal(claudeRows[0].sourceDeviceId, MAC_ID);
  assert.equal(claudeRows[0].windows[0].usedPercent, 33);
  assert.equal(claudeRows[0].hubQuotaOnly, true);
  assert.equal(claudeRows[0].hubQuotaState, 'ok');
  assert.equal(claudeRows[0].stale, false);

  assert.equal(agRows.length, 1);
  assert.equal(agRows[0].sourceDeviceId, MAC_ID);
  assert.equal(agRows[0].windows[0].usedPercent, 44);
  assert.equal(agRows[0].hubQuotaOnly, true);
  assert.equal(agRows[0].hubQuotaState, 'ok');

  // Windows old local Claude/Antigravity rows are hidden, Codex stays untouched.
  const localDevice = projected.devices.find((d) => d.deviceId === WIN_ID);
  assert.deepEqual(localDevice.limits.providers.map((p) => p.provider), ['codex']);
  assert.equal(codexRows.length, 1);
  assert.equal(codexRows[0].sourceDeviceId, WIN_ID);
  assert.equal(codexRows[0].windows[0].usedPercent, 11);

  // Never matches hostname when deviceId is missing.
  const byHostOnly = projectLimitStatsForDisplay(stats, winHubOptions({ claudeHubQuotaDeviceId: 'Mac-Studio' }));
  const missingHostRow = byHostOnly.limits.providers.find((p) => p.provider === 'claude');
  assert.equal(missingHostRow.hubQuotaState, 'deviceMissing');
  assert.deepEqual(missingHostRow.windows, []);
});

test('missing quota, vanished device, Hub disconnect, and expiry never fall back to local data', () => {
  const macClaudeOld = claudeRow({ updatedAt: new Date(BASE_MS - 16 * 60_000).toISOString() });
  const macAgOld = antigravityRow({ updatedAt: new Date(BASE_MS - 20 * 60_000).toISOString() });
  const winFreshClaude = claudeRow({ accountKey: 'win-fresh', source: 'oauth', updatedAt: new Date(BASE_MS).toISOString() });
  const winFreshAg = antigravityRow({ accountKey: 'win-fresh-ag', source: 'cli', updatedAt: new Date(BASE_MS).toISOString() });

  // 1. Claude local quota stays fresh past 15m while windows have not reset; Antigravity still expires.
  const expiredStats = makeStats([
    makeDevice(MAC_ID, [macClaudeOld, macAgOld], { updatedAt: new Date(BASE_MS).toISOString(), receivedAt: new Date(BASE_MS).toISOString() }),
    makeDevice(WIN_ID, [winFreshClaude, winFreshAg])
  ]);
  const expiredView = projectLimitStatsForDisplay(expiredStats, winHubOptions({ nowMs: BASE_MS }));
  const expClaude = expiredView.limits.providers.find((p) => p.provider === 'claude');
  const expAg = expiredView.limits.providers.find((p) => p.provider === 'antigravity');
  assert.equal(expClaude.stale, false);
  assert.equal(expClaude.hubQuotaState, 'ok');
  assert.equal(expClaude.updatedAt, macClaudeOld.updatedAt);
  assert.equal(expAg.stale, true);
  assert.equal(expAg.hubQuotaState, 'expired');
  assert.equal(expAg.updatedAt, macAgOld.updatedAt);

  // 2. Mac has no Claude/Antigravity quota -> noData, no fallback to second device or Windows.
  const emptyMacStats = makeStats([
    makeDevice(MAC_ID, []),
    makeDevice(SECOND_ID, [claudeRow(), antigravityRow()]),
    makeDevice(WIN_ID, [winFreshClaude, winFreshAg])
  ]);
  const noDataView = projectLimitStatsForDisplay(emptyMacStats, winHubOptions());
  for (const id of ['claude', 'antigravity']) {
    const row = noDataView.limits.providers.find((p) => p.provider === id);
    assert.equal(row.hubQuotaState, 'noData');
    assert.equal(row.status, 'noSyncedData');
    assert.deepEqual(row.windows, []);
  }

  // 3. Target device missing after switching Hub.
  const otherHubStats = makeStats([makeDevice(SECOND_ID, [claudeRow(), antigravityRow()])]);
  const missingView = projectLimitStatsForDisplay(otherHubStats, winHubOptions());
  for (const id of ['claude', 'antigravity']) {
    const row = missingView.limits.providers.find((p) => p.provider === id);
    assert.equal(row.hubQuotaState, 'deviceMissing');
    assert.equal(row.sourceDeviceId, MAC_ID);
    assert.deepEqual(row.windows, []);
  }

  // 4. Hub disconnected preserves last original updatedAt as stale/disconnected.
  const freshStats = makeStats([makeDevice(MAC_ID, [claudeRow(), antigravityRow()])]);
  const disconnectedView = projectLimitStatsForDisplay(freshStats, winHubOptions({ hubConnected: false }));
  for (const id of ['claude', 'antigravity']) {
    const row = disconnectedView.limits.providers.find((p) => p.provider === id);
    assert.equal(row.hubQuotaState, 'disconnected');
    assert.equal(row.stale, true);
  }

  // 5. Cold start before first Hub payload (no devices array) still emits Hub-only status.
  const cold = projectLimitStatsForDisplay({ limits: { providers: [winFreshClaude, winFreshAg, codexRow()] } }, winHubOptions({ hubConnected: false }));
  assert.equal(cold.limits.providers.find((p) => p.provider === 'claude').hubQuotaState, 'disconnected');
  assert.equal(cold.limits.providers.find((p) => p.provider === 'antigravity').hubQuotaState, 'disconnected');
  assert.equal(cold.limits.providers.find((p) => p.provider === 'codex').windows[0].usedPercent, 11);

  // 6. Unselected deviceId reports unselected.
  const unselected = projectLimitStatsForDisplay(freshStats, winHubOptions({ claudeHubQuotaDeviceId: '', antigravityHubQuotaDeviceId: '' }));
  assert.equal(unselected.limits.providers.find((p) => p.provider === 'claude').hubQuotaState, 'unselected');
  assert.equal(unselected.limits.providers.find((p) => p.provider === 'antigravity').hubQuotaState, 'unselected');
});

test('runtime, collector, and provider fetchers hard-block local Claude/Antigravity probes and abort in-flight requests on switch', async (t) => {
  const calls = [];
  const forbidden = (label) => () => {
    calls.push(label);
    throw new Error(`Forbidden local call: ${label}`);
  };
  const deps = {
    env: { CLAUDE_WEB_COOKIE: 'ignored', CLAUDE_CODE_OAUTH_TOKEN: 'ignored' },
    fetch: forbidden('fetch'),
    claudeWebFetch: forbidden('claudeWebFetch'),
    resolveClaudeWebCredential: forbidden('resolveClaudeWebCredential'),
    readFile: forbidden('readFile'),
    spawn: forbidden('spawn'),
    runClaudeUsageCli: forbidden('runClaudeUsageCli'),
    runClaudeAuthStatus: forbidden('runClaudeAuthStatus'),
    runClaudeVersion: forbidden('runClaudeVersion'),
    antigravityProbe: forbidden('antigravityProbe'),
    antigravityCliQuota: forbidden('antigravityCliQuota')
  };

  const options = {
    limitProviders: 'claude,antigravity,codex',
    claudeHubQuotaOnly: true,
    antigravityHubQuotaOnly: true,
    previousLimits: { providers: [claudeRow(), antigravityRow(), codexRow()] }
  };

  // Direct collector & provider fetcher blocks.
  assert.deepEqual(await probeLimitProvider('claude', options, {}, deps), []);
  assert.deepEqual(await probeLimitProvider('antigravity', options, {}, deps), []);
  assert.deepEqual(await fetchClaudeAccountsLimits(options, deps), []);
  assert.equal((await fetchClaudeLimits(options, deps)).status, 'disabled');
  assert.deepEqual(await fetchAntigravityLimits(options, deps), []);

  // Runtime never seeds old local Claude/Antigravity rows and never probes them, while Codex keeps running.
  const probedProviders = [];
  const runtime = createLimitsRuntime(options, {
    autoStart: false,
    autoRetry: false,
    now: () => BASE_MS,
    probeProvider: async (provider) => {
      probedProviders.push(provider);
      if (provider !== 'codex') throw new Error(`Should never probe ${provider}`);
      return [codexRow()];
    }
  });
  t.after(() => runtime.stop());
  assert.deepEqual(runtime.getSnapshot().providers.map((p) => p.provider), ['codex']);
  await runtime.refresh({}, 'startup');
  await runtime.refresh({ provider: 'claude' }, 'manual');
  await runtime.refresh({ provider: 'antigravity' }, 'manual');
  await runtime.refresh({}, 'interval');
  assert.deepEqual(probedProviders, ['codex', 'codex']);
  assert.deepEqual(runtime.getSnapshot().providers.map((p) => p.provider), ['codex']);

  // Switching from local mode to Hub-only mode aborts in-flight probes and discards late responses.
  let startedClaude;
  let startedAg;
  let resolveClaude;
  let resolveAg;
  const bothStarted = Promise.all([
    new Promise((resolve) => { startedClaude = resolve; }),
    new Promise((resolve) => { startedAg = resolve; })
  ]);
  const signals = {};
  const switching = createLimitsRuntime({
    limitProviders: 'claude,antigravity',
    claudeHubQuotaOnly: false,
    antigravityHubQuotaOnly: false
  }, {
    autoStart: false,
    autoRetry: false,
    now: () => BASE_MS,
    probeProvider: (provider, _cfg, ctx) => {
      signals[provider] = ctx.signal;
      if (provider === 'claude') {
        startedClaude();
        return new Promise((resolve) => { resolveClaude = resolve; });
      }
      startedAg();
      return new Promise((resolve) => { resolveAg = resolve; });
    }
  });
  t.after(() => switching.stop());

  const pendingClaude = switching.refresh({ provider: 'claude' }, 'manual');
  const pendingAg = switching.refresh({ provider: 'antigravity' }, 'manual');
  await bothStarted;
  switching.reconfigure({ claudeHubQuotaOnly: true, antigravityHubQuotaOnly: true });
  assert.equal(signals.claude.aborted, true);
  assert.equal(signals.antigravity.aborted, true);
  resolveClaude([claudeRow()]);
  resolveAg([antigravityRow()]);
  assert.equal((await pendingClaude).superseded, true);
  assert.equal((await pendingAg).superseded, true);
  assert.deepEqual(switching.getSnapshot().providers, []);
  assert.deepEqual(calls, []);
});

test('transport fence and service status block Claude and Antigravity hosts while leaving other services working', async () => {
  let blockClaude = false;
  let blockAntigravity = false;
  const requested = [];
  const fetch = fenceProviderNetworkTransport(async (url) => {
    requested.push(String(url));
    return { ok: true, json: async () => ({ status: { indicator: 'none' } }) };
  }, { blockClaude: () => blockClaude, blockAntigravity: () => blockAntigravity });

  const statusClient = createServiceStatusClient({
    fetchImpl: fetch,
    isProviderEnabled: (id) => id !== 'claude' || !blockClaude
  });

  blockClaude = true;
  blockAntigravity = true;
  for (const url of [
    'https://api.anthropic.com/api/oauth/usage',
    'https://claude.ai/api/organizations',
    'https://console.anthropic.com/v1/oauth/token',
    'https://accounts.google.com/o/oauth2/v2/auth',
    'https://oauth2.googleapis.com/token',
    'https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels',
    'https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:loadCodeAssist'
  ]) {
    assert.throws(() => fetch(url), { status: 'unavailable' }, url);
  }
  // Gemini web quota is unrelated to Antigravity and stays allowed.
  assert.equal(isAntigravityNetworkUrl('https://gemini.google.com/usage'), false);
  await fetch('https://gemini.google.com/usage');
  await statusClient.getServiceStatus({ providerIds: ['claude', 'openai'], force: true });
  assert.deepEqual(requested.map((u) => new URL(u).hostname), ['gemini.google.com', 'status.openai.com']);
});

test('native SQLite history records valid Hub snapshots once, skips expired/disconnected, and isolates devices/Hubs/accounts', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'win-hub-quota-history-'));
  let now = BASE_MS;
  const store = createLimitsHistoryStore(path.join(dir, 'limits-history.sqlite'), { now: () => now });
  t.after(async () => {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Seed a local Windows Claude row under the same accountKey — Hub-only must NOT adopt it.
  const localPrior = claudeRow({ source: 'oauth', sourceDeviceId: WIN_ID, updatedAt: new Date(BASE_MS - 30 * 60_000).toISOString(), windows: [{ kind: 'weekly', windowMinutes: 10_080, usedPercent: 5, resetsAt: RESET_ISO }] });
  await store.record('local|none', { refreshMs: 300_000, providers: [localPrior] });

  const obs1 = BASE_MS - 2 * 60_000;
  const obs2 = BASE_MS + 4 * 60_000;
  const stats1 = makeStats([makeDevice(MAC_ID, [claudeRow({ updatedAt: new Date(obs1).toISOString(), windows: [{ kind: 'weekly', windowMinutes: 10_080, usedPercent: 20, resetsAt: RESET_ISO }] })])]);
  const proj1 = projectLimitStatsForDisplay(stats1, winHubOptions({ nowMs: BASE_MS }));
  const row1 = proj1.limits.providers.find((p) => p.provider === 'claude');
  await store.record('client|https://hub-a.local', proj1.limits);
  // Duplicate sync of exact same observation does not duplicate.
  await store.record('client|https://hub-a.local', proj1.limits);

  // Disconnected snapshots do not write points; Claude local snapshots stay valid past 15m (within resetsAt).
  const disc1 = projectLimitStatsForDisplay(stats1, winHubOptions({ hubConnected: false, nowMs: BASE_MS }));
  await store.record('client|https://hub-a.local', disc1.limits);
  const later1 = projectLimitStatsForDisplay(stats1, winHubOptions({ nowMs: obs1 + 15 * 60_000 }));
  assert.equal(later1.limits.providers.find((p) => p.provider === 'claude').stale, false);
  await store.record('client|https://hub-a.local', later1.limits);

  // New valid observation appends cleanly.
  now = obs2 + 60_000;
  const stats2 = makeStats([makeDevice(MAC_ID, [claudeRow({ updatedAt: new Date(obs2).toISOString(), windows: [{ kind: 'weekly', windowMinutes: 10_080, usedPercent: 28, resetsAt: RESET_ISO }] })])], now);
  const proj2 = projectLimitStatsForDisplay(stats2, winHubOptions({ nowMs: now }));
  await store.record('client|https://hub-a.local', proj2.limits);

  const hubAResult = await store.query('client|https://hub-a.local', row1);
  const weekly = hubAResult.windows.find((w) => w.window.kind === 'weekly');
  assert.deepEqual(weekly.points.map((p) => p.value), [20, 28]);

  // Different deviceId on the same Hub has an isolated empty history.
  const otherDeviceRow = { ...row1, sourceDeviceId: SECOND_ID, hubQuotaDeviceId: SECOND_ID };
  const otherDeviceHistory = await store.query('client|https://hub-a.local', otherDeviceRow);
  assert.deepEqual(otherDeviceHistory.windows.find((w) => w.window.kind === 'weekly').points, []);

  // Different Hub URL has an isolated empty history.
  const otherHubHistory = await store.query('client|https://hub-b.local', row1);
  assert.deepEqual(otherHubHistory.windows.find((w) => w.window.kind === 'weekly').points, []);

  // Different account on the same Mac deviceId has an isolated empty history.
  const otherAccountRow = { ...row1, accountKey: 'sha256:' + 'f'.repeat(64) };
  const otherAccountHistory = await store.query('client|https://hub-a.local', otherAccountRow);
  assert.deepEqual(otherAccountHistory.windows.find((w) => w.window.kind === 'weekly').points, []);
});

test('main-process manual Hub-only refresh reads only from configured mock Hub and blocks account/credential IPCs', async (t) => {
  let hubRequests = 0;
  const server = http.createServer((req, res) => {
    hubRequests += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(makeStats([makeDevice(MAC_ID, [claudeRow(), antigravityRow()])])));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const addr = server.address();
  const hubUrl = `http://127.0.0.1:${addr.port}`;

  const mainSource = fs.readFileSync(path.join(ROOT, 'src/electron/main.js'), 'utf8');
  const start = mainSource.indexOf('async function refreshLimitProvider(');
  const end = mainSource.indexOf('\n// The limits probes running right now', start);
  const refreshFn = mainSource.slice(start, end);
  const pushes = [];
  let localRefreshes = 0;
  const refreshLimitProvider = vm.runInNewContext(`${refreshFn}\nrefreshLimitProvider`, {
    parseLimitProviders: (v) => String(v || '').split(',').filter(Boolean),
    claudeHubQuotaOnly: () => true,
    antigravityHubQuotaOnly: () => true,
    effectiveHubConfig: () => ({ url: hubUrl }),
    fetchStats: async ({ force }) => {
      assert.equal(force, false);
      const response = await fetch(`${hubUrl}/api/stats`);
      return response.json();
    },
    sendPush: (payload) => pushes.push(payload),
    deviceRuntimeHandle: { refreshLimits: () => { localRefreshes += 1; } },
    runLimitInvalidation: () => { localRefreshes += 1; },
    limitAccountRefreshScope: (p) => ({ provider: p }),
    limitRefreshOutcome: () => ({ ok: true })
  });

  assert.deepEqual({ ...(await refreshLimitProvider('claude')) }, { ok: true });
  assert.deepEqual({ ...(await refreshLimitProvider('antigravity')) }, { ok: true });
  assert.equal(hubRequests, 2);
  assert.equal(localRefreshes, 0);
  assert.equal(pushes.length, 2);

  // Guard checks on main.js IPC handlers.
  assert.match(mainSource, /ipcMain\.handle\('antigravity:addAccount', \(\) => antigravityHubQuotaOnly\(\)/);
  assert.match(mainSource, /ipcMain\.handle\('claude:saveWebAccount', \(_event, values\) => claudeLocalNetworkBlocked\(\)/);
  assert.match(mainSource, /if \(\(providerId === 'claude' && claudeLocalNetworkBlocked\(\)\)\s*\|\| \(providerId === 'antigravity' && antigravityHubQuotaOnly\(\)\)\) return \{ ok: false, saved: false \};/);
  assert.match(mainSource, /ipcMain\.handle\('limits:listOrganizationChoices', \(_event, providerId\) => providerId === 'claude' && claudeLocalNetworkBlocked\(\)/);
  assert.match(mainSource, /if \(\(operation === 'add' \|\| operation === 'replace'\)/);
  assert.match(mainSource, /if \(antigravityHubQuotaOnly\(\) && isAntigravityNetworkUrl\(url\)\) return \{ ok: false, error: 'Antigravity network access is disabled' \};/);
});

test('settings classification, publication, renderer projection, and i18n keys preserve usage settings and isolate Windows test build', () => {
  const prev = {
    hubMode: 'client',
    deviceId: WIN_ID,
    clients: 'claude,codex',
    historyEnabled: true,
    claudeHubQuotaEnabled: false,
    claudeHubQuotaDeviceId: '',
    antigravityHubQuotaEnabled: false,
    antigravityHubQuotaDeviceId: ''
  };
  const next = {
    ...prev,
    claudeHubQuotaEnabled: true,
    claudeHubQuotaDeviceId: MAC_ID,
    antigravityHubQuotaEnabled: true,
    antigravityHubQuotaDeviceId: MAC_ID
  };
  const change = classifySettingsChange(prev, next);
  assert.equal(change.limitsReconfigure, true);
  assert.equal(change.usageStructural, false);
  assert.deepEqual(usageConfigFromSettings(prev), usageConfigFromSettings(next));
  assert.equal(planSettingsPublication(prev, next, {}).refreshStats, true);

  const winCfg = limitsConfigFromSettings(next, { platform: 'win32' });
  assert.equal(winCfg.claudeHubQuotaOnly, true);
  assert.equal(winCfg.antigravityHubQuotaOnly, true);
  assert.equal(winCfg.claudeHubQuotaDeviceId, MAC_ID);
  assert.equal(winCfg.antigravityHubQuotaDeviceId, MAC_ID);

  const macCfg = limitsConfigFromSettings(next, { platform: 'darwin' });
  assert.equal(macCfg.claudeHubQuotaOnly, false);
  assert.equal(macCfg.antigravityHubQuotaOnly, false);

  const projected = rendererSettings({
    ...next,
    antigravityQuotaSource: 'auto',
    limitProviders: 'antigravity',
    antigravityLocalAccount: { accountEmail: 'user@example.com' }
  }, { fontContext: { platform: 'win32', locale: 'en' } });
  assert.equal(projected.antigravityLocalAccount, null);

  // Required i18n keys exist in all supported locales.
  const requiredKeys = [
    'limits.hubQuota.status.disconnected',
    'limits.hubQuota.status.expired',
    'limits.hubQuota.status.unselected',
    'limits.hubQuota.status.deviceMissing',
    'limits.hubQuota.status.noData',
    'limits.hubQuota.sourceLabel',
    'limits.hubQuota.sourceUnselected',
    'limits.hubQuota.observedAt',
    'settings.limits.hubQuota.title',
    'settings.limits.hubQuota.local',
    'settings.limits.hubQuota.hub',
    'settings.limits.hubQuota.deviceLabel',
    'settings.limits.hubQuota.devicePlaceholder',
    'settings.limits.hubQuota.deviceMissing',
    'settings.limits.hubQuota.deviceNoQuota',
    'settings.limits.hubQuota.descClaude',
    'settings.limits.hubQuota.descAntigravity'
  ];
  for (const [locale, table] of Object.entries(MESSAGES)) {
    for (const key of requiredKeys) {
      assert.ok(Object.hasOwn(table, key), `${key} missing in ${locale}`);
    }
  }

  // Standalone Windows CCGuard build config has isolated appId/productName/output, unpacked dir target, and no official updater feed.
  const winTestCfg = require('../../scripts/electron-builder.win-hub-quota-test.config');
  assert.equal(winTestCfg.appId, 'com.javis.tokenmonitor.ccguard');
  assert.equal(winTestCfg.productName, 'Token Monitor CCGuard');
  assert.equal(winTestCfg.directories.output, 'dist/ccguard');
  assert.equal(winTestCfg.publish, null);
  assert.equal(winTestCfg.win.verifyUpdateCodeSignature, false);
  assert.ok(winTestCfg.extraResources.some((entry) => entry.to === 'token-monitor-win-hub-quota-test.json'));
  assert.ok(winTestCfg.win.target.some((entry) => entry.target === 'dir'));
  assert.ok(!winTestCfg.win.target.some((entry) => entry.target === 'portable'));
});

test('presentation helpers display Hub source and original observation time even with showLimitSource off', () => {
  const presentation = require('../../src/electron/renderer/limits/providerPresentation');
  const { translate } = require('../../src/electron/renderer/i18n');
  const observedAt = new Date(BASE_MS - 3 * 60_000).toISOString();
  const states = [
    ['disconnected', 'limits.hubQuota.status.disconnected', 'warn'],
    ['expired', 'limits.hubQuota.status.expired', 'stale'],
    ['unselected', 'limits.hubQuota.status.unselected', 'setup'],
    ['deviceMissing', 'limits.hubQuota.status.deviceMissing', 'warn'],
    ['noData', 'limits.hubQuota.status.noData', 'sync']
  ];
  for (const [hubQuotaState, expectedKey, expectedTone] of states) {
    const label = presentation.limitProviderStatusLabel({
      provider: 'claude',
      hubQuotaOnly: true,
      hubQuotaState,
      hubQuotaDeviceId: hubQuotaState === 'unselected' ? '' : MAC_ID,
      status: 'unavailable'
    });
    assert.equal(label.key, expectedKey, hubQuotaState);
    assert.equal(label.tone, expectedTone, hubQuotaState);
  }
  const okRow = {
    provider: 'claude',
    hubQuotaOnly: true,
    hubQuotaState: 'ok',
    hubQuotaDeviceId: MAC_ID,
    sourceDeviceId: MAC_ID,
    status: 'ok',
    stale: false,
    updatedAt: observedAt,
    windows: [{ kind: 'weekly', usedPercent: 25 }]
  };
  assert.equal(presentation.limitProviderStatusLabel(okRow).label, 'Live');
  assert.equal(presentation.limitProviderHubQuotaSourceText(okRow), MAC_ID);
  assert.equal(presentation.limitProviderHubQuotaSourceText({ ...okRow, hubQuotaDeviceId: '', sourceDeviceId: '' }), '');

  const windowsViewSrc = fs.readFileSync(path.join(ROOT, 'src/electron/renderer/limits/windowsView.js'), 'utf8');
  const metaStart = windowsViewSrc.indexOf('function limitProviderFailureLabel(');
  const metaEnd = windowsViewSrc.indexOf('\n  function limitPlanText(', metaStart);
  assert.ok(metaStart > 0 && metaEnd > metaStart);
  const metaFns = vm.runInNewContext(`${windowsViewSrc.slice(metaStart, metaEnd)}\n({ limitProviderMeta, limitProviderPlan, limitProviderFailureLabel })`, {
    presentationApi: presentation,
    settings: () => ({ showLimitSource: false }),
    t: (key, params) => translate('zh-CN', key, params),
    mimoProductLabel: () => ''
  });
  const meta = metaFns.limitProviderMeta(okRow);
  assert.match(meta, new RegExp(`Hub · ${MAC_ID}`));
  assert.match(meta, /观测于 \d{2}:\d{2}/);
  assert.equal(metaFns.limitProviderPlan({ ...okRow, hubQuotaState: 'expired', stale: true }), '已过期');
  assert.equal(metaFns.limitProviderPlan({ ...okRow, hubQuotaState: 'disconnected', stale: true }), 'Hub 未连接');
});

test('reconnect deduplicates history and device runtime upload omits Hub-only Claude/Antigravity quotas', async (t) => {
  const { createDeviceRuntime } = require('../../src/shared/usage/deviceRuntime');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'win-hub-quota-reconnect-'));
  let now = BASE_MS;
  const store = createLimitsHistoryStore(path.join(dir, 'limits-history.sqlite'), { now: () => now });
  t.after(async () => {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const obs1 = BASE_MS - 60_000;
  const obs2 = BASE_MS + 5 * 60_000;
  const stats1 = makeStats([makeDevice(MAC_ID, [claudeRow({ updatedAt: new Date(obs1).toISOString(), windows: [{ kind: 'weekly', windowMinutes: 10_080, usedPercent: 15, resetsAt: RESET_ISO }] })])]);
  const fresh1 = projectLimitStatsForDisplay(stats1, winHubOptions({ nowMs: BASE_MS }));
  const row = fresh1.limits.providers.find((p) => p.provider === 'claude');
  await store.record('client|https://hub-r.local', fresh1.limits);

  // Disconnect then reconnect with the exact same observation — must not duplicate.
  const disc = projectLimitStatsForDisplay(stats1, winHubOptions({ hubConnected: false, nowMs: BASE_MS + 30_000 }));
  await store.record('client|https://hub-r.local', disc.limits);
  const reconnSame = projectLimitStatsForDisplay(stats1, winHubOptions({ hubConnected: true, nowMs: BASE_MS + 60_000 }));
  await store.record('client|https://hub-r.local', reconnSame.limits);

  // Later valid observation appends cleanly.
  now = obs2 + 10_000;
  const stats2 = makeStats([makeDevice(MAC_ID, [claudeRow({ updatedAt: new Date(obs2).toISOString(), windows: [{ kind: 'weekly', windowMinutes: 10_080, usedPercent: 22, resetsAt: RESET_ISO }] })])], now);
  const fresh2 = projectLimitStatsForDisplay(stats2, winHubOptions({ nowMs: now }));
  await store.record('client|https://hub-r.local', fresh2.limits);

  const history = await store.query('client|https://hub-r.local', row);
  assert.deepEqual(history.windows.find((w) => w.window.kind === 'weekly').points.map((p) => p.value), [15, 22]);

  // DeviceRuntime upload payload omits Hub-only Claude/Antigravity while preserving Codex & usage.
  const uploaded = [];
  const runtime = createDeviceRuntime({
    envelope: { deviceId: WIN_ID, agentVersion: 'test', agentRuntime: 'electron-widget' },
    initialLimits: { providers: [claudeRow(), antigravityRow(), codexRow()] },
    limitsOptions: {
      limitProviders: 'claude,antigravity,codex',
      claudeHubQuotaOnly: true,
      antigravityHubQuotaOnly: true
    },
    sink: { enqueue: (record) => { uploaded.push(record); return Promise.resolve(); } }
  }, {
    createUsageRuntime: (opts) => ({
      start() {},
      stop() {},
      tick: () => {
        opts.onUpdate({ today: { totalTokens: 123, costUsd: 0.5 }, month: { totalTokens: 123, costUsd: 0.5 }, allTime: { totalTokens: 123, costUsd: 0.5 } }, 'manual');
        return Promise.resolve(true);
      }
    }),
    limitsDeps: {
      autoStart: false,
      autoRetry: false,
      probeProvider: async (provider) => {
        if (provider !== 'codex') throw new Error(`Unexpected local probe: ${provider}`);
        return [codexRow()];
      }
    }
  });
  t.after(() => runtime.stop());
  await runtime.tick('manual');
  await runtime.refreshLimits({}, 'manual');
  assert.ok(uploaded.length > 0);
  const latest = uploaded.at(-1);
  assert.equal(latest.today.totalTokens, 123);
  assert.deepEqual(latest.limits.providers.map((p) => p.provider), ['codex']);
});

function createMainHubQuotaHarness({ hubUrl = 'https://mac-hub.local:17321', nowFn, historyStore, fetchFromHub, settings: settingsOverride = null }) {
  const mainSource = fs.readFileSync(path.join(ROOT, 'src/electron/main.js'), 'utf8');
  const slice = (startMarker, endMarker) => {
    const start = mainSource.indexOf(startMarker);
    const end = mainSource.indexOf(endMarker, start);
    assert.ok(start >= 0 && end > start, `Missing slice ${startMarker} -> ${endMarker}`);
    return mainSource.slice(start, end);
  };
  const { createStatsPresentationCache } = require('../../src/electron/statsPublisher');
  const { projectModelAliasStats } = require('../../src/electron/modelAliasPresentation');
  const { parseLimitProviders } = require('../../src/shared/limits/collector');
  const settings = {
    hubMode: 'client',
    deviceId: WIN_ID,
    hubUrl,
    claudeHubQuotaEnabled: true,
    claudeHubQuotaDeviceId: MAC_ID,
    antigravityHubQuotaEnabled: true,
    antigravityHubQuotaDeviceId: MAC_ID,
    sessionTitlesEnabled: true,
    ...(settingsOverride || {})
  };
  const refreshEvents = [];
  const presentationRefreshes = [];
  const pushes = [];
  const noop = () => {};
  const ctx = {
    console,
    Date: class MockDate extends Date {
      constructor(...args) {
        if (args.length === 0) super(nowFn());
        else super(...args);
      }
      static now() { return nowFn(); }
    },
    AbortSignal,
    JSON,
    Math,
    WeakMap,
    process: { ...process, platform: 'win32' },
    settings,
    mode: 'sync',
    hubModeGeneration: 1,
    latestHubStats: null,
    latestHubStatsReceivedAt: null,
    latestHubStatsSource: 'none',
    latestHubStatsGeneration: null,
    latestHubStatsIdentity: null,
    latestStats: null,
    latestStatsSource: null,
    statsPushRevision: 0,
    statsPushSource: null,
    edgeDockManualStats: null,
    lastCollectedDevice: null,
    localDevice: null,
    localStats: null,
    embeddedHub: null,
    icloudRuntimeHandle: null,
    deviceRuntimeHandle: null,
    streamConnected: false,
    streamFailure: null,
    lastRendererStatsFingerprint: null,
    lastExportAt: 0,
    mainWindow: null,
    dashboardWindow: null,
    pluginRuntime: null,
    limitsHistoryController: null,
    sourceLifecycle: { pending: null },
    presentationCache: createStatsPresentationCache(),
    rendererSnapshots: { record: () => ({ id: 'snap-1' }) },
    parseLimitProviders,
    projectSessionDeviceStats: (stats) => stats,
    projectLimitStatsForDisplay,
    projectModelAliasStats,
    withoutSessionTitleStats: (stats) => stats,
    syncProvenanceActive: () => true,
    effectiveHubConfig: () => ({ url: settings.hubUrl, secret: '' }),
    claudeHubQuotaOnly: () => settings.hubMode === 'client' && settings.claudeHubQuotaEnabled === true && Boolean(settings.claudeHubQuotaDeviceId),
    antigravityHubQuotaOnly: () => settings.hubMode === 'client' && settings.antigravityHubQuotaEnabled === true && Boolean(settings.antigravityHubQuotaDeviceId),
    fetchFromHub,
    composeLocalSyncSummary: (stats) => stats,
    injectLocalDeviceStatus: (stats) => stats,
    ownsUsageRuntime: () => false,
    getLimitsHistoryStore: () => historyStore,
    getSyncContentRuntime: () => ({ notifyStats: noop }),
    getAccountPresentationSync: () => ({ notifyStats: noop }),
    statsHistoryRevision: () => '',
    mainWindowStatsPushWanted: () => false,
    dashboardStatsPushWanted: () => false,
    prepareStatsPush: ({ payload, visibleStats }) => {
      pushes.push({ payload, visibleStats });
      return { widget: payload, dashboard: null, fingerprint: 'fp' };
    },
    deliverStatsPush: noop,
    sendMainWindowEvent: noop,
    latestStatsMatchCurrentSource: () => true,
    maybeAdoptSharedSubscriptionRevision: noop,
    migrateCodexAdditionalLimits: noop,
    leaderboard: null,
    scheduleMacWidgetSnapshot: noop,
    captureMacWidgetProducerOwner: () => null,
    updateEdgeDockCells: noop,
    syncCodexPresentationActiveAccount: noop,
    updateTrayDisplay: noop,
    repaintDockSurfaces: () => { refreshEvents.push('dock'); },
    sendStatsPresentationToRenderer: () => { presentationRefreshes.push(ctx.electronPresentationStats(ctx.latestStats)); },
    recordDiagnosticEvent: noop,
    diagnosticStreamDetailCode: () => 'err',
    syncStatsPublication: { flush: noop },
    aggregateDevices: () => ({ periods: {}, devices: [], limits: { providers: [] } }),
    withHistoryPreview: (s) => s,
    LOCAL_USAGE_WINDOWS: [],
    HUB_STREAM_CACHE_FRESH_MS: 30_000,
    setInterval,
    clearInterval
  };
  const code = [
    slice('function electronPresentationStats(', '\nconst allTimeSessionsCache'),
    slice('function hubModeRequestIsCurrent(', '\nconst diagnosticSnapshotBuilder'),
    slice('function sendPush(', '\nfunction deliverStatsPush'),
    slice('function sendStatus(', '\n// `options` is forwarded'),
    slice('function refreshLimitStatsPresentation(', '\nfunction publishSettingsChange'),
    slice('async function fetchStats(', '\nfunction managedPricingSidecarPath'),
    slice('async function refreshLimitProvider(', '\n// The limits probes running right now')
  ].join('\n');
  vm.runInNewContext(code, ctx);
  return { ctx, settings, refreshEvents, presentationRefreshes, pushes };
}

test('Hub-only quota stays connected on HTTP /api/stats while SSE is down, enforces Mac updatedAt expiry, and disconnects on HTTP failure or active SSE drop', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'win-hub-http-reachability-'));
  let now = BASE_MS;
  const store = createLimitsHistoryStore(path.join(dir, 'limits-history.sqlite'), { now: () => now });
  t.after(async () => {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  let nextReply = () => ({ ok: true, json: async () => makeStats([makeDevice(MAC_ID, [claudeRow({ updatedAt: new Date(now - 1000).toISOString(), windows: [{ kind: 'weekly', windowMinutes: 10_080, usedPercent: 31, resetsAt: RESET_ISO }] })])], now) });
  const h = createMainHubQuotaHarness({
    nowFn: () => now,
    historyStore: store,
    fetchFromHub: async () => nextReply()
  });

  assert.equal(h.ctx.streamConnected, false);
  assert.equal(h.ctx.isHubQuotaConnected(), false);

  // SSE is down, but HTTP /api/stats succeeds with a 1-second-old Mac snapshot.
  assert.deepEqual({ ...(await h.ctx.refreshLimitProvider('claude')) }, { ok: true });
  assert.equal(h.ctx.streamConnected, false);
  assert.equal(h.ctx.isHubQuotaConnected(), true);
  let visible = h.ctx.electronPresentationStats(h.ctx.latestStats);
  let claude = visible.limits.providers.find((row) => row.provider === 'claude');
  assert.equal(claude.hubQuotaState, 'ok');
  assert.equal(claude.stale, false);

  let history = await store.query('client|https://mac-hub.local:17321', claude);
  assert.deepEqual(history.windows.find((w) => w.window.kind === 'weekly').points.map((p) => p.value), [31]);

  // Repeated background SSE retry failure while streamConnected is already false must NOT flip to disconnected.
  const refreshesBeforeRetryFail = h.presentationRefreshes.length;
  h.ctx.sendStatus(false, { reason: 'sse-retry-failed' });
  assert.equal(h.ctx.isHubQuotaConnected(), true);
  assert.equal(h.presentationRefreshes.length, refreshesBeforeRetryFail);

  // HTTP /api/stats succeeds with an 18-minute-old non-local Claude snapshot: Hub stays connected, row is expired and NOT recorded.
  now += 60_000;
  const expiredObs = new Date(now - 18 * 60_000).toISOString();
  nextReply = () => ({ ok: true, json: async () => makeStats([makeDevice(MAC_ID, [claudeRow({ source: 'oauth', updatedAt: expiredObs, windows: [{ kind: 'weekly', windowMinutes: 10_080, usedPercent: 99, resetsAt: RESET_ISO }] })])], now) });
  assert.deepEqual({ ...(await h.ctx.refreshLimitProvider('claude')) }, { ok: true });
  assert.equal(h.ctx.isHubQuotaConnected(), true);
  visible = h.ctx.electronPresentationStats(h.ctx.latestStats);
  claude = visible.limits.providers.find((row) => row.provider === 'claude');
  assert.equal(claude.hubQuotaState, 'expired');
  assert.equal(claude.stale, true);

  history = await store.query('client|https://mac-hub.local:17321', claude);
  assert.deepEqual(history.windows.find((w) => w.window.kind === 'weekly').points.map((p) => p.value), [31]);

  // HTTP /api/stats failure flips connectivity to disconnected and refreshes presentation immediately.
  const refreshesBeforeHttpFail = h.presentationRefreshes.length;
  nextReply = () => { throw new Error('ECONNREFUSED'); };
  assert.equal((await h.ctx.refreshLimitProvider('claude')).ok, false);
  assert.equal(h.ctx.isHubQuotaConnected(), false);
  assert.equal(h.presentationRefreshes.length, refreshesBeforeHttpFail + 1);
  claude = h.presentationRefreshes.at(-1).limits.providers.find((row) => row.provider === 'claude');
  assert.equal(claude.hubQuotaState, 'disconnected');
  assert.equal(claude.stale, true);

  // Recovery via HTTP, then active SSE connect -> drop flips connectivity to disconnected.
  now += 60_000;
  nextReply = () => ({ ok: true, json: async () => makeStats([makeDevice(MAC_ID, [claudeRow({ updatedAt: new Date(now - 1000).toISOString() })])], now) });
  assert.deepEqual({ ...(await h.ctx.refreshLimitProvider('claude')) }, { ok: true });
  assert.equal(h.ctx.isHubQuotaConnected(), true);
  h.ctx.sendStatus(true);
  assert.equal(h.ctx.isHubQuotaConnected(), true);
  const refreshesBeforeDrop = h.presentationRefreshes.length;
  h.ctx.sendStatus(false, { reason: 'eof' });
  assert.equal(h.ctx.isHubQuotaConnected(), false);
  assert.equal(h.presentationRefreshes.length, refreshesBeforeDrop + 1);
  claude = h.presentationRefreshes.at(-1).limits.providers.find((row) => row.provider === 'claude');
  assert.equal(claude.hubQuotaState, 'disconnected');
  assert.equal(claude.stale, true);
});

test('first hubQuotaExpiryTimer tick catches snapshot expiry that occurred before the first check', () => {
  let now = BASE_MS;
  const h = createMainHubQuotaHarness({
    nowFn: () => now,
    historyStore: { record() {} },
    fetchFromHub: async () => { throw new Error('should not fetch'); }
  });

  // Observation is 9m30s old at T=0 -> still fresh (10m TTL = 2 * 5m refreshMs) for non-local Claude.
  const obsIso = new Date(now - (9 * 60_000 + 30_000)).toISOString();
  const stats = makeStats([makeDevice(MAC_ID, [claudeRow({ source: 'oauth', updatedAt: obsIso })])], now);
  h.ctx.setLatestHubStatsCache(stats, 'client', 1, 'client|https://mac-hub.local:17321');
  h.ctx.sendPush({ event: 'stats', data: { stats, reason: 'ingest' } }, { skipExport: true });

  const initialRow = h.pushes.at(-1).visibleStats.limits.providers.find((row) => row.provider === 'claude');
  assert.equal(initialRow.hubQuotaState, 'ok');
  assert.equal(initialRow.stale, false);

  // Advance clock 60s past the 10m TTL with NO other refresh, then run tick #1.
  now += 60_000;
  assert.equal(h.presentationRefreshes.length, 0);
  assert.equal(h.ctx.checkHubQuotaExpiry(), true);
  assert.equal(h.presentationRefreshes.length, 1);
  const expiredRow = h.presentationRefreshes.at(-1).limits.providers.find((row) => row.provider === 'claude');
  assert.equal(expiredRow.hubQuotaState, 'expired');
  assert.equal(expiredRow.stale, true);

  // Second tick with no further state change does not redundantly refresh.
  assert.equal(h.ctx.checkHubQuotaExpiry(), false);
  assert.equal(h.presentationRefreshes.length, 1);
});

test('claudeLocalQuotaEnabled and claudeHubQuotaEnabled stay mutually exclusive in settings', () => {
  const mainSrc = fs.readFileSync(path.join(ROOT, 'src/electron/main.js'), 'utf8');
  assert.match(mainSrc, /merged\.claudeHubQuotaEnabled = merged\.claudeLocalQuotaEnabled \? false : merged\.claudeHubQuotaEnabled === true;/);
  assert.match(mainSrc, /claudeLocalQuotaEnabled: patch\.claudeHubQuotaEnabled === true/);
  assert.match(mainSrc, /claudeHubQuotaEnabled: patch\.claudeLocalQuotaEnabled === true/);
});

test('Hub-only mode renders all-reset Claude local rows as Reset instead of noData', () => {
  const resetEmptyRow = claudeRow({
    source: 'local',
    sourceDetail: 'reset',
    status: 'ok',
    updatedAt: new Date(BASE_MS - 30 * 60_000).toISOString(),
    windows: []
  });
  const viewEmpty = projectLimitStatsForDisplay(
    makeStats([makeDevice(MAC_ID, [resetEmptyRow])]),
    winHubOptions({ nowMs: BASE_MS })
  );
  const claudeEmpty = viewEmpty.limits.providers.find((p) => p.provider === 'claude');
  assert.equal(claudeEmpty.hubQuotaState, 'ok');
  assert.equal(claudeEmpty.localAllReset, true);

  const pastResetIso = new Date(BASE_MS - 60_000).toISOString();
  const resetWindowsRow = claudeRow({
    source: 'local',
    sourceDetail: 'reset',
    status: 'ok',
    updatedAt: new Date(BASE_MS - 30 * 60_000).toISOString(),
    windows: [
      { kind: 'session', windowMinutes: 300, usedPercent: 80, resetsAt: pastResetIso },
      { kind: 'weekly', windowMinutes: 10_080, usedPercent: 55, resetsAt: pastResetIso }
    ]
  });
  const viewWindows = projectLimitStatsForDisplay(
    makeStats([makeDevice(MAC_ID, [resetWindowsRow])]),
    winHubOptions({ nowMs: BASE_MS })
  );
  const claudeWindows = viewWindows.limits.providers.find((p) => p.provider === 'claude');
  assert.equal(claudeWindows.hubQuotaState, 'ok');
  assert.equal(claudeWindows.localAllReset, true);
  assert.deepEqual(claudeWindows.windows, []);
  assert.deepEqual(claudeWindows.localResetKinds, ['session', 'weekly']);

  // Abnormal read (unavailable) with all windows past resetsAt keeps hubQuotaState noData,
  // hides expired percentages, and suppresses the conflicting Reset note.
  const unavailableAllReset = claudeRow({
    source: 'local',
    sourceDetail: 'reset',
    status: 'unavailable',
    updatedAt: new Date(BASE_MS - 30 * 60_000).toISOString(),
    windows: [
      { kind: 'session', windowMinutes: 300, usedPercent: 80, resetsAt: pastResetIso },
      { kind: 'weekly', windowMinutes: 10_080, usedPercent: 55, resetsAt: pastResetIso }
    ]
  });
  const unavailableView = projectLimitStatsForDisplay(
    makeStats([makeDevice(MAC_ID, [unavailableAllReset])]),
    winHubOptions({ nowMs: BASE_MS })
  );
  const unavailableClaude = unavailableView.limits.providers.find((p) => p.provider === 'claude');
  assert.equal(unavailableClaude.hubQuotaState, 'noData');
  assert.deepEqual(unavailableClaude.windows, []);
  assert.equal(unavailableClaude.localAllReset, false);
  assert.deepEqual(unavailableClaude.localResetKinds, []);
});

test('idle reset timer refreshes non-Hub-only Claude local rows when a window crosses resetsAt', () => {
  let now = BASE_MS;
  const fiveHourResetIso = new Date(now + 60_000).toISOString();
  const sevenDayResetIso = new Date(now + 24 * 60 * 60_000).toISOString();
  const h = createMainHubQuotaHarness({
    nowFn: () => now,
    settings: {
      hubMode: 'local',
      claudeLocalQuotaEnabled: true,
      claudeHubQuotaEnabled: false,
      antigravityHubQuotaEnabled: false
    },
    historyStore: { record() {} },
    fetchFromHub: async () => { throw new Error('should not fetch'); }
  });
  const localRow = claudeRow({
    source: 'local',
    status: 'ok',
    updatedAt: new Date(now - 5 * 60_000).toISOString(),
    windows: [
      { kind: 'session', windowMinutes: 300, usedPercent: 40, resetsAt: fiveHourResetIso },
      { kind: 'weekly', windowMinutes: 10_080, usedPercent: 25, resetsAt: sevenDayResetIso }
    ]
  });
  const stats = makeStats([makeDevice(MAC_ID, [localRow])], now);
  h.ctx.setLatestHubStatsCache(stats, 'local', 1, 'local|none');
  h.ctx.sendPush({ event: 'stats', data: { stats, reason: 'ingest' } }, { skipExport: true });
  assert.equal(h.presentationRefreshes.length, 0);

  // Advance past five_hour resetsAt without any incoming stats push.
  now += 2 * 60_000;
  assert.equal(h.ctx.checkHubQuotaExpiry(), true);
  assert.equal(h.presentationRefreshes.length, 1);
  const refreshed = h.presentationRefreshes.at(-1).limits.providers.find((row) => row.provider === 'claude');
  assert.deepEqual(refreshed.windows.map((w) => w.kind), ['weekly']);
  assert.deepEqual(refreshed.localResetKinds, ['session']);

  // Second tick with no further transition does not redundantly refresh.
  assert.equal(h.ctx.checkHubQuotaExpiry(), false);
  assert.equal(h.presentationRefreshes.length, 1);
});

test('idle reset timer refreshes Hub-only unavailable Claude local rows when an active window crosses resetsAt', () => {
  let now = BASE_MS;
  const fiveHourResetIso = new Date(now + 60_000).toISOString();
  const sevenDayResetIso = new Date(now + 24 * 60 * 60_000).toISOString();
  const h = createMainHubQuotaHarness({
    nowFn: () => now,
    historyStore: { record() {} },
    fetchFromHub: async () => { throw new Error('should not fetch'); }
  });
  h.ctx.sendStatus(true);
  const unavailableRow = claudeRow({
    source: 'local',
    status: 'unavailable',
    updatedAt: new Date(now - 5 * 60_000).toISOString(),
    windows: [
      { kind: 'session', windowMinutes: 300, usedPercent: 40, resetsAt: fiveHourResetIso },
      { kind: 'weekly', windowMinutes: 10_080, usedPercent: 25, resetsAt: sevenDayResetIso }
    ]
  });
  const stats = makeStats([makeDevice(MAC_ID, [unavailableRow])], now);
  h.ctx.setLatestHubStatsCache(stats, 'client', 1, 'client|https://mac-hub.local:17321');
  h.ctx.sendPush({ event: 'stats', data: { stats, reason: 'ingest' } }, { skipExport: true });
  assert.equal(h.presentationRefreshes.length, 0);

  // Advance past five_hour resetsAt with no incoming push: hubQuotaExpiryKey detects the dropped window.
  now += 2 * 60_000;
  assert.equal(h.ctx.checkHubQuotaExpiry(), true);
  assert.equal(h.presentationRefreshes.length, 1);
  const refreshed = h.presentationRefreshes.at(-1).limits.providers.find((row) => row.provider === 'claude');
  assert.equal(refreshed.hubQuotaState, 'noData');
  assert.deepEqual(refreshed.windows.map((w) => w.kind), ['weekly']);
  assert.deepEqual(refreshed.localResetKinds, []);

  assert.equal(h.ctx.checkHubQuotaExpiry(), false);
  assert.equal(h.presentationRefreshes.length, 1);
});
