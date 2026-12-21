'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createLimitsHistoryStore } = require('../../src/electron/limits/historyStore');
const { projectLimitStatsForDisplay } = require('../../src/electron/limits/statsPresentation');
const { createServiceStatusClient } = require('../../src/electron/serviceStatus');
const { classifySettingsChange, limitsConfigFromSettings, usageConfigFromSettings } = require('../../src/electron/runtimeConfig');
const { aggregateLimits } = require('../../src/shared/limits/core');
const { collectLimitsOnce, probeLimitProvider } = require('../../src/shared/limits/collector');
const { createLimitsRuntime } = require('../../src/shared/limits/runtime');
const { fetchClaudeLimits, mapClaudeUsageToProvider } = require('../../src/shared/providers/claude/limits');
const {
  SHARED_LOCAL_QUOTA_ACCOUNT_KEY,
  fenceClaudeTransport,
  localQuotaAccountKey,
  localQuotaAccountKeyAliases,
  localQuotaLegacyAccountKey,
  readLocalQuota,
  readWslLocalQuota
} = require('../../src/shared/providers/claude/localQuota');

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

test('missing, unsafe, future and malformed files fail closed with no credential or CLI fallback', posix, async t => {
  const { file, write, deps, homeDir } = fixture(t);
  const state = async () => (await probeLimitProvider('claude', opt, {}, deps))[0].status;
  assert.equal(await state(), 'notConfigured');
  for (const value of [
    '{', ' '.repeat(4097), { ...cache(), version: 2 }, cache(base + 61_000),
    { ...cache(), windows: { five_hour: { used_percentage: 101, resets_at: null } } },
    { ...cache(), windows: { five_hour: { used_percentage: '5', resets_at: null } } },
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
  // Partial reset (observed before five_hour reset, read after): keeps valid windows so presentation shows reset note.
  const partialObservedMs = base - 10 * 60_000;
  write({
    version: 1,
    observed_at: partialObservedMs / 1000,
    windows: {
      five_hour: { used_percentage: 4, resets_at: base / 1000 },
      seven_day: { used_percentage: 12, resets_at: reset / 1000 }
    }
  });
  const partial = await readLocalQuota(homeDir, base);
  assert.equal(partial.status, 'ok');
  assert.deepEqual(Object.keys(partial.reading.windows), ['five_hour', 'seven_day']);
  assert.deepEqual(partial.reading.resetWindowNames, ['five_hour']);
  assert.equal(partial.reading.allReset, false);
  const partialRow = (await probeLimitProvider('claude', opt, {}, deps))[0];
  const partialProjected = projectLimitStatsForDisplay(
    { limits: { updatedAt: new Date(base).toISOString(), providers: [partialRow] } },
    { nowMs: base }
  ).limits.providers[0];
  assert.deepEqual(partialProjected.windows.map(w => w.kind), ['weekly']);
  assert.deepEqual(partialProjected.localResetKinds, ['session']);
  assert.equal(partialProjected.localAllReset, false);

  // Full reset (observed before both resets, read after): status ok with sourceDetail reset and windows retained for presentation.
  write({
    version: 1,
    observed_at: (base - 2 * 60_000) / 1000,
    windows: {
      five_hour: { used_percentage: 85, resets_at: (base - 60_000) / 1000 },
      seven_day: { used_percentage: 60, resets_at: (base - 10_000) / 1000 }
    }
  });
  const allResetRow = (await probeLimitProvider('claude', opt, {}, deps))[0];
  assert.equal(allResetRow.status, 'ok');
  assert.equal(allResetRow.sourceDetail, 'reset');
  assert.deepEqual(allResetRow.windows.map(w => w.kind), ['session', 'weekly']);
  const allResetProjected = projectLimitStatsForDisplay(
    { limits: { updatedAt: new Date(base).toISOString(), providers: [allResetRow] } },
    { nowMs: base }
  ).limits.providers[0];
  assert.deepEqual(allResetProjected.windows, []);
  assert.deepEqual(allResetProjected.localResetKinds, ['session', 'weekly']);
  assert.equal(allResetProjected.localAllReset, true);

  // Windows already expired at observation time are rejected as invalid.
  write({
    version: 1,
    observed_at: base / 1000,
    windows: {
      five_hour: { used_percentage: 85, resets_at: (base - 60_000) / 1000 },
      seven_day: { used_percentage: 60, resets_at: (base - 10_000) / 1000 }
    }
  });
  assert.equal(await state(), 'unavailable');
  // Unsupported platform (e.g. linux) fails closed.
  assert.equal((await probeLimitProvider('claude', opt, {}, { ...deps, platform: 'linux' }))[0].status, 'unavailable');
});

test('local quota stays valid across 2h and 24h until window resets, and projects reset windows in display layer', posix, async t => {
  const { write, deps } = fixture(t);
  const sevenDayReset = base + 3 * 24 * 60 * 60_000;
  const fiveHourReset = base + 5 * 60 * 60_000;
  write({
    version: 1,
    observed_at: base / 1000,
    windows: {
      five_hour: { used_percentage: 42, resets_at: fiveHourReset / 1000 },
      seven_day: { used_percentage: 27, resets_at: sevenDayReset / 1000 }
    }
  });
  for (const elapsedMs of [2 * 60 * 60_000, 24 * 60 * 60_000]) {
    const now = base + elapsedMs;
    const row = (await probeLimitProvider('claude', opt, {}, { ...deps, now: () => now }))[0];
    assert.equal(row.status, 'ok');
    const limits = { updatedAt: new Date(now).toISOString(), refreshMs: 300_000, providers: [row] };
    const aggregated = aggregateLimits([{ deviceId: 'mac', stale: true, limits }], 60_000, now);
    assert.equal(aggregated.providers[0].stale, false);
    assert.equal(aggregated.providers[0].status, 'ok');
    if (elapsedMs === 2 * 60 * 60_000) {
      assert.deepEqual(row.windows.map(w => [w.kind, w.usedPercent]), [['session', 42], ['weekly', 27]]);
    } else {
      const projected = projectLimitStatsForDisplay(
        { limits: { updatedAt: new Date(now).toISOString(), providers: [row] } },
        { nowMs: now }
      ).limits.providers[0];
      assert.deepEqual(projected.windows.map(w => [w.kind, w.usedPercent]), [['weekly', 27]]);
      assert.deepEqual(projected.localResetKinds, ['session']);
    }
  }
  // Display-layer reset projection hides expired windows on both ok and retained unavailable rows without mutating raw percentages to 0.
  const rawRow = mapClaudeUsageToProvider({
    five_hour: { utilization: 85, resets_at: new Date(fiveHourReset).toISOString() },
    seven_day: { utilization: 60, resets_at: new Date(sevenDayReset).toISOString() }
  }, { source: 'local', accountKey: SHARED_LOCAL_QUOTA_ACCOUNT_KEY, updatedAt: new Date(base).toISOString() });
  const rawStats = { limits: { updatedAt: new Date(base).toISOString(), providers: [rawRow] } };
  const partialView = projectLimitStatsForDisplay(rawStats, { nowMs: fiveHourReset + 1000 });
  const partialClaude = partialView.limits.providers[0];
  assert.deepEqual(partialClaude.windows.map(w => w.kind), ['weekly']);
  assert.deepEqual(partialClaude.localResetKinds, ['session']);
  assert.equal(partialClaude.localAllReset, false);
  const fullView = projectLimitStatsForDisplay(rawStats, { nowMs: sevenDayReset + 1000 });
  const fullClaude = fullView.limits.providers[0];
  assert.deepEqual(fullClaude.windows, []);
  assert.deepEqual(fullClaude.localResetKinds, ['session', 'weekly']);
  assert.equal(fullClaude.localAllReset, true);
  // Retained unavailable reading (e.g. after transient read failure) still filters reset windows.
  const unavailableRow = { ...rawRow, status: 'unavailable' };
  const unavailablePartial = projectLimitStatsForDisplay(
    { limits: { updatedAt: new Date(base).toISOString(), providers: [unavailableRow] } },
    { nowMs: fiveHourReset + 1000 }
  ).limits.providers[0];
  assert.deepEqual(unavailablePartial.windows.map(w => w.kind), ['weekly']);
  assert.deepEqual(unavailablePartial.localResetKinds, ['session']);
  const unavailableFull = projectLimitStatsForDisplay(
    { limits: { updatedAt: new Date(base).toISOString(), providers: [unavailableRow] } },
    { nowMs: sevenDayReset + 1000 }
  ).limits.providers[0];
  assert.deepEqual(unavailableFull.windows, []);
  assert.equal(unavailableFull.localAllReset, true);
});

test('runtime does not seed an old online row, shares default accountKey across devices, and source switches supersede active probes', posix, async t => {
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
  assert.equal(cached.getSnapshot().providers[0].accountKey, SHARED_LOCAL_QUOTA_ACCOUNT_KEY);
  assert.notEqual(cached.getSnapshot().providers[0].accountKey, accountKey);
  const another = (await collectLimitsOnce({ ...opt, deviceId: 'other-device' }, deps)).providers[0];
  assert.equal(cached.getSnapshot().providers[0].accountKey, another.accountKey);
  assert.equal(localQuotaAccountKey({ deviceId: 'mac' }), localQuotaAccountKey({ deviceId: 'win' }));
  assert.equal(localQuotaAccountKey({ claudeLocalQuotaAccountKey: accountKey, deviceId: 'mac' }), accountKey);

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

test('Windows WSL local quota picks newest running cache, rejects unsafe files, retains lastGood when stopped, and never touches network', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-wsl-quota-'));
  const calls = [];
  const forbidden = (name) => () => { calls.push(name); throw new Error(name); };
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    assert.deepEqual(calls, []);
  });
  const olderFile = path.join(dir, 'older.json');
  const newerFile = path.join(dir, 'newer.json');
  const badFile = path.join(dir, 'bad.json');
  const bigFile = path.join(dir, 'big.json');
  const linkFile = path.join(dir, 'link.json');
  const missingFile = path.join(dir, 'missing.json');
  fs.writeFileSync(olderFile, JSON.stringify(cache(base - 10 * 60_000, 15)));
  fs.writeFileSync(newerFile, JSON.stringify(cache(base - 2 * 60_000, 33)));
  fs.writeFileSync(badFile, '{broken');
  fs.writeFileSync(bigFile, ' '.repeat(4097));
  try { fs.symlinkSync(newerFile, linkFile); } catch (_) { /* skip symlink if platform denies */ }

  const winDeps = {
    platform: 'win32',
    now: () => base,
    fetch: forbidden('network'),
    claudeWebFetch: forbidden('Claude Web'),
    resolveClaudeWebCredential: forbidden('credential resolver'),
    env: { CLAUDE_WEB_COOKIE: 'ignored', CLAUDE_CODE_OAUTH_TOKEN: 'ignored' },
    readFile: forbidden('credential file'),
    spawn: forbidden('child process'),
    runClaudeUsageCli: forbidden('/usage'),
    runClaudeAuthStatus: forbidden('/status'),
    runClaudeVersion: forbidden('CLI version')
  };

  // Picks newest valid file and ignores missing/bad/oversized/symlink.
  const picked = await readWslLocalQuota({
    ...winDeps,
    wslQuotaPaths: [missingFile, olderFile, badFile, bigFile, linkFile, newerFile]
  }, base);
  assert.equal(picked.status, 'ok');
  assert.equal(picked.reading.windows.seven_day.usedPercent, 33);

  // Only bad/oversized/symlink -> unavailable; only missing -> notConfigured.
  assert.equal((await readWslLocalQuota({ ...winDeps, wslQuotaPaths: [badFile, bigFile] }, base)).status, 'unavailable');
  assert.equal((await readWslLocalQuota({ ...winDeps, wslQuotaPaths: [missingFile] }, base)).status, 'notConfigured');

  // No running WSL distros -> unavailable, and LimitsRuntime retains lastGood.
  const stoppedExec = () => Buffer.from('');
  let distrosRunning = true;
  const runtime = createLimitsRuntime(
    { ...opt, deviceId: 'win-laptop' },
    {
      ...winDeps,
      autoStart: false,
      exec: () => (distrosRunning ? Buffer.from('Debian\n') : stoppedExec()),
      wslQuotaPaths: undefined,
      lstat: (target) => {
        if (distrosRunning && target.includes('Debian\\home\\sen')) return fs.promises.lstat(newerFile);
        return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      },
      open: (target, flags) => fs.promises.open(target.includes('Debian\\home\\sen') ? newerFile : missingFile, flags),
      readdirSync: () => ['sen']
    }
  );
  t.after(() => runtime.stop());
  await runtime.refresh({ provider: 'claude' }, 'manual');
  const first = runtime.getSnapshot().providers[0];
  assert.equal(first.status, 'ok');
  assert.equal(first.source, 'local');
  assert.equal(first.accountKey, SHARED_LOCAL_QUOTA_ACCOUNT_KEY);
  assert.equal(first.windows.find(w => w.kind === 'weekly').usedPercent, 33);

  // Stop WSL: retains previous observation as ok so Hub does not regress to an older Mac snapshot.
  distrosRunning = false;
  await runtime.refresh({ provider: 'claude' }, 'manual');
  const afterStop = runtime.getSnapshot().providers[0];
  assert.equal(afterStop.status, 'ok');
  assert.equal(afterStop.windows.find(w => w.kind === 'weekly').usedPercent, 33);

  // Fresh Windows device with WSL never started returns notConfigured so Hub shows Mac reading.
  const coldWin = (await probeLimitProvider('claude', { ...opt, deviceId: 'cold-win' }, {}, {
    ...winDeps,
    exec: stoppedExec,
    wslQuotaPaths: undefined
  }))[0];
  assert.equal(coldWin.status, 'notConfigured');

  // Multi-distro WSL: Debian stops while Ubuntu (without cache) stays running -> keeps 33% as ok.
  let runningDistros = ['Debian', 'Ubuntu'];
  const multiRuntime = createLimitsRuntime(
    { ...opt, deviceId: 'win-multi-distro' },
    {
      ...winDeps,
      autoStart: false,
      exec: () => Buffer.from(runningDistros.length ? runningDistros.join('\n') + '\n' : ''),
      wslQuotaPaths: undefined,
      lstat: (target) => {
        if (target.includes('Debian\\home\\sen')) return fs.promises.lstat(newerFile);
        return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      },
      open: (target, flags) => fs.promises.open(target.includes('Debian\\home\\sen') ? newerFile : missingFile, flags),
      readdirSync: (dirPath) => (dirPath.includes('Debian') ? ['sen'] : ['ubuntu'])
    }
  );
  t.after(() => multiRuntime.stop());
  await multiRuntime.refresh({ provider: 'claude' }, 'manual');
  assert.equal(multiRuntime.getSnapshot().providers[0].status, 'ok');
  assert.equal(multiRuntime.getSnapshot().providers[0].windows.find(w => w.kind === 'weekly').usedPercent, 33);

  runningDistros = ['Ubuntu'];
  await multiRuntime.refresh({ provider: 'claude' }, 'manual');
  assert.equal(multiRuntime.getSnapshot().providers[0].status, 'ok');
  assert.equal(multiRuntime.getSnapshot().providers[0].windows.find(w => w.kind === 'weekly').usedPercent, 33);

  runningDistros = [];
  await multiRuntime.refresh({ provider: 'claude' }, 'manual');
  assert.equal(multiRuntime.getSnapshot().providers[0].status, 'ok');
  assert.equal(multiRuntime.getSnapshot().providers[0].windows.find(w => w.kind === 'weekly').usedPercent, 33);

  // Multi-distro WSL where BOTH distros have caches: stopping newer Debian must not regress to older Ubuntu (17%).
  const ubuntuOlderFile = path.join(dir, 'ubuntu-older.json');
  fs.writeFileSync(ubuntuOlderFile, JSON.stringify(cache(base - 30 * 60_000, 17)));
  let bothDistros = ['Debian', 'Ubuntu'];
  const dualCacheRuntime = createLimitsRuntime(
    { ...opt, deviceId: 'win-dual-cache' },
    {
      ...winDeps,
      autoStart: false,
      exec: () => Buffer.from(bothDistros.length ? bothDistros.join('\n') + '\n' : ''),
      wslQuotaPaths: undefined,
      lstat: (target) => {
        if (target.includes('Debian\\home\\sen')) return fs.promises.lstat(newerFile);
        if (target.includes('Ubuntu\\home\\ubuntu')) return fs.promises.lstat(ubuntuOlderFile);
        return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      },
      open: (target, flags) => fs.promises.open(
        target.includes('Debian\\home\\sen') ? newerFile
          : target.includes('Ubuntu\\home\\ubuntu') ? ubuntuOlderFile : missingFile,
        flags
      ),
      readdirSync: (dirPath) => (dirPath.includes('Debian') ? ['sen'] : ['ubuntu'])
    }
  );
  t.after(() => dualCacheRuntime.stop());
  await dualCacheRuntime.refresh({ provider: 'claude' }, 'manual');
  assert.equal(dualCacheRuntime.getSnapshot().providers[0].windows.find(w => w.kind === 'weekly').usedPercent, 33);

  bothDistros = ['Ubuntu'];
  await dualCacheRuntime.refresh({ provider: 'claude' }, 'manual');
  assert.equal(dualCacheRuntime.getSnapshot().providers[0].status, 'ok');
  assert.equal(dualCacheRuntime.getSnapshot().providers[0].windows.find(w => w.kind === 'weekly').usedPercent, 33);
  assert.equal(dualCacheRuntime.getSnapshot().providers[0].updatedAt, new Date(base - 2 * 60_000).toISOString());

  bothDistros = [];
  await dualCacheRuntime.refresh({ provider: 'claude' }, 'manual');
  assert.equal(dualCacheRuntime.getSnapshot().providers[0].status, 'ok');
  assert.equal(dualCacheRuntime.getSnapshot().providers[0].windows.find(w => w.kind === 'weekly').usedPercent, 33);
});

test('bidirectional Hub sync merges Mac and Windows local caches, keeps newer offline reading, and merges SQLite history', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-local-sync-'));
  let now = Date.parse('2026-12-21T10:00:00.000Z');
  const resetIso = new Date(now + 2 * 24 * 60 * 60_000).toISOString();
  const store = createLimitsHistoryStore(path.join(dir, 'sync.sqlite'), { now: () => now });
  t.after(async () => {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const macRow = (atIso, used) => mapClaudeUsageToProvider(
    { seven_day: { utilization: used, resets_at: resetIso } },
    { source: 'local', accountKey: SHARED_LOCAL_QUOTA_ACCOUNT_KEY, updatedAt: atIso }
  );
  const winRow = (atIso, used) => mapClaudeUsageToProvider(
    { seven_day: { utilization: used, resets_at: resetIso } },
    { source: 'local', accountKey: SHARED_LOCAL_QUOTA_ACCOUNT_KEY, updatedAt: atIso }
  );

  // 1. Mac refreshes at 10:00 (20%), Windows updates at 10:30 (35%) -> single merged card showing 35%.
  const t1000 = '2026-12-21T10:00:00.000Z';
  const t1030 = '2026-12-21T10:30:00.000Z';
  const t1100 = '2026-12-21T11:00:00.000Z';
  now = Date.parse('2026-12-21T10:35:00.000Z');
  const bothOnline = aggregateLimits([
    { deviceId: 'mac', stale: false, limits: { providers: [macRow(t1000, 20)] } },
    { deviceId: 'win', stale: false, limits: { providers: [winRow(t1030, 35)] } }
  ], 600_000, now);
  assert.equal(bothOnline.providers.length, 1);
  assert.equal(bothOnline.providers[0].windows[0].usedPercent, 35);
  assert.equal(bothOnline.providers[0].stale, false);
  await store.record('client|hub', bothOnline);
  await store.record('client|hub', bothOnline); // duplicate read ignored

  // 2. Windows sleeps and goes device.stale=true at 10:50 -> Mac (10:00, online) MUST NOT overwrite 10:30!
  now = Date.parse('2026-12-21T10:50:00.000Z');
  const winOffline = aggregateLimits([
    { deviceId: 'mac', stale: false, limits: { providers: [macRow(t1000, 20)] } },
    { deviceId: 'win', stale: true, limits: { providers: [winRow(t1030, 35)] } }
  ], 600_000, now);
  assert.equal(winOffline.providers.length, 1);
  assert.equal(winOffline.providers[0].sourceDeviceId, 'win');
  assert.equal(winOffline.providers[0].windows[0].usedPercent, 35);
  assert.equal(winOffline.providers[0].stale, false);

  // 2b. Windows online but reporting retained unavailable (e.g. read failure) at 10:30 -> MUST NOT regress to Mac 10:00 ok!
  const legacyMacKey = localQuotaLegacyAccountKey({ deviceId: 'mac' });
  const winUnavailableWins = aggregateLimits([
    { deviceId: 'mac', stale: false, limits: { providers: [{ ...macRow(t1000, 20), accountKeyAliases: localQuotaAccountKeyAliases({ deviceId: 'mac' }) }] } },
    { deviceId: 'win', stale: false, limits: { providers: [{ ...winRow(t1030, 35), status: 'unavailable', accountKeyAliases: localQuotaAccountKeyAliases({ deviceId: 'win' }) }] } }
  ], 600_000, now);
  assert.equal(winUnavailableWins.providers.length, 1);
  assert.equal(winUnavailableWins.providers[0].sourceDeviceId, 'win');
  assert.equal(winUnavailableWins.providers[0].windows[0].usedPercent, 35);
  assert.ok(winUnavailableWins.providers[0].accountKeyAliases.includes(legacyMacKey));

  // 2c. All 6 permutations of A (Mac ok 10:00 20%), B (Win unavailable 10:30 35%), C (Peer unavailable 10:40 empty)
  // must consistently select B (35%) and preserve Mac's legacy alias.
  const devA = { deviceId: 'mac', stale: false, limits: { providers: [{ ...macRow(t1000, 20), accountKeyAliases: localQuotaAccountKeyAliases({ deviceId: 'mac' }) }] } };
  const devB = { deviceId: 'win', stale: false, limits: { providers: [{ ...winRow(t1030, 35), status: 'unavailable', accountKeyAliases: localQuotaAccountKeyAliases({ deviceId: 'win' }) }] } };
  const devC = { deviceId: 'peer', stale: false, limits: { providers: [{ provider: 'claude', source: 'local', accountKey: SHARED_LOCAL_QUOTA_ACCOUNT_KEY, status: 'unavailable', updatedAt: '2026-12-21T10:40:00.000Z', windows: [] }] } };
  for (const order of [
    [devA, devB, devC],
    [devA, devC, devB],
    [devB, devA, devC],
    [devB, devC, devA],
    [devC, devA, devB],
    [devC, devB, devA]
  ]) {
    const result = aggregateLimits(order, 600_000, now);
    assert.equal(result.providers.length, 1);
    assert.equal(result.providers[0].sourceDeviceId, 'win', order.map(d => d.deviceId).join('->'));
    assert.equal(result.providers[0].windows[0].usedPercent, 35, order.map(d => d.deviceId).join('->'));
    assert.ok(result.providers[0].accountKeyAliases.includes(legacyMacKey), order.map(d => d.deviceId).join('->'));
  }

  // 2d. Mixed local + OAuth under the same accountKey must produce identical results across all 6 permutations.
  const mixedNow = Date.parse('2026-12-21T10:36:00.000Z');
  const devOauth = { deviceId: 'oauth-box', stale: false, limits: { providers: [mapClaudeUsageToProvider({ seven_day: { utilization: 17, resets_at: resetIso } }, { source: 'oauth', accountKey: SHARED_LOCAL_QUOTA_ACCOUNT_KEY, updatedAt: '2026-12-21T10:28:00.000Z' })] } };
  for (const order of [
    [devA, devB, devOauth],
    [devA, devOauth, devB],
    [devB, devA, devOauth],
    [devB, devOauth, devA],
    [devOauth, devA, devB],
    [devOauth, devB, devA]
  ]) {
    const result = aggregateLimits(order, 600_000, mixedNow);
    assert.equal(result.providers.length, 1);
    assert.equal(result.providers[0].sourceDeviceId, 'oauth-box', order.map(d => d.deviceId).join('->'));
    assert.equal(result.providers[0].windows[0].usedPercent, 17, order.map(d => d.deviceId).join('->'));
    assert.ok(result.providers[0].accountKeyAliases.includes(legacyMacKey), order.map(d => d.deviceId).join('->'));
  }

  const devBOk = { deviceId: 'win', stale: false, limits: { providers: [{ ...winRow(t1030, 35), status: 'ok', accountKeyAliases: localQuotaAccountKeyAliases({ deviceId: 'win' }) }] } };
  for (const order of [
    [devA, devBOk, devOauth],
    [devA, devOauth, devBOk],
    [devBOk, devA, devOauth],
    [devBOk, devOauth, devA],
    [devOauth, devA, devBOk],
    [devOauth, devBOk, devA]
  ]) {
    const result = aggregateLimits(order, 600_000, mixedNow);
    assert.equal(result.providers.length, 1);
    assert.equal(result.providers[0].sourceDeviceId, 'win', order.map(d => d.deviceId).join('->'));
    assert.equal(result.providers[0].windows[0].usedPercent, 35, order.map(d => d.deviceId).join('->'));
    assert.ok(result.providers[0].accountKeyAliases.includes(legacyMacKey), order.map(d => d.deviceId).join('->'));
  }

  // 3. Mac manually refreshes CCGuard at 11:00 (48%) -> supersedes Windows 10:30.
  now = Date.parse('2026-12-21T11:01:00.000Z');
  const macRefreshed = aggregateLimits([
    { deviceId: 'mac', stale: false, limits: { providers: [macRow(t1100, 48)] } },
    { deviceId: 'win', stale: true, limits: { providers: [winRow(t1030, 35)] } }
  ], 600_000, now);
  assert.equal(macRefreshed.providers.length, 1);
  assert.equal(macRefreshed.providers[0].sourceDeviceId, 'mac');
  assert.equal(macRefreshed.providers[0].windows[0].usedPercent, 48);
  await store.record('client|hub', macRefreshed);

  const history = await store.query('client|hub', macRefreshed.providers[0]);
  const weekly = history.windows.find(w => w.window.kind === 'weekly');
  assert.deepEqual(weekly.points.map(p => p.value), [35, 48]);
});

test('upgrading from legacy per-device Mac accountKey seamlessly adopts existing SQLite history', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-local-legacy-history-'));
  let now = Date.parse('2026-12-21T10:00:00.000Z');
  const resetIso = new Date(now + 2 * 24 * 60 * 60_000).toISOString();
  const store = createLimitsHistoryStore(path.join(dir, 'legacy.sqlite'), { now: () => now });
  t.after(async () => {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const macDeviceId = 'mac-daily-host';
  const legacyKey = localQuotaLegacyAccountKey({ deviceId: macDeviceId });
  const legacyAliases = localQuotaAccountKeyAliases({ deviceId: macDeviceId });
  assert.deepEqual(legacyAliases, [legacyKey]);
  assert.deepEqual(localQuotaAccountKeyAliases({ deviceId: macDeviceId, claudeLocalQuotaAccountKey: accountKey }), []);

  // Pre-upgrade Mac recorded under hashKey('claude-local-quota', deviceId).
  const preUpgrade = mapClaudeUsageToProvider(
    { seven_day: { utilization: 12, resets_at: resetIso } },
    { source: 'local', accountKey: legacyKey, updatedAt: new Date(now).toISOString() }
  );
  await store.record('host|local', { refreshMs: 300_000, providers: [preUpgrade] });

  // Post-upgrade: Windows produces a newer observation under the shared key; Hub merges Mac's alias.
  now = Date.parse('2026-12-21T10:30:00.000Z');
  const macUpgraded = mapClaudeUsageToProvider(
    { seven_day: { utilization: 12, resets_at: resetIso } },
    { source: 'local', accountKey: SHARED_LOCAL_QUOTA_ACCOUNT_KEY, accountKeyAliases: legacyAliases, updatedAt: '2026-12-21T10:00:00.000Z' }
  );
  const winUpgraded = mapClaudeUsageToProvider(
    { seven_day: { utilization: 29, resets_at: resetIso } },
    { source: 'local', accountKey: SHARED_LOCAL_QUOTA_ACCOUNT_KEY, accountKeyAliases: localQuotaAccountKeyAliases({ deviceId: 'win-laptop' }), updatedAt: new Date(now).toISOString() }
  );
  const merged = aggregateLimits([
    { deviceId: macDeviceId, stale: false, limits: { providers: [macUpgraded] } },
    { deviceId: 'win-laptop', stale: false, limits: { providers: [winUpgraded] } }
  ], 600_000, now);
  assert.equal(merged.providers.length, 1);
  assert.ok(merged.providers[0].accountKeyAliases.includes(legacyKey));
  await store.record('host|local', merged);

  const history = await store.query('host|local', merged.providers[0]);
  const weekly = history.windows.find(w => w.window.kind === 'weekly');
  assert.deepEqual(weekly.points.map(p => p.value), [12, 29]);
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
    write({ version: 1, observed_at: observed / 1000, windows: {
      five_hour: { used_percentage: 0, resets_at: null },
      seven_day: { used_percentage: used, resets_at: reset / 1000 }
    } });
    await runtime.refresh({ provider: 'claude' }, 'manual');
    const snapshot = runtime.getSnapshot();
    assert.equal(snapshot.refreshMs, 60_000);
    const limits = aggregate(snapshot);
    row = limits.providers[0];
    assert.equal(row.updatedAt, new Date(observed).toISOString());
    assert.equal(row.stale, false);
    // Offline device or >15m age does NOT mark Claude local quota stale anymore.
    assert.equal(aggregate(snapshot, now, true).providers[0].stale, false);
    assert.equal(aggregate(snapshot, observed + 15 * 60_000).providers[0].stale, false);
    // Future observation beyond clock skew still marks stale.
    assert.equal(aggregate(snapshot, observed - 61_000).providers[0].stale, true);
    // Non-local source still follows ordinary staleness.
    assert.equal(aggregate({ ...snapshot, providers: [{ ...row, source: 'oauth' }] }, observed + 15 * 60_000).providers[0].stale, true);
    await store.record('local', limits);
    await store.record('local', limits);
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
