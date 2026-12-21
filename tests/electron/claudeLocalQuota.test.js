'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createLimitsHistoryStore } = require('../../src/electron/limits/historyStore');
const { createServiceStatusClient } = require('../../src/electron/serviceStatus');
const { classifySettingsChange, limitsConfigFromSettings, usageConfigFromSettings } = require('../../src/electron/runtimeConfig');
const { aggregateLimits } = require('../../src/shared/limits/core');
const { collectLimitsOnce, probeLimitProvider } = require('../../src/shared/limits/collector');
const { createLimitsRuntime } = require('../../src/shared/limits/runtime');
const { fetchClaudeLimits, mapClaudeUsageToProvider } = require('../../src/shared/providers/claude/limits');
const { fenceClaudeTransport, readLocalQuota } = require('../../src/shared/providers/claude/localQuota');

const accountKey = 'sha256:' + 'a'.repeat(64);
const base = new Date(2026, 10, 2, 11, 0).getTime();
const reset = base + 60 * 60_000;
const opt = { claudeLocalQuotaEnabled: true, limitProviders: 'claude', deviceId: 'fixture' };
function cache(observedMs = base, used = 12) {
  return { version: 1, observed_at: observedMs / 1000, windows: {
    five_hour: { used_percentage: 0, resets_at: null },
    seven_day: { used_percentage: used, resets_at: reset / 1000 }
  } };
}

function fixture(t) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-local-quota-'));
  const folder = path.join(homeDir, 'Library', 'Application Support', 'CCGuard Quota');
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = path.join(folder, 'usage.json');
  const calls = [];
  function forbidden(method) {
    return () => { calls.push(method); throw new Error(method); };
  }
  const deps = {
    homeDir, platform: 'darwin', now: () => base,
    fetch: forbidden('network'), claudeWebFetch: forbidden('Claude Web'),
    resolveClaudeWebCredential: forbidden('credential resolver'),
    env: { CLAUDE_WEB_COOKIE: 'fixture-cookie', CLAUDE_CODE_OAUTH_TOKEN: 'fixture-token' },
    readFile: forbidden('credential file'), spawn: forbidden('child process'),
    runClaudeUsageCli: forbidden('/usage'), runClaudeAuthStatus: forbidden('/status'),
    runClaudeVersion: forbidden('CLI version')
  };
  t.after(() => { fs.rmSync(homeDir, { recursive: true, force: true }); assert.deepEqual(calls, []); });
  const write = (data = cache()) => fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data), { mode: 0o600 });
  return { homeDir, file, write, deps };
}

// The production reader is for POSIX-owned Mac files. Verify the actual file
// semantics on POSIX CI hosts; the source-policy tests below run on every host.
const posix = { skip: typeof process.getuid !== 'function' };
test('native collection, account refresh and form probe use only the private quota file', posix, async t => {
  const { write, deps } = fixture(t);
  write();
  const options = { ...opt, claudeLocalQuotaAccountKey: accountKey, claudeWebCookie: 'ignored',
    claudeManagedAccounts: [{ id: 'old', enabled: true, cookie: 'ignored' }] };
  for (const row of [
    (await collectLimitsOnce(options, deps)).providers[0],
    (await probeLimitProvider('claude', { ...options, limitRefreshScope: { accountKey } }, {}, deps))[0],
    await fetchClaudeLimits(options, { ...deps, probe: true })
  ]) {
    assert.equal(row.status, 'ok');
    assert.equal(row.source, 'local');
    assert.equal(row.accountKey, accountKey);
    assert.equal(row.updatedAt, new Date(base).toISOString());
    assert.deepEqual(row.windows.map(w => [w.windowMinutes, w.usedPercent, w.resetsAt]),
      [[300, 0, null], [10080, 12, new Date(reset).toISOString()]]);
  }
  assert.deepEqual(await probeLimitProvider('claude', { ...options, limitRefreshScope: { accountId: 'old' } }, {}, deps), []);
  assert.deepEqual(await probeLimitProvider('claude', { ...options, limitRefreshScope: { accountKey: 'other' } }, {}, deps), []);
});

