'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { releasePlan, selectArtifact, selectPackages, verifyDownloads, publishRelease, RECOVERY } = require('../../scripts/publish-ccguard-release');

const env = {
  GITHUB_REPOSITORY: 'jlyzxt/token-monitor',
  GITHUB_EVENT_NAME: 'push',
  GITHUB_REF: 'refs/tags/ccguard-v0.116.0-r1',
  GITHUB_REF_NAME: 'ccguard-v0.116.0-r1',
  GITHUB_SHA: 'cdda66eaf070fae6d73dcdb297e519557ad32527',
  GITHUB_RUN_ID: '52127363562',
  GITHUB_RUN_ATTEMPT: '3'
};
const plan = releasePlan(env, '0.116.0');
const payload = Buffer.from('test package payload');
const digest = `sha256:${createHash('sha256').update(payload).digest('hex')}`;

function job(name, attempt, start, end, conclusion = 'success', runId = plan.runId) {
  return {
    name, run_attempt: attempt, run_id: runId, head_sha: plan.sha,
    status: 'completed', runner_name: 'Hosted runner', conclusion, started_at: start, completed_at: end
  };
}

function artifact(platform, id, attempt, created, runId = plan.runId) {
  return {
    id, name: `${plan.prefix}-${platform}-a${attempt}.zip`, digest,
    size_in_bytes: payload.length, created_at: created, expired: false,
    workflow_run: { id: runId, head_sha: plan.sha }
  };
}

const first = '2026-12-27T15:06:24Z';
const last = '2026-12-27T15:08:01Z';
const jobs = [
  job('verify', 1, '2026-12-27T15:05:33Z', '2026-12-27T15:06:21Z'),
  job('Package win-x64', 1, first, last),
  job('Package win-x64', 3, first, last)
];
const macRunId = 33;
const macJobs = [job('Package mac-arm64', 1, first, last, 'success', macRunId)];
const mac = artifact('mac-arm64', 17985963235, 1, '2026-12-27T15:07:53Z', macRunId);
const windows = artifact('win-x64', 17983905200, 1, '2026-12-27T15:07:53Z');

function runInfo(id, ref, attempt, workflow, sha = plan.sha) {
  return {
    id, path: `.github/workflows/${workflow}.yml`, event: 'push', head_branch: ref, head_sha: sha,
    repository: { full_name: plan.repo }, head_repository: { full_name: plan.repo },
    run_attempt: attempt, status: 'completed', conclusion: 'success'
  };
}

function packagesApi({ windowsJobs = jobs, windowsArtifacts = [windows], macSucceeded = true, macAssets = [mac] } = {}) {
  return endpoint => {
    const macAttempt = macSucceeded ? 1 : 3;
    const macRun = runInfo(macRunId, plan.tag, macAttempt, 'pack-ccguard-mac');
    macRun.conclusion = macSucceeded ? 'success' : 'failure';
    if (endpoint.includes('/git/ref/tags/')) return { ref: env.GITHUB_REF, object: { type: 'commit', sha: plan.sha } };
    if (endpoint.endsWith(`/runs/${plan.runId}`)) return runInfo(plan.runId, plan.tag, 3, 'pack-ccguard');
    if (endpoint.includes(`/runs/${plan.runId}/jobs?`)) return [{ jobs: windowsJobs }];
    if (endpoint.includes(`/runs/${plan.runId}/artifacts?`)) return [{ artifacts: windowsArtifacts }];
    if (endpoint.endsWith(`/runs/${macRunId}`)) return macRun;
    if (endpoint.includes(`/runs/${macRunId}/artifacts?`)) return [{ artifacts: macAssets }];
    const attempt = /attempts\/(\d+)(\/jobs)?$/.exec(endpoint);
    if (attempt && !attempt[2]) return { ...macRun, run_attempt: Number(attempt[1]) };
    if (attempt && attempt[2]) return { jobs: macSucceeded ? macJobs : [
      job('Package mac-arm64', Number(attempt[1]), first, last, 'failure', macRunId)
    ] };
    throw new Error(`Unexpected endpoint ${endpoint}`);
  };
}
const success = { runId: macRunId, attempt: 1, result: 'success', failures: [] };
const failed = { runId: macRunId, attempt: 3, result: 'failure', failures: Array(3).fill('macOS runner or packaging step (failure)') };
const { selected } = selectPackages(packagesApi(), plan, success);

