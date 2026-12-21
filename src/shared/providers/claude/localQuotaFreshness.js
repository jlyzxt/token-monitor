'use strict';

// Collection and presentation share the expiry of the producer's observation.
const MAX_AGE_MS = 15 * 60_000;

/** @param {number} observedAt @param {number} now */
function isFreshClaudeLocalQuota(observedAt, now) {
  const age = now - observedAt;
  return age >= 0 && age < MAX_AGE_MS;
}

module.exports = { isFreshClaudeLocalQuota };
