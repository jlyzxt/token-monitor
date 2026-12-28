'use strict';

const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const REPO = 'jlyzxt/token-monitor';
const PLATFORMS = ['mac-arm64', 'win-x64'];
const CONTENTS = ['Token Monitor CCGuard.app/Contents/Info.plist', 'Token Monitor CCGuard.exe'];
const DIGEST = /^sha256:[a-f0-9]{64}$/;

function requireMatch(condition, message) {
  if (!condition) throw new Error(message);
}

function releasePlan(env, version) {
  const { GITHUB_REPOSITORY: repo, GITHUB_REF_NAME: tag, GITHUB_SHA: sha, GITHUB_EVENT_NAME: event } = env;
  const tagMatch = /^ccguard-([0-9]{8}-[0-9]{2,})$/.exec(tag);
  requireMatch(repo === REPO && event === 'push' && tagMatch && env.GITHUB_REF === `refs/tags/${tag}`,
    'Only a dual-platform tag push on the CCGuard fork can publish');
  requireMatch(/^\d+\.\d+\.\d+$/.test(version) && /^[a-f0-9]{40}$/.test(sha), 'Invalid version or commit');
  const runId = Number(env.GITHUB_RUN_ID);
  const runAttempt = Number(env.GITHUB_RUN_ATTEMPT);
  requireMatch([runId, runAttempt].every(number => Number.isSafeInteger(number) && number > 0),
    'Invalid workflow run or attempt');
  return { tag, sha, version, runId, runAttempt, prefix: `Token-Monitor-CCGuard-${version}-${tagMatch[1]}-${sha.slice(0, 8)}` };
}

function successfulExecution(jobs, plan, name) {
  const matching = jobs.filter(job => job.name === name);
  const latestAttempt = Math.max(...matching.map(job => job.run_attempt));
  const latest = matching.filter(job => job.run_attempt === latestAttempt);
  requireMatch(latestAttempt <= plan.runAttempt && latest.length === 1, `${name}: missing or ambiguous job`);
  const job = latest[0];
  requireMatch(job.run_id === plan.runId && job.head_sha === plan.sha && job.conclusion === 'success'
    && job.status === 'completed' && job.started_at && job.completed_at, `${name}: no matching successful execution`);

  // Partial reruns repeat the previous job with a new ID/attempt but unchanged execution times.
  const attempt = Math.min(...matching.filter(row => row.started_at === job.started_at
    && row.completed_at === job.completed_at && row.conclusion === 'success').map(row => row.run_attempt));
  requireMatch(Number.isSafeInteger(attempt) && attempt > 0, `${name}: invalid original attempt`);
  return { attempt, start: job.started_at, end: job.completed_at };
}

function selectArtifacts(plan, jobs, artifacts) {
  successfulExecution(jobs, plan, 'verify');
  return PLATFORMS.map((platform, index) => {
    const { attempt, start, end } = successfulExecution(jobs, plan, `Package ${platform}`);
    const name = `${plan.prefix}-${platform}-r${attempt}.zip`;
    const matches = artifacts.filter(artifact => artifact.name === name);
    requireMatch(matches.length === 1, `${name}: missing or ambiguous artifact`);
    const { id, digest, size_in_bytes: size, workflow_run: run, expired, created_at: created } = matches[0];
    requireMatch(run?.id === plan.runId && run.head_sha === plan.sha && !expired && created >= start && created <= end
      && Number.isSafeInteger(id) && id > 0 && Number.isSafeInteger(size) && size > 0 && DIGEST.test(digest),
    `${name}: artifact provenance or digest did not match`);
    return { name, id, digest, size, member: CONTENTS[index] };
  });
}

