'use strict';

// Collection and presentation treat local observations as valid until their
// window resets, rejecting only implausibly future timestamps.
const MAX_FUTURE_SKEW_MS = 60_000;

/** @param {number} observedAt @param {number} now */
function isFreshClaudeLocalQuota(observedAt, now) {
  return Number.isFinite(observedAt) && observedAt > 0 && observedAt <= now + MAX_FUTURE_SKEW_MS;
}

/** @param {string | number | null | undefined} resetsAt @param {number} now */
function isClaudeLocalWindowReset(resetsAt, now) {
  if (resetsAt === null || resetsAt === undefined || resetsAt === '') return false;
  const resetMs = typeof resetsAt === 'number' ? resetsAt : Date.parse(String(resetsAt));
  return Number.isFinite(resetMs) && resetMs <= now;
}

module.exports = { isClaudeLocalWindowReset, isFreshClaudeLocalQuota };
