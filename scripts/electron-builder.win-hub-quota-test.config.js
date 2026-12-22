'use strict';

const base = require('./electron-builder.windows.config');

module.exports = {
  ...base,
  appId: 'com.javis.tokenmonitor.ccguard',
  productName: 'Token Monitor CCGuard',
  directories: { ...base.directories, output: 'dist/ccguard' },
  extraResources: [
    ...(base.win?.extraResources || []),
    {
      from: 'assets/win-hub-quota-test-build.json',
      to: 'token-monitor-win-hub-quota-test.json'
    }
  ],
  publish: null,
  win: {
    ...base.win,
    extraResources: [],
    target: [
      { target: 'dir', arch: ['x64'] }
    ],
    verifyUpdateCodeSignature: false,
    signtoolOptions: undefined
  },
  portable: {
    artifactName: 'Token-Monitor-CCGuard-${version}.${ext}'
  }
};