test('accepts stable semver and a positive local revision on the fork only', () => {
  assert.equal(plan.prefix, 'Token-Monitor-CCGuard-v0.116.0-r1');
  const next = 'ccguard-v0.116.0-r10';
  assert.equal(releasePlan({ ...env, GITHUB_REF_NAME: next, GITHUB_REF: `refs/tags/${next}` }, '0.116.0').tag, next);
  for (const tag of ['ccguard-20261227-01', 'ccguard-20261229-01-win', 'ccguard-v0.116.0-r1-mac', 'ccguard-v0.116.0-r1-win',
    'ccguard-v0.116.0-r01', 'ccguard-v0.116.0-r0', 'ccguard-v00.116.0-r1', 'ccguard-v0.115.0-r1']) {
    assert.throws(() => releasePlan({ ...env, GITHUB_REF_NAME: tag, GITHUB_REF: `refs/tags/${tag}` }, '0.116.0'), /package.json version/);
  }
  for (const overrides of [{ GITHUB_REPOSITORY: 'Javis603/token-monitor' }, { GITHUB_EVENT_NAME: 'workflow_dispatch' },
    { GITHUB_REF: 'refs/heads/dev-local' }]) {
    assert.throws(() => releasePlan({ ...env, ...overrides }, '0.116.0'), /tag push/);
  }
});

test('selects both verified packages across runs and reuses copied Windows jobs in a partial rerun', () => {
  assert.deepEqual(selected.map(asset => asset.id), [windows.id, mac.id]);
  assert.deepEqual(selected.map(asset => asset.releaseName), [
    'Token-Monitor-CCGuard-v0.116.0-r1-win-x64.zip', 'Token-Monitor-CCGuard-v0.116.0-r1-mac-arm64.zip'
  ]);
  assert.match(selected[0].name, /-win-x64-a1\.zip$/);
});

test('allows Windows only after three terminal Mac failures and includes a reason', () => {
  const api = packagesApi({ macSucceeded: false });
  const result = selectPackages(api, plan, failed);
  assert.deepEqual(result.selected, [selected[0]]);
  assert.match(result.macNote, /attempt 3/);
  assert.throws(() => selectPackages(api, plan, { ...failed, attempt: 2 }), /changed after coordination/);
});

test('rejects failed tests, failed Windows, and missing or wrong products', () => {
  for (const name of ['verify', 'Package win-x64']) {
    const windowsJobs = jobs.map(row => row.name === name ? { ...row, conclusion: 'failure' } : row);
    assert.throws(() => selectPackages(packagesApi({ windowsJobs }), plan, success), /no matching successful execution/);
  }
  assert.throws(() => selectPackages(packagesApi({ macAssets: [] }), plan, success), /missing/);
  assert.throws(() => selectArtifact(plan, jobs, [windows, { ...windows, id: 10 }], 'win-x64'), /ambiguous/);
  for (const change of [
    { expired: true }, { digest: 'unknown' }, { workflow_run: { id: 1, head_sha: plan.sha } },
    { workflow_run: { id: plan.runId, head_sha: 'a'.repeat(40) } }, { created_at: '2026-12-27T15:30:00Z' },
    { name: windows.name.replace('0.116.0', '0.115.0') }
  ]) {
    assert.throws(() => selectArtifact(plan, jobs, [{ ...windows, ...change }], 'win-x64'), /provenance|missing/);
  }
});

function historicalSelection(ref, change = {}) {
  const recovery = releasePlan({ ...env, GITHUB_REF: `refs/tags/${ref}`, GITHUB_REF_NAME: ref }, '0.116.0');
  assert.equal(recovery.mode, 'recover');
  assert.equal(recovery.sha, RECOVERY.sourceSha);
  assert.equal(recovery.workflowSha, env.GITHUB_SHA);
  const history = [job('verify', 1, first, last), job('Package win-x64', 1, first, last)].map(row => ({
    ...row, run_id: RECOVERY.runId, head_sha: recovery.sha
  }));
  const old = { ...windows, name: RECOVERY.artifactName, digest: RECOVERY.digest, id: RECOVERY.artifactId,
    size_in_bytes: RECOVERY.size, workflow_run: { id: RECOVERY.runId, head_sha: recovery.sha } };
  const api = endpoint => {
    if (endpoint.includes('/git/ref/tags/')) return endpoint.endsWith(ref) ? {
      ref: `refs/tags/${ref}`, object: { type: 'commit', sha: recovery.workflowSha }
    } : { ref: `refs/tags/${RECOVERY.tag}`, object: { type: 'commit', sha: recovery.sha } };
    if (endpoint.endsWith(`/runs/${RECOVERY.runId}`)) return runInfo(
      RECOVERY.runId, RECOVERY.sourceTag, 1, 'pack-ccguard', recovery.sha
    );
    if (endpoint.includes('/jobs?')) return [{ jobs: history }];
    if (endpoint.includes('/artifacts?')) return [{ artifacts: [{ ...old, ...change }] }];
    throw new Error(`Unexpected endpoint ${endpoint}`);
  };
  return selectPackages(api, recovery, null).selected;
}

