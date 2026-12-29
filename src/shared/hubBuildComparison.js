'use strict';

const registry = require('./hubBuildRegistry.json');
const { currentHubBuild, normalizeRuntime } = require('./hubBuildIdentity');

// CCGuard 0.115 shipped core revision 181 before upstream registered its own.
// Accept that exact historical build for updates while keeping the registry canonical.
const CCGUARD_0115_CORE_BUILD_ID = 'sha256:60214e2e15dfddf7f01e10ec90ae8d8be38eec7c0b3b32a1fe5cf8e6270cfb4e';

function finiteRevision(value) {
  const revision = Number(value);
  return Number.isInteger(revision) && revision > 0 ? revision : null;
}

function validBuildId(value) {
  return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
}

function entryForRevision(component, revision) {
  const entries = registry?.components?.[component];
  return Array.isArray(entries)
    ? entries.find((entry) => finiteRevision(entry?.revision) === revision) || null
    : null;
}

function knownRevisionMatches(component, revision, buildId, expectedRevision) {
  const entry = entryForRevision(component, revision);
  if (!entry) return revision > expectedRevision;
  return entry.buildId === buildId
    || (component === 'core' && revision === 181 && revision < expectedRevision && buildId === CCGUARD_0115_CORE_BUILD_ID);
}

function compareHubBuild(remoteBuild, expectedBuild = null) {
  if (remoteBuild === undefined) return { status: 'legacy', runtime: '' };
  if (!remoteBuild || typeof remoteBuild !== 'object' || Array.isArray(remoteBuild)) {
    return { status: 'unknown', runtime: '' };
  }
  const runtime = normalizeRuntime(remoteBuild.runtime);
  if (!runtime) return { status: 'unknown', runtime: '' };
  const expected = expectedBuild || currentHubBuild(runtime);
  if (!expected) return { status: 'unknown', runtime };

  const remoteSchema = finiteRevision(remoteBuild.schemaVersion);
  if (!remoteSchema) return { status: 'unknown', runtime };
  if (remoteSchema > registry.schemaVersion) return { status: 'remoteNewer', runtime };
  if (remoteSchema < registry.schemaVersion) return { status: 'updateAvailable', runtime };

  const remoteCoreRevision = finiteRevision(remoteBuild.coreRevision);
  const remoteRuntimeRevision = finiteRevision(remoteBuild.runtimeRevision);
  if (!remoteCoreRevision || !remoteRuntimeRevision
    || !validBuildId(remoteBuild.coreBuildId)
    || !validBuildId(remoteBuild.runtimeBuildId)) {
    return { status: 'unknown', runtime };
  }

  if (!knownRevisionMatches('core', remoteCoreRevision, remoteBuild.coreBuildId, expected.coreRevision)
    || !knownRevisionMatches(runtime, remoteRuntimeRevision, remoteBuild.runtimeBuildId, expected.runtimeRevision)) {
    return { status: 'unknown', runtime };
  }

  const directions = [
    Math.sign(remoteCoreRevision - expected.coreRevision),
    Math.sign(remoteRuntimeRevision - expected.runtimeRevision)
  ];
  const hasOlder = directions.includes(-1);
  const hasNewer = directions.includes(1);
  if (hasOlder && hasNewer) return { status: 'unknown', runtime };
  if (hasOlder) return { status: 'updateAvailable', runtime };
  if (hasNewer) return { status: 'remoteNewer', runtime };
  return { status: 'current', runtime };
}

module.exports = { compareHubBuild, entryForRevision, validBuildId };
