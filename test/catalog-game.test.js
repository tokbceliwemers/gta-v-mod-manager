const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { compatibleRelease, ensureOfficialSearchUrl, findModByDownload, findModByPage, loadCatalog } = require('../lib/catalog');
const { assertGameStopped, compareVersions, detectGameFolder, isGameFolderRunning } = require('../lib/game');

test('catalog accepts exact starter releases and builds the official search route', async () => {
  const catalog = await loadCatalog(path.join(__dirname, '..', 'data', 'catalog.json'));
  const firstPerson = catalog.mods.find(mod => mod.id === 'first-person-extended');
  const camera = catalog.mods.find(mod => mod.id === 'simple-camera');
  assert.ok(firstPerson);
  assert.ok(camera);
  assert.equal(findModByPage(catalog, `${firstPerson.pageUrl}/`), firstPerson);
  assert.equal(findModByDownload(catalog, `${camera.downloadUrl}?source=official`), camera);
  assert.equal(compatibleRelease(firstPerson, 'enhanced', '1.0.1158.16'), true);
  assert.equal(compatibleRelease(firstPerson, 'legacy', '1.0.3889.0'), true);
  assert.equal(compatibleRelease(firstPerson, 'enhanced', '1.0.1158.13'), false);
  assert.equal(ensureOfficialSearchUrl('first person extended'), 'https://www.gta5-mods.com/search/first%20person%20extended');
});

test('game detection reads both editions and only reports the supplied folder build', async t => {
  const temp = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'gtav-game-test-'));
  t.after(async () => {
    const tempRoot = await fs.realpath(os.tmpdir());
    assert.equal(path.dirname(temp), tempRoot);
    await fs.rm(temp, { recursive: true, force: true });
  });
  await fs.writeFile(path.join(temp, 'GTA5_Enhanced.exe'), 'fixture executable');
  await fs.writeFile(path.join(temp, 'GTA5.exe'), 'fixture executable');
  await fs.writeFile(path.join(temp, 'PlayGTAV.exe'), 'fixture launcher');
  const detected = await detectGameFolder(temp, {
    versionReader: async executable => executable.endsWith('GTA5_Enhanced.exe') ? '1.0.1158.16' : '1.0.3889.0'
  });
  assert.equal(detected.candidates.length, 2);
  assert.equal(detected.candidates.find(item => item.edition === 'enhanced').version, '1.0.1158.16');
  assert.equal(detected.candidates.find(item => item.edition === 'legacy').version, '1.0.3889.0');
  assert.equal(detected.launcher, path.join(temp, 'PlayGTAV.exe'));
  assert.equal(compareVersions('1.0.1158.16', '1.0.1158.13'), 1);
  assert.equal(isGameFolderRunning(temp, [path.join(temp, 'GTA5_Enhanced.exe')]), true);
  await assert.rejects(assertGameStopped(temp, [path.join(temp, 'GTA5_Enhanced.exe')]), /Close GTA V/);
  await assert.doesNotReject(assertGameStopped(temp, [path.join(temp, 'other', 'GTA5.exe')]));
});
