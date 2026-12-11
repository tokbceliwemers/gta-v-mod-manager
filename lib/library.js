const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { EXECUTABLES } = require('./game');

const MOD_FOLDERS = new Map(Object.entries({
  mods: 'Mod archives',
  scripts: 'Scripts',
  plugins: 'Plugins',
  lspdfr: 'LSPDFR',
  menyooStuff: 'Menyoo files',
  RampageFiles: 'Rampage Trainer files',
  'reshade-shaders': 'ReShade shaders',
  enbseries: 'ENB files',
  'ModDropV-Stash': 'Stashed mods'
}).map(([name, label]) => [name.toLowerCase(), label]));
const LOADER_FILES = new Set([
  'dinput8.dll', 'xinput1_4.dll', 'dsound.dll', 'scripthookv.dll',
  'scripthookvdotnet.dll', 'scripthookvdotnet2.dll', 'scripthookvdotnet3.dll',
  'scripthookvdotnet.ini', 'scripthookvdotnet.log', 'scripthookv.log', 'asiloader.log',
  'reshade.ini', 'reshade.log', 'reshadepreset.ini', 'enbseries.ini', 'enblocal.ini'
]);
const CONFIG_EXTENSIONS = new Set(['.ini', '.cfg', '.json', '.xml', '.toml', '.log']);
const GAME_FOLDER_NAMES = ['Grand Theft Auto V', 'Grand Theft Auto V Legacy', 'Grand Theft Auto V Enhanced', 'GTAV', 'GTAVLegacy', 'GTAVEnhanced'];
const key = value => path.resolve(value).toLowerCase();

async function statHere(file) {
  try { return await fs.lstat(file, { bigint: true }); }
  catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null;
    throw error;
  }
}

async function gameEditions(folder) {
  const entries = await Promise.all(Object.entries(EXECUTABLES).map(async ([edition, executable]) => {
    const stat = await statHere(path.join(folder, executable));
    return stat?.isFile() ? edition : null;
  }));
  return entries.filter(Boolean);
}

async function findGameFolders(current, known, env = process.env) {
  const programFiles = env.ProgramFiles || 'C:\\Program Files';
  const roots = [
    current && path.dirname(current),
    path.join(programFiles, 'Rockstar Games'), path.join(programFiles, 'Epic Games'),
    path.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Steam', 'steamapps', 'common')
  ].filter(Boolean);
  const choices = new Map();
  for (const candidate of [current, ...known, ...roots.flatMap(root => GAME_FOLDER_NAMES.map(name => path.join(root, name)))]) {
    if (typeof candidate !== 'string' || !path.isAbsolute(candidate)) continue;
    try {
      const folder = await fs.realpath(candidate);
      if (choices.has(key(folder))) continue;
      const editions = await gameEditions(folder);
      if (editions.length) choices.set(key(folder), { folder, editions });
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EPERM', 'EACCES'].includes(error.code)) throw error;
    }
  }
  return [...choices.values()];
}

