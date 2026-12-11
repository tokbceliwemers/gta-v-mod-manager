const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const test = require('node:test');
const { catalogFilePlan, releaseFit, summarizeModDropPlan } = require('../lib/install-guide');
const { applyManagedChange, planManagedChange } = require('../lib/managed-mods');
const { backUpGameMods, planCleanupRestore, restoreCleanup, scanGameMods } = require('../lib/library');
const { parseInstalledMods, parseProfiles } = require('../lib/moddrop');
const sha = value => createHash('sha256').update(value).digest('hex');

async function fixture(t) {
  const temp = await fs.realpath(os.tmpdir());
  const root = await fs.mkdtemp(path.join(temp, 'gtav-upgrades-'));
  t.after(async () => {
    if (path.dirname(await fs.realpath(root)) === temp) await fs.rm(root, { recursive: true, force: true });
  });
  const folder = path.join(root, 'Game folder');
  await fs.mkdir(folder);
  await fs.writeFile(path.join(folder, 'GTA5_Enhanced.exe'), 'base game');
  return { folder, root };
}

const mod = { id: 'camera', supportedBuilds: { enhanced: ['1.0.1158.16'] }, payload: [{ targetPath: 'Camera.asi', sha256: sha('camera') }], dependencies: ['loader'] };
const catalog = { mods: [mod], dependencies: [{ id: 'loader', title: 'ASI loader',
  editionTargets: { enhanced: { targetPath: 'xinput1_4.dll', acceptedHashes: [sha('loader')] } } }] };
const game = { edition: 'enhanced', version: '1.0.1158.16' };

test('guidance separates an exact build check from an unreviewed older release and detects file conflicts', async t => {
  const { folder } = await fixture(t);
  const info = { compatibility: { editions: ['enhanced'], builds: { enhanced: [game.version] } } };
  assert.equal(releaseFit(info, { current: false }, game, null).state, 'unknown');
  assert.equal(releaseFit(info, { current: true }, game, null).state, 'match');
  assert.equal(releaseFit(info, {}, { ...game, version: '1.0.1200.0' }, mod).state, 'warning');
  await fs.writeFile(path.join(folder, 'Camera.asi'), 'different');
  const plan = await catalogFilePlan(catalog, mod, game, folder);
  assert.deepEqual(plan.map(item => [item.relativePath, item.label]), [
    ['Camera.asi', 'Existing file conflicts'], ['xinput1_4.dll', 'Download dependency']
  ]);
});

test('restore moves available cleanup files back and preserves newer files', async t => {
  const { folder } = await fixture(t);
  await fs.mkdir(path.join(folder, 'mods'));
  await fs.writeFile(path.join(folder, 'mods', 'mod-file'), 'mesh');
  await fs.writeFile(path.join(folder, 'Camera.asi'), 'camera');
  const { backup } = await backUpGameMods(await scanGameMods(folder));
  await fs.writeFile(path.join(folder, 'Camera.asi'), 'new copy');
  const plan = await planCleanupRestore(folder, backup);
  assert.deepEqual(plan.conflicts, ['Camera.asi']);
  assert.equal(await restoreCleanup(plan), 1);
  assert.equal(await fs.readFile(path.join(folder, 'Camera.asi'), 'utf8'), 'new copy');
  assert.equal(await fs.readFile(path.join(backup, 'files', 'Camera.asi'), 'utf8'), 'camera');
  assert.equal(await fs.readFile(path.join(folder, 'mods', 'mod-file'), 'utf8'), 'mesh');
  await assert.rejects(restoreCleanup(plan), /backup or game folder changed/);
});

test('managed mod enable, disable and removal keep a shared loader available', async t => {
  const { folder, root } = await fixture(t);
  const manifestPath = path.join(root, 'installations.json');
  const id = 'camera-one';
  await fs.writeFile(path.join(folder, 'Camera.asi'), 'camera');
  await fs.writeFile(path.join(folder, 'xinput1_4.dll'), 'loader');
  const files = [{ relativePath: 'Camera.asi', sha256: sha('camera'), owned: true },
    { relativePath: 'xinput1_4.dll', sha256: sha('loader'), owned: true }];
  await fs.writeFile(manifestPath, JSON.stringify({ version: 1, installations: [{ id, gameDirectory: folder, files }] }));
  const options = { folder, manifestPath, catalog, id };
  for (const action of ['disable', 'enable', 'remove']) {
    const request = { ...options, action };
    const plan = await planManagedChange(request);
    const backup = await applyManagedChange(request, plan);
    assert.equal(await fs.readFile(path.join(folder, 'xinput1_4.dll'), 'utf8'), 'loader');
    if (action === 'enable') assert.equal(await fs.readFile(path.join(folder, 'Camera.asi'), 'utf8'), 'camera');
    else {
      await assert.rejects(fs.access(path.join(folder, 'Camera.asi')), { code: 'ENOENT' });
      assert.equal(await fs.readFile(path.join(backup, 'Camera.asi'), 'utf8'), 'camera');
    }
  }
  assert.equal(JSON.parse(await fs.readFile(manifestPath, 'utf8')).installations.length, 0);
});

test('ModDrop lists identify enabled mods and profiles without treating status lines as entries', () => {
  assert.deepEqual(parseInstalledMods('Game: 2 installed mod(s)\n  [on ] Camera script   2 file(s) in the game folder id=script:camera\n  [off] Custom vehicle vehicle    1 pack id=vehicle:custom'), [
    { id: 'script:camera', title: 'Camera', enabled: true },
    { id: 'vehicle:custom', title: 'Custom vehicle', enabled: false }
  ]);
  assert.deepEqual(parseProfiles('Game: 2 profile(s); now 1 of 2 mod(s) on\n  * Cars: 1 of 2 mod(s) on — saved today\n  ~ Graphics: 2 of 2 mod(s) on — saved yesterday'), [
    { name: 'Cars', active: true, enabled: 1, total: 2 }, { name: 'Graphics', active: false, enabled: 2, total: 2 }
  ]);
});

test('guided ModDrop summary shows dependency status, file changes, and conflict warnings', () => {
  assert.deepEqual(summarizeModDropPlan('Found: plugin\n  needs:\n    ok  ASI loader  installed  already present\n' +
    'Installing mod:\n  1. Copy Camera.asi into the game folder.\n[!] Camera.asi is already in the game.'), [
    { text: 'ASI loader · installed', warning: false },
    { text: 'Copy Camera.asi into the game folder.' },
    { text: 'Camera.asi is already in the game.', warning: true }
  ]);
});
