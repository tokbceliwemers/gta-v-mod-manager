const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const test = require('node:test');
const {
  hashFile,
  installFilesTransactional,
  listInstallations,
  recoverInterruptedInstall,
  undoLastInstallation,
  writeJsonAtomic
} = require('../lib/installer');

async function setup(t) {
  const temporaryDirectory = await fs.realpath(os.tmpdir());
  const root = await fs.mkdtemp(path.join(temporaryDirectory, 'gtav-manager-test-'));
  t.after(async () => {
    assert.equal(path.dirname(root), temporaryDirectory);
    await fs.rm(root, { recursive: true, force: true });
  });
  const enhanced = path.join(root, 'Enhanced');
  const legacy = path.join(root, 'Legacy');
  await fs.mkdir(enhanced);
  await fs.mkdir(legacy);
  const stagedPath = path.join(root, 'reviewed-file');
  await fs.writeFile(stagedPath, 'reviewed test payload');
  const sha256 = await hashFile(stagedPath);
  const manifestPath = path.join(root, 'manifest.json');
  const journalPath = path.join(root, 'journal.json');
  const files = [{ targetPath: 'scripts/Camera.ini', stagedPath, sha256 }];
  const install = (gameDirectory, extra = {}) => installFilesTransactional({
    gameDirectory, manifestPath, journalPath, files, processPaths: [], ...extra
  });
  const undo = (gameDirectory) => undoLastInstallation({ gameDirectory, manifestPath, processPaths: [] });
  return { enhanced, legacy, sha256, manifestPath, journalPath, stagedPath, install, undo };
}

test('Undo selects the latest install for the game folder and preserves existing folders', async t => {
  const fixture = await setup(t);
  const existingFolder = path.join(fixture.enhanced, 'scripts');
  await fs.mkdir(existingFolder);
  await fixture.install(fixture.enhanced, { edition: 'enhanced' });
  await fixture.install(fixture.legacy, { edition: 'legacy' });

  const enhancedUndo = await fixture.undo(fixture.enhanced);
  assert.deepEqual(enhancedUndo.removed, ['scripts/Camera.ini']);
  assert.deepEqual(await fs.readdir(existingFolder), []);
  assert.equal(await fs.readFile(path.join(fixture.legacy, 'scripts/Camera.ini'), 'utf8'), 'reviewed test payload');
  assert.equal((await listInstallations(fixture.manifestPath))[0].edition, 'legacy');
  await fixture.undo(fixture.legacy);
  assert.deepEqual(await fs.readdir(fixture.legacy), []);
});

test('Undo keeps user changes and an identical prerequisite that was already present', async t => {
  const fixture = await setup(t);
  const existingPrerequisite = path.join(fixture.enhanced, 'Loader.dll');
  await fs.copyFile(fixture.stagedPath, existingPrerequisite);
  await fixture.install(fixture.enhanced, {
    files: ['Camera.ini', 'Loader.dll'].map(targetPath => ({
      targetPath, stagedPath: fixture.stagedPath, sha256: fixture.sha256
    }))
  });
  const cameraPath = path.join(fixture.enhanced, 'Camera.ini');
  await fs.writeFile(cameraPath, 'user settings');

  const result = await fixture.undo(fixture.enhanced);
  assert.deepEqual(result.preserved, ['Camera.ini']);
  assert.equal(await fs.readFile(cameraPath, 'utf8'), 'user settings');
  assert.equal(await hashFile(existingPrerequisite), fixture.sha256);
});

test('Recovery leaves a committed install intact when the journal survives commit', async t => {
  const fixture = await setup(t);
  const record = await fixture.install(fixture.enhanced);
  await writeJsonAtomic(fixture.journalPath, {
    version: 2,
    gameDirectory: record.gameDirectory,
    installationId: record.id,
    createdFiles: record.files,
    createdDirectories: record.createdDirectories
  });

  const result = await recoverInterruptedInstall(fixture.enhanced, fixture.journalPath, fixture.manifestPath);
  assert.equal(result.recovered, false);
  assert.equal(await hashFile(path.join(fixture.enhanced, 'scripts/Camera.ini')), fixture.sha256);
  await assert.rejects(fs.access(fixture.journalPath), { code: 'ENOENT' });
});

test('Recovery removes a file published immediately before an interrupted journal update', async t => {
  const fixture = await setup(t);
  const tempPath = `.gtav-mod-${randomUUID()}.tmp`;
  const stagedInGameFolder = path.join(fixture.enhanced, tempPath);
  const target = path.join(fixture.enhanced, 'Camera.ini');
  await fs.copyFile(fixture.stagedPath, stagedInGameFolder);
  await fs.link(stagedInGameFolder, target);
  await writeJsonAtomic(fixture.journalPath, {
    version: 2,
    gameDirectory: fixture.enhanced,
    installationId: randomUUID(),
    createdFiles: [],
    createdDirectories: [],
    pending: { relativePath: 'Camera.ini', sha256: fixture.sha256, tempPath, mode: 'link' }
  });

  const result = await recoverInterruptedInstall(fixture.enhanced, fixture.journalPath, fixture.manifestPath);
  assert.equal(result.recovered, true);
  assert.deepEqual(result.preserved, []);
  assert.deepEqual(await fs.readdir(fixture.enhanced), []);
  assert.deepEqual(await listInstallations(fixture.manifestPath), []);
});

test('A failed second file publish rolls back the first and cleans staging files', async t => {
  const fixture = await setup(t);
  const originalLink = fs.link;
  t.mock.method(fs, 'link', async (source, destination) => {
    if (path.basename(destination) === 'Second.ini') {
      throw Object.assign(new Error('Forced second write failure'), { code: 'EACCES' });
    }
    return originalLink(source, destination);
  });
  const files = ['First.ini', 'Second.ini'].map(targetPath => ({
    targetPath, stagedPath: fixture.stagedPath, sha256: fixture.sha256
  }));
  await assert.rejects(fixture.install(fixture.enhanced, { files }), /Windows denied write access/);
  assert.deepEqual(await fs.readdir(fixture.enhanced), []);
  assert.deepEqual(await listInstallations(fixture.manifestPath), []);
  await assert.rejects(fs.access(fixture.journalPath), { code: 'ENOENT' });
});
