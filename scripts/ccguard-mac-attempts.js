'use strict';

const MAC_WORKFLOW = '.github/workflows/pack-ccguard-mac.yml';
const MAX_ATTEMPTS = 3;
const MINUTE = 60_000;

function macRunMatches(run, plan) {
  return run.path === MAC_WORKFLOW && run.event === 'push' &&
    run.head_branch === plan.tag && run.head_sha === plan.sha &&
    run.head_repository?.full_name === plan.repo && run.repository?.full_name === plan.repo;
}

function attemptResult(run, jobs) {
  if (run.status !== 'completed' || jobs.length > 1) throw new Error('Unknown macOS attempt state');
  const [job] = jobs;
  if (job && (job.name !== 'Package mac-arm64' || job.head_sha !== run.head_sha || job.run_id !== run.id ||
    job.run_attempt !== run.run_attempt || job.status !== 'completed')) throw new Error('Unexpected macOS job');
  if (run.conclusion === 'success') {
    if (job?.conclusion !== 'success') throw new Error('Missing successful macOS job');
    return 'success';
  }
  if (!['cancelled', 'failure', 'timed_out', 'startup_failure'].includes(run.conclusion)) {
    throw new Error(`Cannot classify macOS attempt: ${run.conclusion}`);
  }
  if (!job?.runner_name) return `Runner did not start (${run.conclusion})`;
  const step = ['Build and sign macOS arm64', 'Verify archived macOS app', 'Set up job'].find(name =>
    job.steps?.some(row => row.name === name && ['failure', 'cancelled', 'timed_out'].includes(row.conclusion)));
  return `${step || 'macOS runner or packaging step'} (${run.conclusion})`;
}

function terminalMacResult(api, endpoint, run) {
  if (!Number.isInteger(run.run_attempt) || run.run_attempt < 1 || run.run_attempt > MAX_ATTEMPTS) {
    throw new Error('macOS run exceeded the attempt limit');
  }
  const failures = [];
  for (let attempt = 1; attempt <= run.run_attempt; attempt += 1) {
    const attemptPath = `${endpoint}/attempts/${attempt}`;
    const row = attempt === run.run_attempt ? run : api(attemptPath);
    if (row.id !== run.id || row.run_attempt !== attempt || row.head_sha !== run.head_sha) {
      throw new Error('Unexpected macOS attempt identity');
    }
    const result = attemptResult(row, api(`${attemptPath}/jobs`).jobs);
    if (result === 'success') {
      if (attempt !== run.run_attempt) throw new Error('A verified macOS attempt was rerun');
      return { runId: run.id, attempt, result, failures };
    }
    failures.push(result);
  }
  return { runId: run.id, attempt: run.run_attempt, result: 'failure', failures };
}

async function waitForMac(plan, { api, verifyTag, now = Date.now, sleep, log = console.log }) {
  const runs = `repos/${plan.repo}/actions`;
  const deadline = now() + 140 * MINUTE;
  const discoveryDeadline = now() + 5 * MINUTE;
  let run;
  while (now() < discoveryDeadline) {
    const query = new URLSearchParams({ event: 'push', head_sha: plan.sha, per_page: '100' });
    const matches = api(`${runs}/runs?${query}`).workflow_runs.filter(row => macRunMatches(row, plan));
    if (matches.length > 1) throw new Error('Ambiguous macOS runs');
    [run] = matches;
    if (run) break;
    await sleep(15_000);
  }
  if (!Number.isSafeInteger(run?.id) || run.id < 1) throw new Error('No matching macOS run appeared within 5 minutes');
  const endpoint = `${runs}/runs/${run.id}`;
  let attempt = 0;
  let attemptStarted;
  let runnerStarted;
  let cancelRequested;
  let retryRequested;
  while (now() < deadline) {
    run = api(endpoint);
    if (!macRunMatches(run, plan) || !Number.isInteger(run.run_attempt) || run.run_attempt < Math.max(1, attempt) || run.run_attempt > MAX_ATTEMPTS) {
      throw new Error('Unexpected macOS run identity or attempt');
    }
    if (run.run_attempt !== attempt) {
      attempt = run.run_attempt;
      attemptStarted = now();
      runnerStarted = cancelRequested = retryRequested = undefined;
    }
    if (retryRequested !== undefined) {
      if (now() - retryRequested >= 2 * MINUTE) throw new Error('GitHub did not acknowledge the macOS rerun');
    } else if (run.status === 'completed') {
      const result = terminalMacResult(api, endpoint, run);
      log(`macOS run ${run.id} attempt ${attempt}: ${result.result === 'success' ? 'success' : result.failures.at(-1)}`);
      if (result.result === 'success' || attempt === MAX_ATTEMPTS) return result;
      verifyTag();
      api(`${endpoint}/rerun`, { method: 'POST' });
      retryRequested = now();
    } else if (cancelRequested !== undefined) {
      if (now() - cancelRequested >= 2 * MINUTE) throw new Error('GitHub did not complete macOS cancellation');
    } else {
      const { jobs } = api(`${endpoint}/attempts/${attempt}/jobs`);
      if (jobs.some(job => job.runner_name)) runnerStarted ??= now();
      const queuedTooLong = runnerStarted === undefined && now() - attemptStarted >= 10 * MINUTE;
      const ranTooLong = runnerStarted !== undefined && now() - runnerStarted >= 30 * MINUTE;
      if (queuedTooLong || ranTooLong) {
        const latest = api(endpoint);
        if (!macRunMatches(latest, plan) || latest.run_attempt !== attempt) throw new Error('macOS attempt changed during monitoring');
        if (latest.status === 'completed') continue;
        verifyTag();
        log(`Cancelling macOS attempt ${attempt}: ${queuedTooLong ? '10-minute queue limit' : '30-minute execution limit'}`);
        try {
          api(`${endpoint}/cancel`, { method: 'POST' });
        } catch (error) {
          const completed = api(endpoint);
          if (completed.status !== 'completed' || completed.run_attempt !== attempt || !macRunMatches(completed, plan)) throw error;
        }
        cancelRequested = now();
      }
    }
    await sleep(15_000);
  }
  throw new Error('macOS coordination exceeded 140 minutes');
}

module.exports = { MAX_ATTEMPTS, macRunMatches, terminalMacResult, waitForMac };
