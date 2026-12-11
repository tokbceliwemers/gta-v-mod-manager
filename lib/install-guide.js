const fs = require('node:fs/promises');
const path = require('node:path');
const { compatibleRelease, findDependency } = require('./catalog');
const { hashFile } = require('./installer');

function releaseFit(details, release, game, reviewed) {
  if (!game) return { state: 'unknown', label: 'Choose a GTA V installation' };
  if (reviewed) {
    return compatibleRelease(reviewed, game.edition, game.version)
      ? { state: 'match', label: 'Reviewed for this edition and build' }
      : { state: 'warning', label: 'This build is outside the reviewed release' };
  }
  if (release.current) {
    const builds = details.compatibility.builds[game.edition] || [];
    if (builds.includes(game.version)) return { state: 'match', label: 'The author lists this game build' };
    if (builds.length) return { state: 'warning', label: 'Different build from the author’s listing' };
    if (details.compatibility.editions.includes(game.edition)) {
      return { state: 'unknown', label: 'Edition listed · exact build unconfirmed' };
    }
    if (details.compatibility.editions.length) return { state: 'warning', label: 'This edition is unlisted by the author' };
  }
  return { state: 'unknown', label: 'Compatibility unconfirmed for this release' };
}

function summarizeModDropPlan(text) {
  const notes = [];
  let needs = false;
  for (const line of text.split(/\r?\n/)) {
    const entry = line.trim();
    if (entry === 'needs:') {
      needs = true;
      continue;
    }
    if (entry.startsWith('Installing ')) needs = false;
    if (needs) {
      const fields = entry.split(/\s{2,}/);
      if (fields.length >= 3) {
        notes.push({ text: fields[1] + ' · ' + fields[2], warning: fields[0] !== 'ok' });
        continue;
      }
    }
    const step = entry.match(/^\d+\.\s+(.+)$/);
    if (step) notes.push({ text: step[1] });
    else if (entry.startsWith('[!] ')) notes.push({ text: entry.slice(4), warning: true });
  }
  return notes.slice(0, 12);
}

async function targetState(folder, name, hashes) {
  try {
    const filename = path.join(folder, name);
    const stat = await fs.lstat(filename);
    if (!stat.isFile() || stat.isSymbolicLink()) return 'conflict';
    const digest = await hashFile(filename);
    return hashes.includes(digest.toLowerCase()) ? 'present' : 'conflict';
  } catch (error) {
    if (error.code === 'ENOENT') return 'missing';
    if (['EPERM', 'EACCES', 'ENOTDIR'].includes(error.code)) return 'conflict';
    throw error;
  }
}

async function catalogFilePlan(catalog, mod, game, folder) {
  const candidates = [
    ...mod.payload.map(file => ({
      name: path.basename(file.targetPath), relativePath: file.targetPath, hashes: [file.sha256], missing: 'Add file'
    })),
    ...(mod.dependencies || []).map(id => {
      const dependency = findDependency(catalog, id);
      const variant = dependency?.editionTargets?.[game.edition];
      if (!variant) throw new Error('The catalog has no copy of a required dependency for this edition.');
      return { name: dependency.title, relativePath: variant.targetPath, hashes: variant.acceptedHashes, missing: 'Download dependency' };
    })
  ];
  return Promise.all(candidates.map(async ({ name, relativePath, hashes, missing }) => {
    const state = await targetState(folder, relativePath, hashes.map(value => value.toLowerCase()));
    const label = state === 'present' ? 'Already present' : state === 'missing' ? missing : 'Existing file conflicts';
    return { name, relativePath, state, label };
  }));
}

module.exports = { releaseFit, catalogFilePlan, summarizeModDropPlan };
