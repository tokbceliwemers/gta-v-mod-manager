const fs = require('node:fs/promises');
const { constants, createReadStream } = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { assertGameStopped } = require('./game');

async function hashFile(filePath) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

async function readJson(filePath, fallback) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

async function writeJsonAtomic(filePath, value) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', flush: true });
    await fs.rename(tempPath, filePath);
  } finally {
    await fs.rm(tempPath, { force: true }).catch(() => {});
  }
}

function validateTargetPath(relativePath) {
  if (typeof relativePath !== 'string' || !relativePath || relativePath.includes('\0') || relativePath.includes('\\')) {
    throw new Error(`Invalid catalog destination: ${relativePath}`);
  }
  if (relativePath.startsWith('/') || /^[a-z]:/i.test(relativePath)) {
    throw new Error(`Catalog destination must stay inside the game folder: ${relativePath}`);
  }
  const parts = relativePath.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || /[<>:"|?*\x00-\x1f]/.test(part) || /[. ]$/.test(part))) {
    throw new Error(`Invalid catalog destination: ${relativePath}`);
  }
  return parts;
}

function resolveTarget(gameDirectory, relativePath) {
  const parts = validateTargetPath(relativePath);
  const root = path.resolve(gameDirectory);
  const target = path.resolve(root, ...parts);
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) {
    throw new Error(`Catalog destination escaped the game folder: ${relativePath}`);
  }
  return { root, target, parts };
}

async function assertSafeParent(gameDirectory, parts, create = false, createdDirectories = []) {
  let current = path.resolve(gameDirectory);
  for (const component of parts.slice(0, -1)) {
    current = path.join(current, component);
    try {
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`A game folder destination is redirected or not a directory: ${current}`);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (!create) continue;
      await fs.mkdir(current);
      createdDirectories.push(path.relative(gameDirectory, current).split(path.sep).join('/'));
    }
  }
}

async function removeEmptyDirectories(root, directories) {
  for (const directory of [...directories].reverse()) {
    try {
      const { target, parts } = resolveTarget(root, directory);
      await assertSafeParent(root, parts);
      if ((await fs.lstat(target)).isDirectory()) await fs.rmdir(target);
    } catch { /* preserve non-empty or inaccessible directories */ }
  }
}

function sameFolder(left, right) {
  return typeof left === 'string' && path.resolve(left).toLowerCase() === right.toLowerCase();
}

async function removeOwnedFile(root, file) {
  const { target, parts } = resolveTarget(root, file.relativePath);
  try {
    await assertSafeParent(root, parts);
    const stat = await fs.lstat(target);
    if (!stat.isFile() || await hashFile(target) !== file.sha256.toLowerCase()) return 'preserved';
    await fs.unlink(target);
    return 'removed';
  } catch (error) {
    if (error.code === 'ENOENT') return 'missing';
    throw error;
  }
}

async function rollbackCreated(gameDirectory, createdFiles, createdDirectories) {
  const preserved = [];
  for (const file of [...createdFiles].reverse()) {
    try {
      if (await removeOwnedFile(gameDirectory, file) === 'preserved') preserved.push(file.relativePath);
    } catch (error) {
      preserved.push(`${file.relativePath}: ${error.message}`);
    }
  }
  await removeEmptyDirectories(gameDirectory, createdDirectories);
  return preserved;
}

async function cleanStagingFile(root, pending) {
  if (!pending) return;
  const { target, parts } = resolveTarget(root, pending.tempPath);
  if (!/^\.gtav-mod-[a-f0-9-]{36}\.tmp$/i.test(parts.at(-1))) throw new Error('Invalid install staging path.');
  await assertSafeParent(root, parts);
  await fs.rm(target, { force: true });
}

