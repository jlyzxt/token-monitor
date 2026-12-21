'use strict';

const base = require('./electron-builder.config');

module.exports = {
  ...base,
  appId: 'com.javis.tokenmonitor.ccguard',
  productName: 'Token Monitor CCGuard',
  directories: { ...base.directories, output: 'dist/ccguard' },
  extraResources: [...(base.extraResources || []), {
    from: 'assets/ccguard-local-build.json',
    to: 'token-monitor-ccguard-local.json'
  }],
  npmRebuild: false,
  publish: null,
  mac: { ...base.mac, identity: null, forceCodeSigning: false, hardenedRuntime: false, notarize: false }
};
