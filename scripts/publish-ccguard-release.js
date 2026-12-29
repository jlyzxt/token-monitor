'use strict';

const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { MAX_ATTEMPTS, macRunMatches, terminalMacResult, waitForMac } = require('./ccguard-mac-attempts');

const REPO = 'jlyzxt/token-monitor';
const WORKFLOW = '.github/workflows/pack-ccguard.yml';
const CONTENTS = {
  'win-x64': ['Token Monitor CCGuard.exe', 'resources/windows-dock/TokenMonitor.DockBackdrop.exe'],
  'mac-arm64': ['Token Monitor CCGuard.app/Contents/Info.plist']
};
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const RECOVERY = {
  ref: 'ccguard-recover-v0.116.0-r1',
  retryRef: 'ccguard-recover-v0.116.0-r1-02',
  tag: 'ccguard-v0.116.0-r1',
  sourceSha: '8b99dd1255249102162455e44f12fb6a220760bf',
  sourceTag: 'ccguard-20261229-01-win',
  runId: 52483000119,
  artifactId: 18127194247,
  artifactName: 'Token-Monitor-CCGuard-0.116.0-20261229-01-8b99dd12-win-x64-r1.zip',
  digest: 'sha256:2433e6a6feeccc0c4b7880ddc50cea9b84dc0e702a0ccb8f4de21e24a9f7fcb3',
  size: 162041251,
  draftId: 502117952
};

function requireMatch(condition, message) {
  if (!condition) throw new Error(message);
}

function releasePlan(env, version) {
  const { GITHUB_REPOSITORY: repo, GITHUB_REF_NAME: ref, GITHUB_SHA: workflowSha, GITHUB_EVENT_NAME: event } = env;
  requireMatch(repo === REPO && event === 'push' && env.GITHUB_REF === `refs/tags/${ref}`,
    'Only a tag push on the CCGuard fork can publish');
  const mode = ref === RECOVERY.ref || ref === RECOVERY.retryRef ? 'recover' : 'build';
  const tag = mode === 'recover' ? RECOVERY.tag : ref;
  const tagMatch = /^ccguard-v((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))-r([1-9][0-9]*)$/.exec(tag);
  requireMatch(tagMatch && tagMatch[1] === version, 'Expected ccguard-v<package.json version>-r<positive revision>');
  requireMatch(/^[a-f0-9]{40}$/.test(workflowSha), 'Invalid workflow commit');
  const runId = Number(env.GITHUB_RUN_ID);
  const runAttempt = Number(env.GITHUB_RUN_ATTEMPT);
  requireMatch([runId, runAttempt].every(number => Number.isSafeInteger(number) && number > 0),
    'Invalid workflow run or attempt');
  const sha = mode === 'recover' ? RECOVERY.sourceSha : workflowSha;
  return { repo, mode, tag, ref, sha, workflowSha, version, runId, runAttempt, prefix: `Token-Monitor-CCGuard-${tag.slice(8)}` };
}

function successfulExecution(jobs, plan, name) {
  const matching = jobs.filter(job => job.name === name);
  const latestAttempt = Math.max(...matching.map(job => job.run_attempt));
  const latest = matching.filter(job => job.run_attempt === latestAttempt);
  requireMatch(latestAttempt <= plan.runAttempt && latest.length === 1, `${name}: missing or ambiguous job`);
  const job = latest[0];
  requireMatch(job.run_id === plan.runId && job.head_sha === plan.sha && job.conclusion === 'success'
    && job.status === 'completed' && job.started_at && job.completed_at && job.started_at <= job.completed_at, `${name}: no matching successful execution`);

  // Partial reruns repeat the previous job with a new ID/attempt but unchanged execution times.
  const attempt = Math.min(...matching.filter(row => row.started_at === job.started_at
    && row.completed_at === job.completed_at && row.conclusion === 'success'
    && row.run_id === plan.runId && row.head_sha === plan.sha).map(row => row.run_attempt));
  requireMatch(Number.isSafeInteger(attempt) && attempt > 0, `${name}: invalid original attempt`);
  return { attempt, start: job.started_at, end: job.completed_at };
}