test('missing, unsafe, old, future and malformed files fail closed with no credential or CLI fallback', posix, async t => {
  const { file, write, deps, homeDir } = fixture(t);
  const state = async () => (await probeLimitProvider('claude', opt, {}, deps))[0].status;
  assert.equal(await state(), 'notConfigured');
  for (const value of [
    '{', ' '.repeat(4097), { ...cache(), version: 2 }, cache(base - 15 * 60_000), cache(base + 1000),
    { ...cache(), windows: { five_hour: { used_percentage: 101, resets_at: null } } },
    { ...cache(), windows: { five_hour: { used_percentage: '5', resets_at: null } } },
    { ...cache(), windows: { five_hour: { used_percentage: 9, resets_at: base / 1000 } } },
    { ...cache(), windows: { five_hour: { used_percentage: 5 } } }
  ]) {
    write(value);
    assert.equal(await state(), 'unavailable');
  }
  write();
  fs.chmodSync(file, 0o644);
  assert.equal(await state(), 'unavailable');
  fs.unlinkSync(file);
  const target = path.join(homeDir, 'not-the-cache.json');
  fs.writeFileSync(target, JSON.stringify(cache()), { mode: 0o600 });
  fs.symlinkSync(target, file);
  assert.equal(await state(), 'unavailable');
  fs.unlinkSync(file);
  write({ ...cache(), windows: { ...cache().windows, five_hour: { used_percentage: 4, resets_at: base / 1000 } } });
  assert.deepEqual(Object.keys((await readLocalQuota(homeDir, base)).reading.windows), ['seven_day']);
  assert.equal((await probeLimitProvider('claude', opt, {}, { ...deps, platform: 'linux' }))[0].status, 'unavailable');
});

test('runtime does not seed an old online row, and source switches supersede active probes', posix, async t => {
  const { write, deps } = fixture(t);
  write();
  const prior = mapClaudeUsageToProvider({ seven_day: { utilization: 9 } },
    { accountKey, source: 'oauth', updatedAt: new Date(base - 60_000).toISOString() });
  const options = { ...opt, previousLimits: { providers: [prior] } };
  const cached = createLimitsRuntime(options, { ...deps, autoStart: false });
  t.after(() => cached.stop());
  assert.deepEqual(cached.getSnapshot().providers, []);
  await cached.refresh({ provider: 'claude' }, 'manual');
  assert.equal(cached.getSnapshot().providers[0].source, 'local');
  assert.notEqual(cached.getSnapshot().providers[0].accountKey, accountKey);
  const another = (await collectLimitsOnce({ ...opt, deviceId: 'other-device' }, deps)).providers[0];
  assert.notEqual(cached.getSnapshot().providers[0].accountKey, another.accountKey);

  let begin;
  let complete;
  const begun = new Promise(resolve => { begin = resolve; });
  let signal;
  const switched = createLimitsRuntime({ ...options, claudeLocalQuotaEnabled: false }, { ...deps, autoStart: false,
    probeProvider: (id, config, context, probeDeps) => {
      if (config.claudeLocalQuotaEnabled) return probeLimitProvider(id, config, context, probeDeps);
      signal = context.signal;
      begin();
      return new Promise(resolve => { complete = resolve; });
    } });
  t.after(() => switched.stop());
  const pending = switched.refresh({ provider: 'claude' }, 'manual');
  await begun;
  switched.reconfigure({ claudeLocalQuotaEnabled: true, claudeLocalQuotaAccountKey: accountKey });
  assert.equal(signal.aborted, true);
  complete([prior]);
  assert.equal((await pending).superseded, true);
  await switched.refresh({ provider: 'claude' }, 'manual');
  assert.deepEqual(switched.getSnapshot().providers.map(row => [row.source, row.accountKey]), [['local', accountKey]]);
});