function fileStamp(stat) {
  return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

async function dirEntries(root, ...parts) {
  let folder = root;
  for (const part of parts) {
    folder = path.join(folder, part);
    if (!(await statHere(folder))?.isDirectory()) return [];
  }
  return fs.readdir(folder, { withFileTypes: true });
}

async function groupEntries(root, item) {
  const name = item.name.toLowerCase();
  if (name === 'scripts' || name === 'plugins' || name === 'mods') {
    const entries = name === 'mods'
      ? (await Promise.all([[item.name], [item.name, 'dlcpacks'], [item.name, 'update', 'x64', 'dlcpacks']]
        .map(async parts => (await dirEntries(root, ...parts)).filter(entry => entry.isDirectory() && !['update', 'dlcpacks', 'x64'].includes(entry.name.toLowerCase()))
          .map(entry => ({ name: entry.name, relativePath: [...parts, entry.name].join('/'), kind: 'Mod folder' }))))).flat()
      : (await dirEntries(root, item.name))
        .filter(entry => entry.isDirectory() || (entry.isFile() && /\.(?:asi|dll|cs|vb|lua|js|py)$/i.test(entry.name)))
        .map(entry => ({ name: path.parse(entry.name).name, relativePath: item.name + '/' + entry.name, kind: item.label }));
    if (entries.length) return entries;
  }
  return [{ name: item.label, relativePath: item.name, kind: 'Mod folder' }];
}

async function scanGameMods(folder) {
  const root = await fs.realpath(folder);
  const editions = await gameEditions(root);
  if (!editions.length) throw new Error('Choose a folder with a GTA V Legacy or Enhanced executable.');
  const children = await fs.readdir(root, { withFileTypes: true });
  const names = new Set(children.filter(entry => entry.isFile() || entry.isDirectory()).map(entry => entry.name.toLowerCase()));
  const asiNames = new Set([...names].filter(name => name.endsWith('.asi')).map(name => name.slice(0, -4)));
  const hasGraphicsMod = ['reshade.ini', 'reshade-shaders', 'enbseries.ini', 'enbseries'].some(name => names.has(name));
  const items = [];
  const mods = [];
  const skipped = [];
  for (const child of children) {
    const name = child.name.toLowerCase();
    const { name: stem, ext } = path.parse(name);
    const label = MOD_FOLDERS.get(name);
    const modFile = ext === '.asi' || LOADER_FILES.has(name) ||
      (CONFIG_EXTENSIONS.has(ext) && asiNames.has(stem)) ||
      (name === 'minhook.x64.dll' && names.has('scripthookvdotnet.asi')) ||
      (hasGraphicsMod && ['dxgi.dll', 'd3d11.dll', 'd3dcompiler_46e.dll'].includes(name));
    if (!label && !modFile) continue;
    const stat = await statHere(path.join(root, child.name));
    if (stat?.isSymbolicLink()) {
      skipped.push(child.name);
      continue;
    }
    if (!stat || !(label ? stat.isDirectory() : stat.isFile())) continue;
    const item = { name: child.name, label, stamp: fileStamp(stat) };
    items.push(item);
    if (label) mods.push(...await groupEntries(root, item));
    else if (!CONFIG_EXTENSIONS.has(ext)) {
      mods.push({ name: path.parse(child.name).name, relativePath: child.name, kind: ext === '.asi' ? 'ASI plugin' : 'Mod loader or library' });
    }
  }
  items.sort((a, b) => a.name.localeCompare(b.name));
  mods.sort((a, b) => a.name.localeCompare(b.name));
  return { root, editions, items, mods, skipped };
}

async function backUpGameMods(plan, commit = async () => {}) {
  const fresh = await scanGameMods(plan.root);
  if (key(fresh.root) !== key(plan.root) || JSON.stringify(fresh.items) !== JSON.stringify(plan.items)) {
    throw new Error('The game folder changed. Refresh the library and review cleanup again.');
  }
  if (!fresh.items.length) throw new Error('There are no detected mod files to clean.');

  const parent = path.dirname(fresh.root);
  if (parent === fresh.root) throw new Error('Choose a GTA V installation folder on the drive before cleaning.');
  const backup = await fs.mkdtemp(path.join(parent, 'GTA V mod backup-'));
  if (key(path.dirname(await fs.realpath(backup))) !== key(parent)) throw new Error('The cleanup backup is outside the expected folder.');
  const contents = path.join(backup, 'files');
  await fs.mkdir(contents);
  await fs.writeFile(path.join(backup, 'cleanup.json'), JSON.stringify({
    gameFolder: fresh.root, createdAt: new Date().toISOString(), paths: fresh.items.map(item => item.name)
  }, null, 2), { flag: 'wx' });

  const moved = [];
  try {
    for (const item of fresh.items) {
      const source = path.join(fresh.root, item.name);
      if (key(path.dirname(await fs.realpath(source))) !== key(fresh.root) ||
          key(await fs.realpath(contents)) !== key(contents) ||
          fileStamp(await fs.lstat(source, { bigint: true })) !== item.stamp) {
        throw new Error('A mod file changed while cleanup was running.');
      }
      await fs.rename(source, path.join(contents, item.name));
      moved.push(item.name);
    }
    await commit(moved, backup);
  } catch (error) {
    const pending = [];
    for (const name of moved.reverse()) {
      try {
        const original = path.join(fresh.root, name);
        if (key(await fs.realpath(fresh.root)) !== key(fresh.root) ||
            key(await fs.realpath(contents)) !== key(contents) || await statHere(original)) {
          pending.push(name);
          continue;
        }
        await fs.rename(path.join(contents, name), original);
      } catch {
        pending.push(name);
      }
    }
    if (pending.length) throw new Error('Cleanup stopped. Files that could not be returned are in ' + contents + '. ' + error.message, { cause: error });
    throw error;
  }
  return { backup, moved: moved.length };
}

async function moveWithoutReplacing(source, target, stat) {
  if (await statHere(target)) throw new Error('A file or folder now exists at ' + target);
  if (stat.isDirectory()) {
    await fs.rename(source, target);
    return;
  }
  if (!stat.isFile()) throw new Error('Cannot move a linked or special file.');
  await fs.copyFile(source, target, constants.COPYFILE_EXCL);
  try { await fs.unlink(source); }
  catch (error) {
    await fs.unlink(target).catch(() => {});
    throw error;
  }
}

async function moveModEntries(from, to, items, commit = async () => {}) {
  const moved = [];
  try {
    for (const item of items) {
      if (typeof item.name !== 'string' || item.name === '.' || item.name === '..' ||
          /[\\/:]/.test(item.name) || /[. ]$/.test(item.name)) throw new Error('Invalid mod backup entry.');
      const source = path.join(from, item.name);
      const target = path.join(to, item.name);
      const stat = await statHere(source);
      if (!stat || stat.isSymbolicLink() || fileStamp(stat) !== item.stamp ||
          key(await fs.realpath(to)) !== key(to) ||
          key(path.dirname(await fs.realpath(source))) !== key(from)) {
        throw new Error(item.name + ' changed after the plan was prepared.');
      }
      await moveWithoutReplacing(source, target, stat);
      moved.push(item.name);
    }
    await commit(moved);
  } catch (error) {
    const remaining = [];
    for (const name of moved.reverse()) {
      try {
        const source = path.join(to, name);
        const stat = await statHere(source);
        if (!stat || stat.isSymbolicLink() || key(await fs.realpath(from)) !== key(from) ||
            key(path.dirname(await fs.realpath(source))) !== key(to)) throw new Error('The path changed.');
        await moveWithoutReplacing(source, path.join(from, name), stat);
      } catch {
        remaining.push(name);
      }
    }
    if (remaining.length) throw new Error(error.message + ' Review ' + to + ' for ' + remaining.join(', ') + '.');
    throw error;
  }
  return moved.length;
}

async function planCleanupRestore(folder, backup) {
  const root = await fs.realpath(folder);
  if (!(await gameEditions(root)).length) throw new Error('Choose a valid GTA V game folder.');
  if (!backup || key(path.dirname(backup)) !== key(path.dirname(root)) ||
      !/^GTA V mod backup-[a-z0-9]+$/i.test(path.basename(backup)) ||
      key(await fs.realpath(backup)) !== key(backup)) throw new Error('The selected cleanup backup is unavailable.');
  const contents = path.join(backup, 'files');
  if (key(await fs.realpath(contents)) !== key(contents)) throw new Error('The backup files folder is redirected.');
  const metadataPath = path.join(backup, 'cleanup.json');
  if (!(await statHere(metadataPath))?.isFile()) throw new Error('The backup has no cleanup record.');
  const metadata = JSON.parse(await fs.readFile(metadataPath, 'utf8'));
  if (typeof metadata.gameFolder !== 'string' || key(metadata.gameFolder) !== key(root) || !Array.isArray(metadata.paths)) {
    throw new Error('This cleanup backup belongs to a different GTA V folder.');
  }
  const items = [];
  const conflicts = [];
  const matching = new Set(metadata.paths.filter(name => typeof name === 'string' && name !== '.' && name !== '..' &&
    !/[\\/:\x00-\x1f]/.test(name) && !/[. ]$/.test(name)).map(name => name.toLowerCase()));
  for (const entry of await fs.readdir(contents, { withFileTypes: true })) {
    const name = entry.name.toLowerCase();
    if (!matching.has(name)) continue;
    const { name: stem, ext } = path.parse(name);
    const recognized = MOD_FOLDERS.has(name) || ext === '.asi' || LOADER_FILES.has(name) ||
      (CONFIG_EXTENSIONS.has(ext) && matching.has(stem + '.asi')) ||
      (name === 'minhook.x64.dll' && matching.has('scripthookvdotnet.asi')) ||
      (['dxgi.dll', 'd3d11.dll', 'd3dcompiler_46e.dll'].includes(name) &&
        ['reshade.ini', 'reshade-shaders', 'enbseries.ini', 'enbseries'].some(marker => matching.has(marker)));
    if (!recognized) continue;
    const stat = await statHere(path.join(contents, entry.name));
    if (!stat || !(stat.isFile() || stat.isDirectory()) || await statHere(path.join(root, entry.name))) {
      conflicts.push(entry.name);
    } else {
      items.push({ name: entry.name, stamp: fileStamp(stat) });
    }
  }
  return { root, backup, contents, items, conflicts };
}

async function restoreCleanup(plan, commit) {
  const fresh = await planCleanupRestore(plan.root, plan.backup);
  if (JSON.stringify(fresh.items) !== JSON.stringify(plan.items)) throw new Error('The backup or game folder changed. Review it again.');
  return moveModEntries(fresh.contents, fresh.root, fresh.items, commit);
}

module.exports = { findGameFolders, scanGameMods, backUpGameMods, planCleanupRestore, restoreCleanup, moveModEntries, fileStamp, statHere };
