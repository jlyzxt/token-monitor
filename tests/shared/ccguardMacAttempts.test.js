'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { waitForMac } = require('../../scripts/ccguard-mac-attempts');

const plan = { repo: 'jlyzxt/token-monitor', sha: 'a'.repeat(40), tag: 'ccguard-v0.116.0-r1' };

function fakeRun(outcomes) {
  let clock = 0;
  let attempt = 1;
  const writes = [];
  const cancelled = new Set();
  let checked = false;

  const run = number => {
    const outcome = outcomes[number - 1];
    const cancellation = cancelled.has(number);
    const completed = outcome !== 'queued' || cancellation;
    return { id: 42, head_sha: plan.sha, head_branch: plan.tag, path: '.github/workflows/pack-ccguard-mac.yml',
      event: 'push', repository: { full_name: plan.repo }, head_repository: { full_name: plan.repo },
      run_attempt: number, status: completed ? 'completed' : 'queued', conclusion: cancellation ? 'cancelled' : outcome };
  };
  const api = (endpoint, opts) => {
    if (opts) {
      assert.ok(checked);
      checked = false;
      if (endpoint.endsWith('/cancel')) {
        assert.equal(outcomes[attempt - 1], 'queued');
        cancelled.add(attempt);
      } else {
        assert.match(endpoint, /runs\/42\/rerun$/);
        assert.equal(run(attempt).status, 'completed');
        attempt += 1;
      }
      writes.push([endpoint.split('/').at(-1), clock]);
      return;
    }
    if (endpoint.includes('/runs?')) return { workflow_runs: [run(attempt)] };
    const match = /attempts\/(\d+)(\/jobs)?$/.exec(endpoint);
    if (!match) return run(attempt);
    const row = run(Number(match[1]));
    return match[2] ? { jobs: [{
      name: 'Package mac-arm64', run_id: row.id, head_sha: row.head_sha, run_attempt: row.run_attempt,
      status: row.status, conclusion: row.conclusion, runner_name: outcomes[row.run_attempt - 1] === 'queued' ? null : 'Mac',
      steps: [{ name: 'Build and sign macOS arm64', conclusion: row.conclusion }]
    }] } : row;
  };
  return {
    writes, api, verifyTag: () => { checked = true; }, now: () => clock,
    sleep: async ms => { clock += ms; }, log: () => {}
  };
}

for (let failures = 0; failures <= 2; failures += 1) {
  test(`macOS succeeds after ${failures} failures and retry stops`, async () => {
    const env = fakeRun([...Array(failures).fill('failure'), 'success']);
    const result = await waitForMac(plan, env);
    assert.equal(result.result, 'success');
    assert.equal(result.attempt, failures + 1);
    assert.equal(env.writes.length, failures);
    assert.ok(env.writes.every(([action]) => action === 'rerun'));
  });
}

test('queued jobs count only after cancellation; the third failed attempt ends the run', async () => {
  const env = fakeRun(['queued', 'failure', 'queued']);
  const result = await waitForMac(plan, env);
  assert.deepEqual(result.failures, [
    'Runner did not start (cancelled)', 'Build and sign macOS arm64 (failure)', 'Runner did not start (cancelled)'
  ]);
  assert.equal(result.result, 'failure');
  assert.deepEqual(env.writes.map(row => row[0]), ['cancel', 'rerun', 'rerun', 'cancel']);
  assert.equal(env.writes[0][1], 600_000);
  assert.ok(env.writes[3][1] - env.writes[2][1] >= 600_000);
});

test('a missing run times out without permitting a fallback', async () => {
  const env = fakeRun([]);
  env.api = () => ({ workflow_runs: [] });
  await assert.rejects(waitForMac(plan, env), /No matching macOS run/);
  assert.equal(env.now(), 300_000);
});

test('an unacknowledged cancellation is a coordination failure, not a failed build', async () => {
  const env = fakeRun(['queued']);
  const api = env.api;
  env.api = (endpoint, opts) => opts?.method ? undefined : api(endpoint, opts);
  await assert.rejects(waitForMac(plan, env), /did not complete macOS cancellation/);
  assert.ok(env.now() < 13 * 60_000);
});