async function pendingFileWasPublished(root, pending) {
  if (!pending) return false;
  const { target, parts } = resolveTarget(root, pending.relativePath);
  await assertSafeParent(root, parts);
  try {
    const destination = await fs.lstat(target, { bigint: true });
    if (!destination.isFile()) return false;
    if (pending.mode === 'copy') return await hashFile(target) === pending.sha256;
    const stagingFile = await fs.lstat(resolveTarget(root, pending.tempPath).target, { bigint: true });
    return stagingFile.isFile() && stagingFile.ino !== 0n && destination.ino === stagingFile.ino && destination.dev === stagingFile.dev;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function installFilesTransactional(options) {
  const {
    gameDirectory,
    installId = randomUUID(),
    title,
    modId,
    edition,
    version,
    files,
    manifestPath,
    journalPath,
    processPaths
  } = options;
  if (!Array.isArray(files) || files.length === 0) throw new Error('There are no verified files to install.');
  const root = await fs.realpath(gameDirectory);
  const rootStat = await fs.stat(root);
  if (!rootStat.isDirectory()) throw new Error('Choose the folder that contains GTA5.exe or GTA5_Enhanced.exe.');
  await assertGameStopped(root, processPaths);

  const planned = [];
  const targetKeys = new Set();
  for (const file of files) {
    if (!/^[a-f0-9]{64}$/i.test(file.sha256 || '')) throw new Error(`Missing payload hash for ${file.targetPath}.`);
    const { target, parts } = resolveTarget(root, file.targetPath);
    const key = file.targetPath.toLowerCase();
    if (targetKeys.has(key)) throw new Error(`Two verified files target the same path: ${file.targetPath}`);
    targetKeys.add(key);
    const stagedHash = await hashFile(file.stagedPath);
    if (stagedHash.toLowerCase() !== file.sha256.toLowerCase()) {
      throw new Error(`Staged file hash changed before install: ${file.targetPath}`);
    }
    await assertSafeParent(root, parts, false);
    let existingHash = null;
    try {
      const stat = await fs.lstat(target);
      if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`The destination is not a regular file: ${file.targetPath}`);
      existingHash = await hashFile(target);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (existingHash && existingHash.toLowerCase() !== file.sha256.toLowerCase()) {
      throw new Error(`A different file already exists at ${file.targetPath}. It was left untouched.`);
    }
    planned.push({ ...file, parts, target, owned: !existingHash });
  }

  const manifest = await readJson(manifestPath, { version: 1, installations: [] });
  if (!Array.isArray(manifest.installations)) throw new Error('The local install manifest is invalid.');
  if (await readJson(journalPath, null)) throw new Error('Recover the previous installation before starting another.');
  const createdFiles = [];
  const createdDirectories = [];
  const journal = {
    version: 2,
    gameDirectory: root,
    installationId: installId,
    createdFiles,
    createdDirectories,
    pending: null
  };
  await writeJsonAtomic(journalPath, journal);
  let record;
  try {
    for (const file of planned) {
      if (!file.owned) continue;
      await assertSafeParent(root, file.parts, true, createdDirectories);
      const tempPath = [...file.parts.slice(0, -1), `.gtav-mod-${randomUUID()}.tmp`].join('/');
      const stagedInGameFolder = resolveTarget(root, tempPath).target;
      const ownedFile = { relativePath: file.targetPath, sha256: file.sha256.toLowerCase() };
      journal.pending = { ...ownedFile, tempPath, mode: 'link' };
      await writeJsonAtomic(journalPath, journal);
      try {
        await fs.copyFile(file.stagedPath, stagedInGameFolder, constants.COPYFILE_EXCL);
        if (await hashFile(stagedInGameFolder) !== ownedFile.sha256) {
          throw new Error(`Payload changed while staging ${file.targetPath}.`);
        }
        try {
          // Publishing a same-directory hard link gives Windows an atomic, exclusive destination.
          await fs.link(stagedInGameFolder, file.target);
        } catch (error) {
          if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS'].includes(error.code)) throw error;
          journal.pending.mode = 'copy';
          await writeJsonAtomic(journalPath, journal);
          await fs.copyFile(stagedInGameFolder, file.target, constants.COPYFILE_EXCL);
        }
      } catch (error) {
        if (error.code === 'EACCES' || error.code === 'EPERM') {
          throw new Error(`Windows denied write access to ${file.targetPath}. For a protected game folder, reopen the manager with Run as administrator and retry.`);
        }
        throw error;
      }
      createdFiles.push(ownedFile);
      await writeJsonAtomic(journalPath, journal);
      await cleanStagingFile(root, journal.pending);
      journal.pending = null;
    }

    record = {
      id: installId,
      title: title || installId,
      ...(modId ? { modId } : {}),
      edition,
      gameDirectory: root,
      version: version || null,
      installedAt: new Date().toISOString(),
      createdDirectories,
      files: planned.map(file => ({
        relativePath: file.targetPath,
        sha256: file.sha256.toLowerCase(),
        owned: file.owned
      }))
    };
    manifest.installations.push(record);
    await writeJsonAtomic(manifestPath, manifest);
  } catch (error) {
    await cleanStagingFile(root, journal.pending).catch(() => {});
    const rollbackErrors = await rollbackCreated(root, createdFiles, createdDirectories);
    await fs.rm(journalPath, { force: true }).catch(() => {});
    if (rollbackErrors.length) {
      error.message += ` Rollback left modified files in place for safety: ${rollbackErrors.join('; ')}`;
    }
    throw error;
  }
  // The manifest is the commit marker. Recovery will leave a committed install intact.
  await fs.rm(journalPath, { force: true }).catch(() => {});
  return record;
}

async function recoverInterruptedInstall(gameDirectory, journalPath, manifestPath) {
  const journal = await readJson(journalPath, null);
  if (!journal) return { recovered: false, preserved: [] };
  const root = await fs.realpath(gameDirectory);
  if (!sameFolder(journal.gameDirectory, root)) {
    return { recovered: false, preserved: ['A previous install journal belongs to a different game folder.'] };
  }
  const committed = manifestPath && (await listInstallations(manifestPath)).some(record =>
    record.id === journal.installationId && sameFolder(record.gameDirectory, root));
  if (committed) {
    await cleanStagingFile(root, journal.pending);
    await fs.rm(journalPath, { force: true });
    return { recovered: false, preserved: [] };
  }
  try {
    await assertGameStopped(root);
  } catch (error) {
    return { recovered: false, preserved: [error.message] };
  }
  const createdFiles = Array.isArray(journal.createdFiles) ? [...journal.createdFiles] : [];
  if (journal.pending && !createdFiles.some(file => file.relativePath === journal.pending.relativePath) &&
      await pendingFileWasPublished(root, journal.pending)) {
    createdFiles.push(journal.pending);
  }
  await cleanStagingFile(root, journal.pending);
  const directories = Array.isArray(journal.createdDirectories) ? journal.createdDirectories : [];
  const preserved = await rollbackCreated(root, createdFiles, directories);
  await fs.rm(journalPath, { force: true });
  return { recovered: true, preserved };
}

async function undoLastInstallation(options) {
  const { gameDirectory, manifestPath, processPaths } = options;
  const root = await fs.realpath(gameDirectory);
  await assertGameStopped(root, processPaths);
  const manifest = await readJson(manifestPath, { version: 1, installations: [] });
  const index = Array.isArray(manifest.installations)
    ? manifest.installations.findLastIndex(record => sameFolder(record.gameDirectory, root))
    : -1;
  if (index === -1) {
    throw new Error('There is no managed installation to undo.');
  }
  const record = manifest.installations[index];
  const sharedPaths = new Set(manifest.installations.filter(item => item !== record && !item.disabled && sameFolder(item.gameDirectory, root))
    .flatMap(item => item.files.map(file => file.relativePath.toLowerCase())));

  const removed = [];
  const preserved = [];
  const missing = [];
  for (const file of [...record.files].reverse()) {
    if (record.disabled || !file.owned || sharedPaths.has(file.relativePath.toLowerCase())) continue;
    const result = await removeOwnedFile(root, file);
    if (result === 'removed') removed.push(file.relativePath);
    if (result === 'preserved') preserved.push(file.relativePath);
    if (result === 'missing') missing.push(file.relativePath);
  }
  manifest.installations.splice(index, 1);
  await writeJsonAtomic(manifestPath, manifest);
  await removeEmptyDirectories(root, record.createdDirectories || []);
  return { record, removed, preserved, missing };
}

async function listInstallations(manifestPath) {
  const manifest = await readJson(manifestPath, { version: 1, installations: [] });
  return Array.isArray(manifest.installations) ? manifest.installations : [];
}

module.exports = {
  hashFile,
  installFilesTransactional,
  listInstallations,
  recoverInterruptedInstall,
  undoLastInstallation,
  validateTargetPath,
  readJson,
  writeJsonAtomic
};