test('only the two exact recovery control refs accept the pinned historical Windows run and artifact', () => {
  const [asset] = historicalSelection(RECOVERY.retryRef);
  assert.deepEqual(historicalSelection(RECOVERY.ref), [asset]);
  assert.equal(asset.id, RECOVERY.artifactId);
  assert.equal(asset.releaseName, selected[0].releaseName);
  assert.throws(() => historicalSelection(`${RECOVERY.ref}-03`), /package.json version/);
  for (const changed of [{ id: 99 }, { digest }, { size_in_bytes: payload.length }]) {
    assert.throws(() => historicalSelection(RECOVERY.retryRef, changed), /recovery pin/);
  }
});

test('recovery verifies the historical ZIP listing with both files at their original paths', async t => {
  // Captured with unzip -Z1 against artifact 18127194247.
  const listing = fs.readFileSync(path.join(__dirname, '../fixtures/ccguard-legacy-win-zip.txt'), 'utf8').trimEnd().split(/\r?\n/);
  const [asset] = historicalSelection(RECOVERY.retryRef);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ccguard-legacy-zip-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  // Mock only the download bytes. The archive member listing comes from the actual artifact.
  const fixture = { ...asset, digest, size: payload.length };
  fs.writeFileSync(path.join(directory, asset.name), payload);
  await verifyDownloads(directory, [fixture], () => listing);
  for (const member of asset.members) {
    const relocated = listing.map(entry => entry === member ? member.replace('dist/ccguard/win-unpacked/', 'other/') : entry);
    await assert.rejects(verifyDownloads(directory, [fixture], () => relocated), /missing or duplicate ZIP member/);
    await assert.rejects(verifyDownloads(directory, [fixture], () => [...listing, member]), /missing or duplicate ZIP member/);
  }
  await assert.rejects(verifyDownloads(directory, [{ ...selected[0], name: asset.name }], () => listing), /missing or duplicate ZIP member/);
  await assert.rejects(verifyDownloads(directory, [{ ...fixture, digest: asset.digest }], () => listing), /digest mismatch/);

  if (process.env.CCGUARD_RECOVERY_ZIP) {
    const archive = path.resolve(process.env.CCGUARD_RECOVERY_ZIP);
    assert.equal(path.basename(archive), asset.name);
    await verifyDownloads(path.dirname(archive), [asset]);
    t.diagnostic(`Verified actual artifact ${asset.id}: ${asset.size} bytes, SHA-256, and both nested members`);
  }
});

test('verifies downloaded bytes and rejects an extra wrapper ZIP', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ccguard-release-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  for (const asset of selected) fs.writeFileSync(path.join(directory, asset.name), payload);
  const members = file => selected.find(asset => file.endsWith(asset.name)).members;
  await verifyDownloads(directory, selected, members);
  await assert.rejects(verifyDownloads(directory, selected, file => [path.basename(file)]), /missing or duplicate ZIP member/);
  fs.writeFileSync(path.join(directory, windows.name), Buffer.alloc(payload.length));
  await assert.rejects(verifyDownloads(directory, selected, members), /digest mismatch/);
});

function githubMock(wantedAssets = selected, expectedPlan = plan, releaseId = 123) {
  const releases = [];
  const assets = [];
  const writes = [];
  let tagSha = expectedPlan.sha;
  let interrupt = false;
  const api = (endpoint, { method, body, file } = {}) => {
    if (method) writes.push([method, endpoint, body]);
    if (endpoint.includes('/git/ref/tags/')) {
      const control = expectedPlan.mode === 'recover' && endpoint.endsWith(expectedPlan.ref);
      return { ref: `refs/tags/${control ? expectedPlan.ref : expectedPlan.tag}`,
        object: { type: 'commit', sha: control ? expectedPlan.workflowSha : tagSha } };
    }
    if (endpoint.endsWith('/releases?per_page=100')) return [releases];
    if (endpoint.endsWith('/releases') && method === 'POST') {
      const release = { ...body, id: releaseId, html_url: 'https://example.test/ccguard' };
      releases.push(release);
      return release;
    }
    if (endpoint.endsWith(`/${releaseId}/assets?per_page=100`)) return [[...assets]];
    if (endpoint.startsWith('https://uploads.github.com/')) {
      assert.equal(releases[0].draft, true, 'must upload assets while still a draft');
      const wanted = wantedAssets.find(asset => asset.name === path.basename(file));
      assert.ok(endpoint.endsWith(`name=${wanted.releaseName}`));
      const row = { id: wanted.id, name: wanted.releaseName, digest: wanted.digest, size: wanted.size, state: 'uploaded' };
      if (row.id === mac.id && interrupt) {
        assets.push({ ...row, state: 'starter', digest: null });
        throw new Error('interrupted upload');
      }
      assets.push(row);
      return row;
    }
    if (method === 'DELETE') {
      const index = assets.findIndex(asset => endpoint.endsWith(`/assets/${asset.id}`));
      assert.ok(index >= 0);
      assets.splice(index, 1);
      return;
    }
    if (method === 'PATCH') {
      assert.equal(assets.length, wantedAssets.length);
      Object.assign(releases[0], body);
      return releases[0];
    }
    throw new Error(`Unexpected endpoint ${endpoint}`);
  };
  return { api, releases, assets, writes, interrupt: value => { interrupt = value; },
    moveTag: () => { tagSha = 'a'.repeat(40); } };
}

