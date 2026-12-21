'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { signAsync } = require('@electron/osx-sign');

async function main() {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    throw new Error('Build Token Monitor CCGuard with an arm64 Node.js on Apple Silicon macOS.');
  }
  const cwd = path.resolve(__dirname, '..');
  const env = { ...process.env, TOKEN_MONITOR_WIDGET_ENABLED: '0', CSC_IDENTITY_AUTO_DISCOVERY: 'false' };
  const opts = { cwd, env, stdio: 'inherit' };
  const args = ['--mac', '--arm64', '--dir', '--publish', 'never', '--config', 'scripts/electron-builder.ccguard.config.js'];
  if (env.TOKEN_MONITOR_CCGUARD_ELECTRON_DIST) {
    args.push('--config.electronDist=' + path.resolve(env.TOKEN_MONITOR_CCGUARD_ELECTRON_DIST));
  }
  execFileSync(process.execPath, ['scripts/ensure-vendored-tokscale.js', '--platform=darwin-arm64'], opts);
  execFileSync(process.execPath, [require.resolve('electron-builder/cli.js'), ...args], opts);
  const app = path.join(cwd, 'dist', 'ccguard', 'mac-arm64', 'Token Monitor CCGuard.app');
  if (!fs.existsSync(path.join(app, 'Contents', 'Resources', 'token-monitor-ccguard-local.json'))) {
    throw new Error('CCGuard edition marker missing from the packaged app.');
  }
  await signAsync({
    app, identity: '-', identityValidation: false, preAutoEntitlements: false, preEmbedProvisioningProfile: false,
    optionsForFile: () => ({ hardenedRuntime: false, timestamp: false })
  });
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], opts);
  console.log(app);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
