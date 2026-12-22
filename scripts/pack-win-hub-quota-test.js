'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

function main() {
  if (process.platform !== 'win32') {
    throw new Error('Build Token Monitor CCGuard on Windows x64 (requires csc.exe for the Windows Dock helper).');
  }
  const cwd = path.resolve(__dirname, '..');
  const opts = { cwd, env: { ...process.env }, stdio: 'inherit' };
  const args = [
    '--win', 'dir', '--x64', '--publish', 'never',
    '--config', 'scripts/electron-builder.win-hub-quota-test.config.js'
  ];
  execFileSync(process.execPath, ['scripts/ensure-vendored-tokscale.js', '--platform=win32-x64'], opts);
  execFileSync(process.execPath, [require.resolve('electron-builder/cli.js'), ...args], opts);
  const unpackedDir = path.join(cwd, 'dist', 'ccguard', 'win-unpacked');
  const marker = path.join(unpackedDir, 'resources', 'token-monitor-win-hub-quota-test.json');
  if (!fs.existsSync(marker)) {
    throw new Error('Windows CCGuard edition marker missing from the packaged app.');
  }
  const executable = path.join(unpackedDir, 'Token Monitor CCGuard.exe');
  if (!fs.existsSync(executable)) {
    throw new Error('Token Monitor CCGuard.exe missing from the packaged app.');
  }
  try {
    execFileSync('icacls', [unpackedDir, '/setintegritylevel', '(OI)(CI)Medium', '/T'], { cwd, env: opts.env, stdio: 'pipe' });
  } catch (error) {
    console.warn(`Warning: failed to set Medium integrity level on ${unpackedDir}: ${error.message}`);
  }
  console.log(unpackedDir);
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