test('stages two assets, publishes a non-latest prerelease and treats an exact rerun as a no-op', () => {
  const remote = githubMock();
  assert.equal(publishRelease(remote.api, plan, selected, '/zips'), 'https://example.test/ccguard');
  assert.deepEqual(remote.writes.map(([method]) => method), ['POST', 'POST', 'POST', 'PATCH']);
  assert.equal(remote.writes[0][2].draft, true);
  assert.equal(remote.writes[0][2].target_commitish, plan.sha);
  assert.deepEqual(remote.writes[3][2], { draft: false, prerelease: true, make_latest: 'false' });
  assert.match(remote.releases[0].body, new RegExp(digest.slice(7)));
  remote.writes.length = 0;
  assert.equal(publishRelease(remote.api, plan, selected, '/zips'), remote.releases[0].html_url);
  assert.deepEqual(remote.writes, []);
  remote.assets[0].digest = 'wrong';
  assert.throws(() => publishRelease(remote.api, plan, selected, '/zips'), /mismatched Release asset/);
  assert.deepEqual(remote.writes, []);
});

test('an interrupted draft upload can resume without overwriting a verified asset', () => {
  const remote = githubMock();
  remote.interrupt(true);
  assert.throws(() => publishRelease(remote.api, plan, selected, '/zips'), /interrupted/);
  assert.equal(remote.releases[0].draft, true);
  remote.writes.length = 0;
  remote.interrupt(false);
  publishRelease(remote.api, plan, selected, '/zips');
  assert.deepEqual(remote.writes.map(([method]) => method), ['DELETE', 'POST', 'PATCH']);
  assert.equal(remote.assets[0].id, windows.id);
});

test('does not write when the tag moved', () => {
  const remote = githubMock();
  remote.moveTag();
  assert.throws(() => publishRelease(remote.api, plan, selected, '/zips'), /tag no longer points/);
  assert.deepEqual(remote.writes, []);
});

test('Windows fallback publishes one asset and refuses a conflicting published asset or body', () => {
  const remote = githubMock([selected[0]]);
  const macNote = 'macOS exhausted all three attempts.';
  publishRelease(remote.api, plan, [selected[0]], '/zips', macNote);
  assert.deepEqual(remote.writes.map(([method]) => method), ['POST', 'POST', 'PATCH']);
  assert.equal(remote.releases[0].name, 'Token Monitor CCGuard v0.116.0-r1');
  assert.match(remote.releases[0].body, /exhausted/);
  remote.writes.length = 0;
  assert.throws(() => publishRelease(remote.api, plan, selected, '/zips'), /Existing Release differs/);
  assert.deepEqual(remote.writes, []);
});

test('recovery adopts only the pinned compatible draft and refuses unfamiliar assets', () => {
  const recovery = releasePlan({ ...env, GITHUB_REF: `refs/tags/${RECOVERY.ref}`, GITHUB_REF_NAME: RECOVERY.ref }, '0.116.0');
  const remote = githubMock([selected[0]], recovery, RECOVERY.draftId);
  const draft = { id: RECOVERY.draftId, draft: true, tag_name: recovery.tag, target_commitish: recovery.sha,
    name: 'Previously prepared draft', html_url: 'https://example.test/ccguard' };
  remote.releases.push(draft);
  remote.assets.push({ name: 'unverified.zip', id: 44, state: 'uploaded' });
  assert.throws(() => publishRelease(remote.api, recovery, [selected[0]], '/zips', 'Windows recovery'), /mismatched Release asset/);
  assert.deepEqual(remote.writes, []);
  remote.assets.pop();
  draft.id += 1;
  assert.throws(() => publishRelease(remote.api, recovery, [selected[0]], '/zips', 'Windows recovery'), /Existing Release differs/);
  assert.deepEqual(remote.writes, []);
  draft.id = RECOVERY.draftId;
  publishRelease(remote.api, recovery, [selected[0]], '/zips', 'Windows recovery');
  assert.deepEqual(remote.writes.map(([method]) => method), ['POST', 'PATCH']);
  assert.equal(draft.name, 'Token Monitor CCGuard v0.116.0-r1');
  assert.equal(draft.draft, false);
});
