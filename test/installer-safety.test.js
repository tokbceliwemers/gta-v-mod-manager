const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { hashFile, installFilesTransactional, listInstallations, validateTargetPath } = require('../lib/installer');

test('install refuses to replace an existing game file and leaves it unchanged', async t => {
  const tempRoot = await fs.realpath(os.tmpdir());
  const fixtureRoot = await fs.mkdtemp(path.join(tempRoot, 'gtav-install-conflict-'));
  t.after(async () => {
    assert.equal(path.dirname(fixtureRoot), tempRoot);
    await fs.rm(fixtureRoot, { recursive: true, force: true });
  });
  const gameRoot = path.join(fixtureRoot, 'game');
  await fs.mkdir(gameRoot);
  const existingPath = path.join(gameRoot, 'Camera.ini');
  await fs.writeFile(existingPath, 'player-owned settings');
  const stagedPath = path.join(fixtureRoot, 'verified-payload');
  await fs.writeFile(stagedPath, 'reviewed release settings');
  const manifestPath = path.join(fixtureRoot, 'manifest.json');
  const journalPath = path.join(fixtureRoot, 'journal.json');

  await assert.rejects(installFilesTransactional({
    gameDirectory: gameRoot,
    title: 'Camera 3.3',
    edition: 'enhanced',
    files: [{ targetPath: 'Camera.ini', stagedPath, sha256: await hashFile(stagedPath) }],
    manifestPath,
    journalPath,
    processPaths: []
  }), /different file already exists/);
  assert.equal(await fs.readFile(existingPath, 'utf8'), 'player-owned settings');
  assert.deepEqual(await listInstallations(manifestPath), []);
  await assert.rejects(fs.access(journalPath), { code: 'ENOENT' });
});

test('catalog destination paths cannot escape the game folder', () => {
  for (const unsafe of ['../outside.dll', 'mods/../../outside.dll', 'C:/Windows/file.dll', '/absolute/file.dll', 'mods\\escape.dll']) {
    assert.throws(() => validateTargetPath(unsafe), /Invalid catalog destination|must stay inside/);
  }
  assert.deepEqual(validateTargetPath('scripts/Camera.ini'), ['scripts', 'Camera.ini']);
});