function selectArtifact(plan, jobs, artifacts, platform, legacy = false) {
  const { attempt, start, end } = successfulExecution(jobs, plan, `Package ${platform}`);
  const name = legacy ? RECOVERY.artifactName : `${plan.prefix}-${platform}-a${attempt}.zip`;
  const matches = artifacts.filter(artifact => artifact.name === name);
  requireMatch(matches.length === 1, `${name}: missing or ambiguous artifact`);
  const { id, digest, size_in_bytes: size, workflow_run: run, expired, created_at: created } = matches[0];
  requireMatch(run?.id === plan.runId && run.head_sha === plan.sha && expired === false && created >= start && created <= end
    && Number.isSafeInteger(id) && id > 0 && Number.isSafeInteger(size) && size > 0 && DIGEST.test(digest),
  `${name}: artifact provenance or digest did not match`);
  if (legacy) requireMatch(id === RECOVERY.artifactId && digest === RECOVERY.digest && size === RECOVERY.size,
    'Historical Windows artifact does not match the recovery pin');
  // The pinned historical Windows archive includes the original 7-Zip input path.
  const members = legacy ? CONTENTS[platform].map(member => `dist/ccguard/win-unpacked/${member}`) : CONTENTS[platform];
  return { name, releaseName: `${plan.prefix}-${platform}.zip`, id, runId: plan.runId, digest, size, members };
}

function selectPackages(api, plan, macResult) {
  verifyTag(api, plan);
  const runs = `repos/${REPO}/actions/runs`;
  const windowsRun = plan.mode === 'recover' ? RECOVERY.runId : plan.runId;
  const endpoint = `${runs}/${windowsRun}`;
  const windows = api(endpoint);
  requireMatch(windows.id === windowsRun && windows.path === WORKFLOW && windows.event === 'push' &&
    windows.head_sha === plan.sha && windows.head_repository?.full_name === REPO && windows.repository?.full_name === REPO,
  'Incorrect Windows run identity');
  if (plan.mode === 'recover') {
    // The old tag can be removed after migration. The historical run still records its original ref.
    requireMatch(windows.head_branch === RECOVERY.sourceTag && windows.run_attempt === 1 &&
      windows.status === 'completed' && windows.conclusion === 'success', 'Historical Windows run did not match the recovery pin');
  } else {
    requireMatch(windows.head_branch === plan.tag && windows.run_attempt === plan.runAttempt, 'Unexpected Windows ref or attempt');
  }
  const jobs = api(`${endpoint}/jobs?filter=all&per_page=100`, { pages: true }).flatMap(page => page.jobs);
  const artifacts = url => api(`${url}/artifacts?per_page=100`, { pages: true }).flatMap(page => page.artifacts);
  const source = { ...plan, runId: windowsRun, runAttempt: windows.run_attempt };
  successfulExecution(jobs, source, 'verify');
  const selected = [selectArtifact(source, jobs, artifacts(endpoint), 'win-x64', plan.mode === 'recover')];
  if (plan.mode === 'recover') return { selected, macNote: 'macOS was not part of the recovered Windows run.' };

  const macEndpoint = `${runs}/${macResult?.runId}`;
  requireMatch(Number.isSafeInteger(macResult?.runId) && macResult.runId > 0, 'Missing macOS coordination result');
  const mac = api(macEndpoint);
  requireMatch(mac.id === macResult.runId && macRunMatches(mac, plan), 'Incorrect macOS run identity');
  const outcome = terminalMacResult(api, macEndpoint, mac);
  requireMatch(JSON.stringify(outcome) === JSON.stringify(macResult), 'macOS attempt changed after coordination');
  if (outcome.result === 'success') {
    const macJobs = api(`${macEndpoint}/attempts/${outcome.attempt}/jobs`).jobs;
    selected.push(selectArtifact({ ...plan, runId: mac.id, runAttempt: outcome.attempt }, macJobs, artifacts(macEndpoint), 'mac-arm64'));
    return { selected, macNote: '' };
  }
  requireMatch(outcome.attempt === MAX_ATTEMPTS, 'macOS attempts have not been exhausted');
  const macNote = `macOS was not delivered. [macOS run](https://github.com/${REPO}/actions/runs/${mac.id}): ${outcome.failures.map((reason, i) => `attempt ${i + 1}: ${reason}`).join(' | ')}.`;
  return { selected, macNote };
}

