'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const rootDir = path.join(__dirname, '..', '..');
const read = (file) => fs.readFileSync(path.join(rootDir, file), 'utf8');

test('configuration reference env keys all exist in .env.example', () => {
  const envKeys = (text) => {
    const block = text.match(/```env\n([\s\S]*?)```/)?.[1] || '';
    return [...block.matchAll(/^(TOKEN_MONITOR_[A-Z0-9_]+)=/gm)].map((match) => match[1]);
  };
  const docKeys = envKeys(read('docs/configuration.md'));
  assert.ok(docKeys.length > 0, 'docs/configuration.md should list env keys');

  const exampleKeys = new Set(
    [...read('.env.example').matchAll(/^(TOKEN_MONITOR_[A-Z0-9_]+)=/gm)].map((match) => match[1])
  );
  for (const key of docKeys) assert.ok(exampleKeys.has(key), `${key} missing from .env.example`);
});

test('configuration reference keeps provider accounts inside AI Tool Limits', () => {
  const configuration = read('docs/configuration.md');
  assert.match(
    configuration,
    /\| \*\*AI Tool Limits\*\* \|[^|]*(?:credentials|sign-in options|multiple accounts)[^|]*\|/
  );
  assert.doesNotMatch(configuration, /\| \*\*Accounts\*\* \|/);
});

test('translated guides link every locale from their language switcher', () => {
  const locales = ['', '.zh-CN', '.zh-TW'];
  for (const guide of ['headless-agent', 'wsl-sqlite-setup']) {
    for (const current of locales) {
      const file = `docs/${guide}${current}.md`;
      const switcher = read(file).split('\n').slice(0, 3).join('\n');
      for (const other of locales) {
        if (other === current) continue;
        assert.ok(switcher.includes(`href="./${guide}${other}.md"`), `${file} → ${guide}${other}.md`);
      }
    }
  }
});

test('WSL SQLite guides state and verify the Node.js prerequisite', () => {
  for (const file of ['docs/wsl-sqlite-setup.md', 'docs/wsl-sqlite-setup.zh-CN.md', 'docs/wsl-sqlite-setup.zh-TW.md']) {
    const guide = read(file);
    assert.match(guide, /Node\.js 22\.22\.0/, file);
    assert.match(guide, /node --version\nnpm --version\n/, file);
  }
});

test('dev-local README links point to existing project files', () => {
  const text = read('README.md');
  assert.match(text, /dev-local/);
  assert.match(text, /npm run verify/);
  const references = [...text.matchAll(/\]\(((?:src|docs|tests)\/[^)#]+|LICENSE)\)/g)];
  assert.ok(references.length > 0);
  for (const [, file] of references) assert.ok(fs.existsSync(path.join(rootDir, file)), file);
});
