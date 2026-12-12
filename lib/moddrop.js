const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { extractVerifiedTool } = require('./archive');
const { downloadVerifiedDependency } = require('./download');

const ARCHIVE_EXTENSIONS = ['zip', 'rar', '7z', 'oiv'];
const INSTALL_KINDS = ['auto', 'oiv', 'replace', 'weapon', 'script', 'vehicle', 'ped', 'livery', 'clothing', 'map', 'prop', 'anim'];
const MAX_OUTPUT = 512 * 1024;
const MODDROP_VERSION = '2.0.1';
const MODDROP_SITE = 'https://www.gta5-mods.com/tools/moddropv-install-any-mods-in-just-a-few-clicks';
const MODDROP_FILES = 'https://files.gta5-mods.com';
const MODDROP_ASSET = {
  sourceUrl: MODDROP_FILES + '/uploads/moddropv-install-any-mods-in-just-a-few-clicks/66c2ee-ModDropV-2.0.1-win-x64.zip',
  sourceReferrer: MODDROP_SITE + '/download/203430',
  sourceOrigins: [MODDROP_FILES],
  archiveSha256: '4be6a429e77d7d6699a5bdbbd072bb616eb649e7d9763636f725d814e334b538'
};

function isModDropArchive(fileName) {
  return typeof fileName === 'string' && ARCHIVE_EXTENSIONS.includes(path.extname(fileName).slice(1).toLowerCase());
}

async function readArchive(filePath) {
  if (!filePath || !isModDropArchive(filePath)) {
    throw new Error('Choose a ZIP, RAR, 7Z, or OIV archive.');
  }
  const archive = await fs.realpath(filePath);
  const stat = await fs.stat(archive);
  if (!isModDropArchive(archive) || !stat.isFile() || stat.size === 0) {
    throw new Error('Choose a readable mod archive.');
  }
  return { path: archive, filename: path.basename(filePath) };
}

async function resolveExecutable(filePath) {
  if (!filePath || path.basename(filePath).toLowerCase() !== 'mdvctl.exe') return null;
  try {
    const executable = await fs.realpath(filePath);
    const stat = await fs.stat(executable);
    return stat.isFile() && path.basename(executable).toLowerCase() === 'mdvctl.exe' ? executable : null;
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) throw error;
    return null;
  }
}

async function findExecutable(preferred, appDirectory) {
  const selected = await resolveExecutable(preferred);
  if (selected) return selected;

  const roots = [];
  let directory = path.resolve(appDirectory);
  for (let depth = 0; depth <= 3; depth += 1) {
    roots.push(directory);
    directory = path.dirname(directory);
  }
  for (const root of roots) {
    const direct = await resolveExecutable(path.join(root, 'mdvctl.exe'));
    if (direct) return direct;
    const entries = await fs.readdir(root, { withFileTypes: true }).catch(error => {
      if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return [];
      throw error;
    });
    const matching = entries.filter(entry => entry.isDirectory() && /mod[\s._-]*dropv?/i.test(entry.name));
    matching.sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }));
    for (const entry of matching) {
      const executable = await resolveExecutable(path.join(root, entry.name, 'mdvctl.exe'));
      if (executable) return executable;
    }
  }

  const applicationFolders = [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'ModDropV'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'ModDropV'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'ModDropV')
  ].filter(Boolean);
  for (const folder of applicationFolders) {
    const executable = await resolveExecutable(path.join(folder, 'mdvctl.exe'));
    if (executable) return executable;
  }
  return null;
}

function managedExecutable(userData) {
  return path.join(userData, 'tools', 'ModDropV-' + MODDROP_VERSION, 'mdvctl.exe');
}