async function verifyDownloads(directory, artifacts, listMembers = file =>
  execFileSync('unzip', ['-Z1', file], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).split('\n')) {
  requireMatch(fs.readdirSync(directory).length === artifacts.length, 'Unexpected number of downloaded ZIPs');
  for (const asset of artifacts) {
    const file = path.join(directory, asset.name);
    const stat = fs.lstatSync(file);
    requireMatch(stat.isFile() && stat.size === asset.size, `${asset.name}: incorrect ZIP size`);
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    requireMatch(`sha256:${hash.digest('hex')}` === asset.digest, `${asset.name}: downloaded ZIP digest mismatch`);
    const entries = listMembers(file);
    for (const member of asset.members) {
      requireMatch(entries.filter(entry => entry === member).length === 1,
        `${asset.name}: missing or duplicate ZIP member: ${member}`);
    }
  }
}

function gh(endpoint, options = {}) {
  const args = ['api', endpoint];
  if (options.pages) args.push('--paginate', '--slurp');
  if (options.method) args.push('--method', options.method);
  if (options.body) args.push('--input', '-', '-H', 'Content-Type: application/json');
  if (options.file) args.push('--input', options.file, '-H', 'Content-Type: application/zip');
  const output = execFileSync('gh', args, {
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 300_000,
    input: options.body && JSON.stringify(options.body)
  });
  return output ? JSON.parse(output) : undefined;
}

function verifyTag(api, plan) {
  const check = (tag, sha) => {
    const ref = api(`repos/${REPO}/git/ref/tags/${tag}`);
    requireMatch(ref.ref === `refs/tags/${tag}`, 'Unexpected tag ref');
    let object = ref.object;
    for (let depth = 0; object.type === 'tag' && depth < 5; depth += 1) {
      object = api(`repos/${REPO}/git/tags/${object.sha}`).object;
    }
    requireMatch(object.type === 'commit' && object.sha === sha, 'CCGuard tag no longer points to the tested commit');
  };
  check(plan.tag, plan.sha);
  if (plan.mode === 'recover') check(plan.ref, plan.workflowSha);
}

function publishRelease(api, plan, artifacts, directory, macNote) {
  const endpoint = `repos/${REPO}/releases`;
  const title = `Token Monitor CCGuard ${plan.tag.slice(8)}`;
  const body = [
    `Commit: \`${plan.sha}\``,
    '',
    ...artifacts.map(asset => `[${asset.releaseName} build](https://github.com/${REPO}/actions/runs/${asset.runId})`),
    '',
    ...(macNote ? [macNote, ''] : []),
    '| Download | SHA-256 |',
    '| --- | --- |',
    ...artifacts.map(({ releaseName, digest }) => `| \`${releaseName}\` | \`${digest.slice(7)}\` |`)
  ].join('\n');

  verifyTag(api, plan);
  // Listing includes drafts, unlike the published-release lookup by tag.
  const existing = api(`${endpoint}?per_page=100`, { pages: true }).flat().filter(row => row.tag_name === plan.tag);
  requireMatch(existing.length <= 1, 'More than one Release uses this tag');
  const release = existing[0] || api(endpoint, {
    method: 'POST', body: {
      tag_name: plan.tag, target_commitish: plan.sha, name: title, body,
      draft: true, prerelease: true, make_latest: 'false'
    }
  });
  const checkRelease = row => requireMatch(row.tag_name === plan.tag && row.name === title
    && row.body === body && row.prerelease, 'Existing Release differs from the expected run, commit or digests');
  const adopt = plan.mode === 'recover' && release.id === RECOVERY.draftId && release.draft === true &&
    release.tag_name === plan.tag && release.target_commitish === plan.sha;
  if (!adopt) checkRelease(release);
  requireMatch(existing.length || release.draft, 'New CCGuard release was not created as a draft');

  const releaseEndpoint = `${endpoint}/${release.id}`;
  const listAssets = () => api(`${releaseEndpoint}/assets?per_page=100`, { pages: true }).flat();
  const expected = new Map(artifacts.map(asset => [asset.releaseName, asset]));
  const checkAsset = asset => {
    const wanted = expected.get(asset.name);
    return wanted && asset.state === 'uploaded' && asset.digest === wanted.digest && asset.size === wanted.size;
  };
  const uploaded = listAssets();
  requireMatch(new Set(uploaded.map(asset => asset.name)).size === uploaded.length, 'Duplicate Release asset names');
  for (const asset of uploaded) {
    const wanted = expected.get(asset.name);
    const resumable = release.draft && wanted && asset.state === 'starter' && asset.digest == null
      && (asset.size === 0 || asset.size === wanted.size);
    requireMatch(checkAsset(asset) || resumable, `Unexpected or mismatched Release asset: ${asset.name}`);
  }

  if (!release.draft) {
    requireMatch(uploaded.length === artifacts.length, 'Published Release is missing verified assets');
    return release.html_url;
  }

  for (const asset of artifacts) {
    const previous = uploaded.find(row => row.name === asset.releaseName);
    if (previous?.state === 'uploaded') continue;
    // GitHub can leave an empty starter asset after an interrupted upload. Only repair our draft.
    if (previous) api(`${endpoint}/assets/${previous.id}`, { method: 'DELETE' });
    const added = api(`https://uploads.github.com/${releaseEndpoint}/assets?name=${encodeURIComponent(asset.releaseName)}`, {
      method: 'POST', file: path.join(directory, asset.name)
    });
    requireMatch(added.name === asset.releaseName && checkAsset(added), `Upload verification failed: ${asset.name}`);
  }

  const ready = listAssets();
  requireMatch(ready.length === artifacts.length && new Set(ready.map(asset => asset.name)).size === artifacts.length
    && ready.every(checkAsset), 'Draft is missing the verified Release assets');
  verifyTag(api, plan);
  const published = api(releaseEndpoint, { method: 'PATCH', body: { ...(adopt ? { name: title, body } : {}), draft: false, prerelease: true, make_latest: 'false' } });
  checkRelease(published);
  requireMatch(!published.draft, 'CCGuard Release is still a draft');
  return published.html_url;
}

