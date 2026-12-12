const assert = require('node:assert/strict');
const test = require('node:test');
const { checkAppUpdate, updateFromRelease } = require('../lib/app-updates');

const repository = 'tokbceliwemers/gta-v-mod-manager';
const asset = {
  name: 'GTA-V-Mod-Manager-Setup-1.10.0-win-x64.exe',
  state: 'uploaded',
  size: 1234,
  digest: 'sha256:' + 'a'.repeat(64),
  browser_download_url: 'https://github.com/' + repository +
    '/releases/download/v1.10.0/GTA-V-Mod-Manager-Setup-1.10.0-win-x64.exe'
};
const release = { tag_name: 'v1.10.0', draft: false, prerelease: false, assets: [asset] };

test('checks the project release feed and accepts a newer verified installer', async () => {
  const update = await checkAppUpdate('1.9.9', async (url, options) => {
    assert.equal(url, 'https://api.github.com/repos/' + repository + '/releases/latest');
    assert.equal(options.redirect, 'error');
    return Response.json(release);
  });
  assert.deepEqual(update, {
    version: '1.10.0', filename: asset.name, sourceUrl: asset.browser_download_url,
    expectedBytes: asset.size, archiveSha256: 'a'.repeat(64)
  });
});

test('ignores drafts, pre-releases, downgrades, and assets without trusted metadata', () => {
  assert.equal(updateFromRelease(release, '1.10.0'), null);
  assert.equal(updateFromRelease(release, '2.0.0'), null);
  assert.equal(updateFromRelease({ ...release, draft: true }, '1.9.9'), null);
  assert.equal(updateFromRelease({ ...release, prerelease: true }, '1.9.9'), null);
  for (const change of [{ digest: null }, { browser_download_url: 'https://example.com/update.exe' }, { state: 'new' }]) {
    assert.equal(updateFromRelease({ ...release, assets: [{ ...asset, ...change }] }, '1.9.9'), null);
  }
});