async function verifyDownloads(directory, artifacts, listMembers = file =>
  execFileSync('unzip', ['-Z1', file], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).split('\n')) {
  requireMatch(artifacts.length === PLATFORMS.length && fs.readdirSync(directory).length === PLATFORMS.length,
    'Expected exactly two downloaded ZIPs');
  for (const asset of artifacts) {
    const file = path.join(directory, asset.name);
    const stat = fs.lstatSync(file);
    requireMatch(stat.isFile() && stat.size === asset.size, `${asset.name}: incorrect ZIP size`);
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    requireMatch(`sha256:${hash.digest('hex')}` === asset.digest, `${asset.name}: downloaded ZIP digest mismatch`);
    requireMatch(listMembers(file).includes(asset.member), `${asset.name}: expected executable or bundle is missing from ZIP`);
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
  const ref = api(`repos/${REPO}/git/ref/tags/${plan.tag}`);
  requireMatch(ref.ref === `refs/tags/${plan.tag}`, 'Unexpected tag ref');
  let object = ref.object;
  while (object.type === 'tag') object = api(`repos/${REPO}/git/tags/${object.sha}`).object;
  requireMatch(object.type === 'commit' && object.sha === plan.sha, 'CCGuard tag no longer points to the tested commit');
}

function publishRelease(api, plan, artifacts, directory) {
  const endpoint = `repos/${REPO}/releases`;
  const title = `Token Monitor CCGuard ${plan.version} (${plan.tag})`;
  const body = [
    `Commit: \`${plan.sha}\``,
    '',
    `[Verified workflow run](https://github.com/${REPO}/actions/runs/${plan.runId})`,
    '',
    '| Download | SHA-256 |',
    '| --- | --- |',
    ...artifacts.map(({ name, digest }) => `| \`${name}\` | \`${digest.slice(7)}\` |`)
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
  checkRelease(release);
  requireMatch(existing.length || release.draft, 'New CCGuard release was not created as a draft');

  const releaseEndpoint = `${endpoint}/${release.id}`;
  const listAssets = () => api(`${releaseEndpoint}/assets?per_page=100`, { pages: true }).flat();
  const expected = new Map(artifacts.map(asset => [asset.name, asset]));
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
    const previous = uploaded.find(row => row.name === asset.name);
    if (previous?.state === 'uploaded') continue;
    // GitHub can leave an empty starter asset after an interrupted upload. Only repair our draft.
    if (previous) api(`${endpoint}/assets/${previous.id}`, { method: 'DELETE' });
    const added = api(`https://uploads.github.com/${releaseEndpoint}/assets?name=${encodeURIComponent(asset.name)}`, {
      method: 'POST', file: path.join(directory, asset.name)
    });
    requireMatch(added.name === asset.name && checkAsset(added), `Upload verification failed: ${asset.name}`);
  }

  const ready = listAssets();
  requireMatch(ready.length === artifacts.length && new Set(ready.map(asset => asset.name)).size === artifacts.length
    && ready.every(checkAsset), 'Draft is missing the two verified Release assets');
  verifyTag(api, plan);
  const published = api(releaseEndpoint, { method: 'PATCH', body: { draft: false, prerelease: true, make_latest: 'false' } });
  checkRelease(published);
  requireMatch(!published.draft, 'CCGuard Release is still a draft');
  return published.html_url;
}

async function main(command, directory) {
  const plan = releasePlan(process.env, require('../package.json').version);
  const run = `repos/${REPO}/actions/runs/${plan.runId}`;
  if (command === 'select') {
    verifyTag(gh, plan);
    const jobs = gh(`${run}/jobs?filter=all&per_page=100`, { pages: true }).flatMap(page => page.jobs);
    const artifacts = gh(`${run}/artifacts?per_page=100`, { pages: true }).flatMap(page => page.artifacts);
    const selected = selectArtifacts(plan, jobs, artifacts);
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, 'selection.json'), JSON.stringify({ plan, selected }));
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `artifact_ids=${selected.map(asset => asset.id).join(',')}\n`);
  } else if (command === 'publish') {
    const selection = JSON.parse(fs.readFileSync(path.join(directory, 'selection.json'), 'utf8'));
    requireMatch(JSON.stringify(selection.plan) === JSON.stringify(plan), 'Artifact selection came from another run');
    const downloads = path.join(directory, 'zips');
    await verifyDownloads(downloads, selection.selected);
    const url = publishRelease(gh, plan, selection.selected, downloads);
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `[CCGuard ${plan.version} prerelease](${url})\n`);
    console.log(url);
  } else {
    throw new Error('Expected CCGuard release command select or publish');
  }
}

module.exports = { releasePlan, selectArtifacts, verifyDownloads, publishRelease };

if (require.main === module) {
  main(process.argv[2], process.argv[3]).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
