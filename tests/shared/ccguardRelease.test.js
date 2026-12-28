'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { releasePlan, selectArtifacts, verifyDownloads, publishRelease } = require('../../scripts/publish-ccguard-release');

const env = {
  GITHUB_REPOSITORY: 'jlyzxt/token-monitor',
  GITHUB_EVENT_NAME: 'push',
  GITHUB_REF: 'refs/tags/ccguard-20261227-01',
  GITHUB_REF_NAME: 'ccguard-20261227-01',
  GITHUB_SHA: 'cdda66eaf070fae6d73dcdb297e519557ad32527',
  GITHUB_RUN_ID: '52127363562',
  GITHUB_RUN_ATTEMPT: '3'
};
const plan = releasePlan(env, '0.115.0');
const payload = Buffer.from('test package payload');
const digest = `sha256:${createHash('sha256').update(payload).digest('hex')}`;

function job(name, attempt, start, end, conclusion = 'success') {
  return {
    name, run_attempt: attempt, run_id: plan.runId, head_sha: plan.sha,
    status: 'completed', conclusion, started_at: start, completed_at: end
  };
}

function artifact(platform, id, attempt, created) {
  return {
    id, name: `${plan.prefix}-${platform}-r${attempt}.zip`, digest,
    size_in_bytes: payload.length, created_at: created, expired: false,
    workflow_run: { id: plan.runId, head_sha: plan.sha }
  };
}

const first = '2026-12-27T15:06:24Z';
const last = '2026-12-27T15:08:01Z';
const jobs = [
  job('verify', 1, '2026-12-27T15:05:33Z', '2026-12-27T15:06:21Z'),
  job('Package win-x64', 1, first, last),
  job('Package mac-arm64', 1, '2026-12-27T15:06:22Z', '2026-12-27T15:21:23Z', 'cancelled'),
  job('Package mac-arm64', 2, '2026-12-27T15:22:54Z', '2026-12-27T15:37:55Z', 'failure'),
  job('Package mac-arm64', 3, '2026-12-27T16:02:43Z', '2026-12-27T16:03:56Z'),
  job('Package win-x64', 3, first, last)
];
const mac = artifact('mac-arm64', 17985963235, 3, '2026-12-27T16:03:49Z');
const windows = artifact('win-x64', 17983905200, 1, '2026-12-27T15:07:53Z');
const selected = selectArtifacts(plan, jobs, [windows, mac]);

test('only a double-platform tag push on the personal fork has a release plan', () => {
  for (const suffix of ['-mac', '-win']) {
    assert.throws(() => releasePlan({ ...env, GITHUB_REF_NAME: env.GITHUB_REF_NAME + suffix,
      GITHUB_REF: env.GITHUB_REF + suffix }, '0.115.0'), /dual-platform/);
  }
  assert.throws(() => releasePlan({ ...env, GITHUB_REPOSITORY: 'Javis603/token-monitor' }, '0.115.0'), /fork/);
});

test('selects each platform from its successful execution, including copied jobs in a partial rerun', () => {
  const cancelledBuild = artifact('mac-arm64', 10, 2, '2026-12-27T15:30:00Z');
  const result = selectArtifacts(plan, jobs, [cancelledBuild, mac, windows]);
  assert.deepEqual(result.map(asset => asset.id), [mac.id, windows.id]);
  assert.match(result[0].name, /-mac-arm64-r3\.zip$/);
  assert.match(result[1].name, /-win-x64-r1\.zip$/);
});

test('fails closed on failed jobs, missing, ambiguous or stale artifacts, and incorrect provenance', () => {
  const unsuccessful = jobs.map(row => row.name === 'verify' ? { ...row, conclusion: 'failure' } : row);
  assert.throws(() => selectArtifacts(plan, unsuccessful, [mac, windows]), /verify/);
  const failedMac = jobs.map(row => row.name === 'Package mac-arm64' && row.run_attempt === 3
    ? { ...row, conclusion: 'failure' } : row);
  assert.throws(() => selectArtifacts(plan, failedMac, [mac, windows]), /successful execution/);
  assert.throws(() => selectArtifacts(plan, jobs, [windows]), /missing/);
  assert.throws(() => selectArtifacts(plan, jobs, [windows, mac, { ...mac, id: 10 }]), /ambiguous/);
  for (const change of [
    { expired: true }, { digest: 'unknown' }, { workflow_run: { id: 1, head_sha: plan.sha } },
    { workflow_run: { id: plan.runId, head_sha: 'a'.repeat(40) } }, { created_at: first },
    { name: mac.name.replace('0.115.0', '0.114.0') }
  ]) {
    assert.throws(() => selectArtifacts(plan, jobs, [windows, { ...mac, ...change }]), /provenance|missing/);
  }
});

test('verifies downloaded bytes and rejects an extra wrapper ZIP', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ccguard-release-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  for (const asset of selected) fs.writeFileSync(path.join(directory, asset.name), payload);
  const members = file => [selected.find(asset => file.endsWith(asset.name)).member];
  await verifyDownloads(directory, selected, members);
  await assert.rejects(verifyDownloads(directory, selected, file => [path.basename(file)]), /missing from ZIP/);
  fs.writeFileSync(path.join(directory, mac.name), Buffer.alloc(payload.length));
  await assert.rejects(verifyDownloads(directory, selected, members), /digest mismatch/);
});

function githubMock() {
  const releases = [];
  const assets = [];
  const writes = [];
  let tagSha = plan.sha;
  let interruptWindows = false;
  const api = (endpoint, { method, body, file } = {}) => {
    if (method) writes.push([method, endpoint, body]);
    if (endpoint.includes('/git/ref/tags/')) return {
      ref: `refs/tags/${plan.tag}`, object: { type: 'commit', sha: tagSha }
    };
    if (endpoint.endsWith('/releases?per_page=100')) return [releases];
    if (endpoint.endsWith('/releases') && method === 'POST') {
      const release = { ...body, id: 123, html_url: 'https://example.test/ccguard' };
      releases.push(release);
      return release;
    }
    if (endpoint.endsWith('/123/assets?per_page=100')) return [[...assets]];
    if (endpoint.startsWith('https://uploads.github.com/')) {
      assert.equal(releases[0].draft, true, 'must upload assets while still a draft');
      const wanted = selected.find(asset => asset.name === path.basename(file));
      assert.ok(endpoint.endsWith(`name=${wanted.name}`));
      const row = { id: wanted.id, name: wanted.name, digest: wanted.digest, size: wanted.size, state: 'uploaded' };
      if (row.name === windows.name && interruptWindows) {
        assets.push({ ...row, state: 'starter', digest: null, size: 0 });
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
      assert.equal(assets.length, 2);
      Object.assign(releases[0], body);
      return releases[0];
    }
    throw new Error(`Unexpected endpoint ${endpoint}`);
  };
  return { api, releases, assets, writes, interrupt: value => { interruptWindows = value; },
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
  assert.equal(remote.assets[0].id, mac.id);
});

test('does not write when the tag moved', () => {
  const remote = githubMock();
  remote.moveTag();
  assert.throws(() => publishRelease(remote.api, plan, selected, '/zips'), /tag no longer points/);
  assert.deepEqual(remote.writes, []);
});