async function main(command, directory) {
  const plan = releasePlan(process.env, require('../package.json').version);
  const output = line => fs.appendFileSync(process.env.GITHUB_OUTPUT, `${line}\n`);
  if (command === 'plan') {
    if (plan.mode === 'recover') {
      execFileSync('git', ['merge-base', '--is-ancestor', plan.sha, 'refs/remotes/origin/dev-local']);
      const source = JSON.parse(execFileSync('git', ['show', `${plan.sha}:package.json`], { encoding: 'utf8' }));
      requireMatch(source.version === plan.version, 'Recovery source version does not match the tag');
    }
    output(`mode=${plan.mode}\nprefix=${plan.prefix}`);
  } else if (command === 'wait-mac') {
    requireMatch(plan.mode === 'build', 'Recovery does not run the Mac coordinator');
    const result = await waitForMac(plan, {
      api: gh, verifyTag: () => verifyTag(gh, plan), sleep: ms => new Promise(resolve => setTimeout(resolve, ms))
    });
    output(`mac_result=${JSON.stringify(result)}`);
  } else if (command === 'select') {
    const { selected, macNote } = selectPackages(gh, plan, process.env.MAC_RESULT ? JSON.parse(process.env.MAC_RESULT) : null);
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, 'selection.json'), JSON.stringify({ plan, selected, macNote }));
    const [windows, mac] = selected;
    output(`windows_id=${windows.id}\nwindows_run=${windows.runId}`);
    if (mac) output(`mac_id=${mac.id}\nmac_run=${mac.runId}`);
  } else if (command === 'publish') {
    const selection = JSON.parse(fs.readFileSync(path.join(directory, 'selection.json'), 'utf8'));
    requireMatch(JSON.stringify(selection.plan) === JSON.stringify(plan), 'Artifact selection came from another run');
    const downloads = path.join(directory, 'zips');
    await verifyDownloads(downloads, selection.selected);
    const url = publishRelease(gh, plan, selection.selected, downloads, selection.macNote);
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `[CCGuard ${plan.tag} prerelease](${url})\n`);
    console.log(url);
  } else {
    throw new Error('Expected CCGuard release command plan, wait-mac, select or publish');
  }
}

module.exports = { releasePlan, selectArtifact, selectPackages, verifyDownloads, publishRelease, RECOVERY };

if (require.main === module) {
  main(process.argv[2], process.argv[3]).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