test('same-account cache continues the native SQLite trend and deduplicates the producer observation time', posix, async t => {
  const { write, homeDir, deps } = fixture(t);
  let now = base;
  const store = createLimitsHistoryStore(path.join(homeDir, 'quota.sqlite'), { now: () => now });
  t.after(() => store.close());
  const prior = mapClaudeUsageToProvider({ seven_day: { utilization: 10, resets_at: new Date(reset).toISOString() } },
    { accountKey, source: 'oauth', updatedAt: new Date(base).toISOString() });
  await store.record('local', { providers: [prior] });
  const runtime = createLimitsRuntime(
    { ...opt, limitsRefreshMs: 60_000, claudeLocalQuotaAccountKey: accountKey },
    { ...deps, now: () => now, autoStart: false }
  );
  t.after(() => runtime.stop());
  const aggregate = (limits, at = now, deviceStale = false) =>
    aggregateLimits([{ deviceId: opt.deviceId, stale: deviceStale, limits }], 0, at);
  let row;
  for (const [used, ageMinutes] of [[14, 3], [18, 10]]) {
    now += 20 * 60_000;
    const observed = now - ageMinutes * 60_000;
    write(cache(observed, used));
    await runtime.refresh({ provider: 'claude' }, 'manual');
    const snapshot = runtime.getSnapshot();
    assert.equal(snapshot.refreshMs, 60_000);
    const limits = aggregate(snapshot);
    row = limits.providers[0];
    assert.equal(row.updatedAt, new Date(observed).toISOString());
    assert.equal(row.stale, false);
    assert.equal(aggregate(snapshot, now, true).providers[0].stale, true);
    assert.equal(aggregate(snapshot, observed + 15 * 60_000 - 1).providers[0].stale, false);
    const expired = aggregate({ ...snapshot, refreshMs: 30 * 60_000 }, observed + 15 * 60_000);
    assert.equal(expired.providers[0].stale, true);
    assert.equal(aggregate(snapshot, observed - 1).providers[0].stale, true);
    assert.equal(aggregate({ ...snapshot, providers: [{ ...row, source: 'oauth' }] }).providers[0].stale, true);
    await store.record('local', limits);
    await store.record('local', limits);
    await store.record('local', expired);
  }
  const result = await store.query('local', row);
  assert.equal(result.persistent, true);
  const weekly = result.windows.find(w => w.window.kind === 'weekly');
  assert.deepEqual(weekly.points.map(p => p.value), [10, 14, 18]);
  assert.equal(weekly.distribution.buckets.at(-1).value, 8);
  assert.equal(weekly.distribution.buckets.at(-1).observations, 3);
  await store.close();
});

test('cache settings reconfigure only the quota lane and leave usage statistics settings alone', () => {
  const old = { limitProviders: 'claude', clients: 'claude,codex', historyEnabled: true };
  const next = { ...old, claudeLocalQuotaEnabled: true, claudeLocalQuotaAccountKey: accountKey };
  assert.equal(limitsConfigFromSettings(old).claudeLocalQuotaEnabled, false);
  assert.equal(limitsConfigFromSettings(next).claudeLocalQuotaEnabled, true);
  assert.equal(limitsConfigFromSettings(next).claudeLocalQuotaAccountKey, accountKey);
  assert.equal(limitsConfigFromSettings({ ...next, claudeLocalQuotaAccountKey: 'credential-looking text' }).claudeLocalQuotaAccountKey, '');
  const change = classifySettingsChange(old, next);
  assert.equal(change.limitsReconfigure, true);
  assert.equal(change.usageStructural, false);
  assert.deepEqual(change.limitScopes, [{ provider: 'claude' }]);
  assert.deepEqual(usageConfigFromSettings(old), usageConfigFromSettings(next));
});

test('network fence is live and cache mode removes only Claude from service-status polling', async () => {
  let enabled = false;
  const attempted = [];
  const underlying = async url => {
    attempted.push(String(url));
    return { ok: true, json: async () => ({ status: { indicator: 'none' } }) };
  };
  const fetch = fenceClaudeTransport(underlying, () => enabled);
  const client = createServiceStatusClient({ fetchImpl: fetch, isProviderEnabled: provider => !enabled || provider !== 'claude' });
  await client.getServiceStatus({ providerIds: ['claude', 'openai'] });
  assert.deepEqual(attempted.map(url => new URL(url).hostname), ['status.claude.com', 'status.openai.com']);
  enabled = true;
  attempted.length = 0;
  for (const url of ['https://claude.ai', 'https://console.anthropic.com/v1/oauth/token',
    'https://api.anthropic.com/api/oauth/profile', new URL('https://status.claude.com./')]) {
    assert.throws(() => fetch(url), { status: 'unavailable' });
  }
  const result = await client.getServiceStatus({ providerIds: ['claude', 'openai'], force: true });
  assert.deepEqual(result.providers.map(p => p.id), ['openai']);
  assert.deepEqual(attempted.map(url => new URL(url).hostname), ['status.openai.com']);
});
