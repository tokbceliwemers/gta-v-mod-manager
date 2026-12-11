const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { findGameFolders, scanGameMods, backUpGameMods } = require('../lib/library');

async function fixture(t) {
  const temp = await fs.realpath(os.tmpdir());
  const root = await fs.mkdtemp(path.join(temp, 'gtav-library-'));
  t.after(async () => {
    if (path.dirname(await fs.realpath(root)) === temp) await fs.rm(root, { recursive: true, force: true });
  });
  const enhanced = path.join(root, 'Grand Theft Auto V Enhanced');
  const legacy = path.join(root, 'Grand Theft Auto V Legacy');
  const external = path.join(root, 'outside-game');
  for (const [folder, exe] of [[enhanced, 'GTA5_Enhanced.exe'], [legacy, 'GTA5.exe'], [external, 'keep.txt']]) {
    await fs.mkdir(folder);
    await fs.writeFile(path.join(folder, exe), 'fixture');
  }
  return { root, enhanced, legacy, external };
}

test('finds both game folders and scans manual ASIs, scripts, and mod packs', async t => {
  const { root, enhanced, legacy } = await fixture(t);
  const env = { ProgramFiles: root, 'ProgramFiles(x86)': root };
  const folders = await findGameFolders(enhanced, [legacy, enhanced], env);
  assert.deepEqual(folders, [{ folder: enhanced, editions: ['enhanced'] }, { folder: legacy, editions: ['legacy'] }]);
  const pack = path.join(enhanced, 'mods', 'update', 'x64', 'dlcpacks', 'custom-vehicle');
  await fs.mkdir(pack, { recursive: true });
  await fs.mkdir(path.join(enhanced, 'scripts'));
  await fs.writeFile(path.join(enhanced, 'scripts', 'CustomScript.dll'), 'script');
  await fs.writeFile(path.join(enhanced, 'Camera.asi'), 'plugin');
  await fs.writeFile(path.join(enhanced, 'Camera.ini'), 'settings');
  await fs.writeFile(path.join(legacy, 'LegacyTrainer.asi'), 'legacy plugin');
  const enhancedScan = await scanGameMods(enhanced);
  assert.deepEqual(enhancedScan.mods.map(mod => mod.relativePath), [
    'Camera.asi', 'mods/update/x64/dlcpacks/custom-vehicle', 'scripts/CustomScript.dll'
  ]);
  assert.deepEqual(enhancedScan.items.map(item => item.name), ['Camera.asi', 'Camera.ini', 'mods', 'scripts']);
  assert.deepEqual((await scanGameMods(legacy)).mods.map(mod => mod.relativePath), ['LegacyTrainer.asi']);
});

test('cleanup backs up only detected mods and skips links to another folder', async t => {
  const { root, enhanced, legacy, external } = await fixture(t);
  await fs.writeFile(path.join(enhanced, 'dinput8.dll'), 'loader');
  await fs.writeFile(path.join(enhanced, 'Camera.asi'), 'plugin');
  await fs.writeFile(path.join(enhanced, 'Camera.ini'), 'settings');
  await fs.writeFile(path.join(enhanced, 'update.rpf'), 'base data');
  await fs.writeFile(path.join(enhanced, 'unrecognized.dll'), 'other data');
  await fs.writeFile(path.join(legacy, 'LegacyTrainer.asi'), 'other game');
  await fs.symlink(external, path.join(enhanced, 'plugins'), process.platform === 'win32' ? 'junction' : 'dir');
  const plan = await scanGameMods(enhanced);
  assert.deepEqual(plan.skipped, ['plugins']);
  const outcome = await backUpGameMods(plan);
  assert.equal(outcome.moved, 3);
  assert.equal(path.dirname(outcome.backup), root);
  assert.equal(await fs.readFile(path.join(outcome.backup, 'files', 'Camera.ini'), 'utf8'), 'settings');
  assert.deepEqual((await scanGameMods(enhanced)).items, []);
  assert.equal(await fs.readFile(path.join(enhanced, 'update.rpf'), 'utf8'), 'base data');
  assert.equal(await fs.readFile(path.join(enhanced, 'unrecognized.dll'), 'utf8'), 'other data');
  assert.equal(await fs.readFile(path.join(external, 'keep.txt'), 'utf8'), 'fixture');
  assert.equal(await fs.readFile(path.join(legacy, 'LegacyTrainer.asi'), 'utf8'), 'other game');
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(outcome.backup, 'cleanup.json'), 'utf8')).paths,
    ['Camera.asi', 'Camera.ini', 'dinput8.dll']);
});

test('cleanup checks that the reviewed plan is current and rolls back when its commit fails', async t => {
  const { enhanced } = await fixture(t);
  const camera = path.join(enhanced, 'Camera.asi');
  const trainer = path.join(enhanced, 'Trainer.asi');
  await fs.writeFile(camera, 'one');
  const outdated = await scanGameMods(enhanced);
  await fs.writeFile(trainer, 'two');
  await assert.rejects(backUpGameMods(outdated), /game folder changed/);
  await assert.rejects(backUpGameMods(await scanGameMods(enhanced), async () => {
    await assert.rejects(fs.access(camera), { code: 'ENOENT' });
    throw new Error('commit failed');
  }), /commit failed/);
  assert.equal(await fs.readFile(camera, 'utf8'), 'one');
  assert.equal(await fs.readFile(trainer, 'utf8'), 'two');
});
