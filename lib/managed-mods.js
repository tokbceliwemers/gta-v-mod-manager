const fs = require('node:fs/promises');
const path = require('node:path');
const { fileStamp, statHere, moveModEntries } = require('./library');
const { hashFile, readJson, writeJsonAtomic } = require('./installer');

function modForRecord(catalog, record) {
  return catalog.mods.find(mod => record.modId === mod.id || record.id.startsWith(mod.id + '-'));
}

async function planManagedChange({ folder, manifestPath, catalog, id, action }) {
  if (!['disable', 'enable', 'remove'].includes(action)) throw new Error('Unknown managed mod action.');
  const root = await fs.realpath(folder);
  const manifest = await readJson(manifestPath, { version: 1, installations: [] });
  const record = manifest.installations.find(item => item.id === id && item.gameDirectory.toLowerCase() === root.toLowerCase());
  if (!record) throw new Error('Choose a catalog mod from this installation.');
  const mod = modForRecord(catalog, record);
  if (!mod) throw new Error('This record has no catalog file map.');
  if ((action === 'enable' && !record.disabled) || (action === 'disable' && record.disabled)) {
    throw new Error('The mod’s enabled state already changed. Refresh Installed.');
  }
  const payload = new Set(mod.payload.map(file => file.targetPath.toLowerCase()));
  const paths = record.files.filter(file => payload.has(file.relativePath.toLowerCase()));
  if (paths.some(file => !file.owned || /[\\/:]/.test(file.relativePath))) {
    throw new Error('This install shares existing files. Review them before moving this mod.');
  }
  const sharing = manifest.installations.find(item => item.id !== record.id && !item.disabled &&
    item.gameDirectory.toLowerCase() === root.toLowerCase() &&
    item.files.some(other => paths.some(file => other.relativePath.toLowerCase() === file.relativePath.toLowerCase())));
  if (sharing) throw new Error('One or more of these files are also used by ' + sharing.title + '.');
  const from = action === 'enable' ? record.disabled.backup : root;
  if (action === 'enable' && (path.dirname(from).toLowerCase() !== path.dirname(root).toLowerCase() ||
      !/^GTA V disabled mods-[a-z0-9]+$/i.test(path.basename(from)) || await fs.realpath(from) !== from)) {
    throw new Error('The saved copy of this mod is unavailable.');
  }
  const items = [];
  if (!(record.disabled && action === 'remove')) {
    for (const file of paths) {
      const filename = path.join(from, file.relativePath);
      const stat = await statHere(filename);
      if (!stat) continue;
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Cannot move ' + file.relativePath + '.');
      if (action !== 'enable' && /\.(asi|dll)$/i.test(file.relativePath) && await hashFile(filename) !== file.sha256.toLowerCase()) {
        throw new Error(file.relativePath + ' was changed outside the app. Use the folder cleanup backup to preserve it.');
      }
      if (action === 'enable' && await statHere(path.join(root, file.relativePath))) {
        throw new Error('A newer file already exists at ' + file.relativePath + '.');
      }
      items.push({ name: file.relativePath, stamp: fileStamp(stat) });
    }
  }
  if (action !== 'remove' && !items.length) throw new Error('No files from this mod were found.');
  if (action === 'enable' && record.disabled.names.some(name => !items.some(item => item.name === name))) {
    throw new Error('Part of the saved copy is missing.');
  }
  return { root, manifest, record, mod, items, from, id, action };
}

async function applyManagedChange(options, reviewed) {
  const plan = await planManagedChange(options);
  if (JSON.stringify(plan.items) !== JSON.stringify(reviewed.items) ||
      JSON.stringify(plan.record.disabled) !== JSON.stringify(reviewed.record.disabled)) {
    throw new Error('The mod changed. Review the action again.');
  }
  if (plan.action === 'enable') {
    delete plan.record.disabled;
    await moveModEntries(plan.from, plan.root, plan.items, () => writeJsonAtomic(options.manifestPath, plan.manifest));
    return null;
  }
  if (plan.action === 'remove') {
    plan.manifest.installations = plan.manifest.installations.filter(record => record.id !== plan.id);
  }
  if (!plan.items.length) {
    await writeJsonAtomic(options.manifestPath, plan.manifest);
    return plan.record.disabled?.backup || null;
  }
  if (path.dirname(plan.root) === plan.root) throw new Error('Choose a GTA V subfolder before moving mods.');
  const backup = await fs.mkdtemp(path.join(path.dirname(plan.root), 'GTA V disabled mods-'));
  if (path.dirname(await fs.realpath(backup)) !== path.dirname(plan.root)) throw new Error('The mod backup is redirected.');
  if (plan.action === 'disable') plan.record.disabled = { backup, names: plan.items.map(item => item.name) };
  await moveModEntries(plan.root, backup, plan.items, () => writeJsonAtomic(options.manifestPath, plan.manifest));
  return backup;
}

module.exports = { modForRecord, planManagedChange, applyManagedChange };
