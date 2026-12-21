'use strict';

const base = require('./electron-builder.windows.config');

module.exports = {
  ...base,
  appId: 'com.javis.tokenmonitor.winhubquotatest',
  productName: 'Token Monitor Hub Quota Test',
  directories: { ...base.directories, output: 'dist/win-hub-quota-test' },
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
      { target: 'portable', arch: ['x64'] },
      { target: 'dir', arch: ['x64'] }
    ],
    verifyUpdateCodeSignature: false,
    signtoolOptions: undefined
  },
  portable: {
    artifactName: 'Token-Monitor-Hub-Quota-Test-${version}.${ext}'
  }
};