async function provisionModDrop(userData, fetchArchive) {
  const executable = managedExecutable(userData);
  const existing = await resolveExecutable(executable);
  if (existing) return existing;

  const destination = path.dirname(executable);
  const tools = path.dirname(destination);
  await fs.mkdir(tools, { recursive: true });
  const temporary = await fs.mkdtemp(path.join(tools, '.moddrop-'));
  try {
    const archive = path.join(temporary, 'ModDropV.zip');
    await downloadVerifiedDependency(MODDROP_ASSET, archive, { fetchArchive, maxBytes: 96 * 1024 ** 2, timeoutMs: 300_000 });
    const extracted = path.join(temporary, 'files');
    await fs.mkdir(extracted);
    await extractVerifiedTool(archive, extracted);
    const cli = path.join(extracted, 'mdvctl.exe');
    const help = await runModDrop(cli, [], { timeout: 15_000 });
    if (!supportsPreview(help.text)) throw new Error('The official package did not start or did not support install previews.');
    await fs.rename(extracted, destination);
    return executable;
  } finally {
    await fs.rm(temporary, { recursive: true, force: true }).catch(() => {});
  }
}

async function executableStamp(executable) {
  const commandFile = await fs.stat(executable);
  const assembly = await fs.stat(path.join(path.dirname(executable), 'mdvctl.dll')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  return `${commandFile.size}:${commandFile.mtimeMs}:${assembly?.size}:${assembly?.mtimeMs}`;
}

function installArgs(folder, archive, edition, kind, dryRun) {
  if (!path.isAbsolute(folder) || !path.isAbsolute(archive) || !isModDropArchive(archive)) {
    throw new Error('Choose a valid game folder and mod archive.');
  }
  if (!['legacy', 'enhanced'].includes(edition) || !INSTALL_KINDS.includes(kind)) {
    throw new Error('Choose a supported GTA V edition and install type.');
  }
  const args = ['install', folder, archive, '--edition', edition];
  if (kind !== 'auto') args.push('--kind', kind);
  if (dryRun) args.push('--dry-run');
  return args;
}

function runModDrop(executable, args, { timeout } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd: path.dirname(executable),
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout
    });
    let output = '';
    let clipped = false;
    function append(chunk) {
      output += chunk;
      if (output.length > MAX_OUTPUT) {
        output = output.slice(-MAX_OUTPUT);
        clipped = true;
      }
    }
    child.stdout.setEncoding('utf8').on('data', append);
    child.stderr.setEncoding('utf8').on('data', append);
    child.once('error', reject);
    child.once('close', (code, signal) => {
      const text = output.trim();
      resolve({ code, signal, text: clipped ? `Earlier output clipped.\n\n${text}` : text });
    });
  });
}

function supportsPreview(help) {
  const install = help.match(/^[ \t]+install[ \t]+<game_dir>[^\r\n]*(?:\r?\n[ \t]{4,}\[[^\r\n]*)*/m)?.[0];
  return Boolean(install?.includes('[--dry-run]') && /^[ \t]+undo[ \t]+<game_dir>/m.test(help));
}

function comparablePlan(output) {
  return output.split(/\r?\n/).filter(line => !/^\s*needs about .+\bfree\)\s*$/i.test(line)).join('\n');
}

function latestUndo(history) {
  return history.match(/^\s*1\.\s+(.+)$/m)?.[1].trim() || null;
}

function parseInstalledMods(output) {
  return output.split(/\r?\n/).flatMap(line => {
    const match = line.match(/^\s*\[(on|off)\s*\]\s+(.+?)\s+id=([\w:.-]{1,200})\s*$/i);
    if (!match) return [];
    const title = match[2].replace(/\s+(?:script|oiv|vehicle|map|weapon|clothing|ped|livery|prop|anim|replace)\s{2,}.*$/i, '');
    return [{ id: match[3], title, enabled: match[1].toLowerCase() === 'on' }];
  });
}

function parseProfiles(output) {
  return output.split(/\r?\n/).flatMap(line => {
    const match = line.match(/^\s+(?:([*~])\s+)?(.+):\s+(\d+)\s+of\s+(\d+)\s+mod\(s\)\s+on\b/i);
    return match ? [{ name: match[2].trim(), active: match[1] === '*', enabled: Number(match[3]), total: Number(match[4]) }] : [];
  });
}

module.exports = {
  ARCHIVE_EXTENSIONS,
  INSTALL_KINDS,
  isModDropArchive,
  readArchive,
  resolveExecutable,
  findExecutable,
  managedExecutable,
  provisionModDrop,
  executableStamp,
  installArgs,
  runModDrop,
  supportsPreview,
  comparablePlan,
  parseInstalledMods,
  parseProfiles,
  latestUndo
};
