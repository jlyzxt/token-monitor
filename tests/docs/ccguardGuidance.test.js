'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

test('CCGuard maintenance guidance links to the documented project files', () => {
  const root = path.join(__dirname, '..', '..');
  const guidance = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8')
    .split('## Token Monitor 本地维护版\n')[1];
  assert.ok(guidance);
  assert.match(guidance, /dev-local/);
  assert.match(guidance, /npm run verify/);
  const references = [...guidance.matchAll(/\]\(((?:src|docs|tests|\.github)\/[^)#]+|LICENSE)\)/g)];
  assert.ok(references.length > 0);
  for (const [, file] of references) assert.ok(fs.existsSync(path.join(root, file)), file);
});
