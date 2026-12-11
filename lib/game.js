const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');

const EXECUTABLES = {
  enhanced: 'GTA5_Enhanced.exe',
  legacy: 'GTA5.exe'
};

function compareVersions(left, right) {
  const a = String(left || '').match(/\d+/g)?.map(Number) || [];
  const b = String(right || '').match(/\d+/g)?.map(Number) || [];
  if (!a.length || !b.length) return null;
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const av = a[i] || 0;
    const bv = b[i] || 0;
    if (av !== bv) return av < bv ? -1 : 1;
  }
  return 0;
}

async function getWindowsFileVersion(executablePath) {
  if (process.platform !== 'win32') return null;
  return new Promise(resolve => {
    const child = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      '(Get-Item -LiteralPath $env:GTAV_EXE).VersionInfo.FileVersion'
    ], {
      windowsHide: true,
      env: { ...process.env, GTAV_EXE: executablePath },
      stdio: ['ignore', 'pipe', 'ignore']
    });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { output += chunk; });
    child.on('error', () => resolve(null));
    child.on('close', code => resolve(code === 0 ? output.trim() || null : null));
  });
}

async function getRunningGameExecutables() {
  if (process.platform !== 'win32') return [];
  return new Promise((resolve, reject) => {
    const script = [
      "$ErrorActionPreference = 'Stop'",
      '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
      'Get-CimInstance Win32_Process -Filter "Name = \'GTA5.exe\' OR Name = \'GTA5_Enhanced.exe\' OR Name = \'GTA5_BE.exe\' OR Name = \'GTA5_Enhanced_BE.exe\'" | ForEach-Object { $_.ExecutablePath }'
    ].join('\n');
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { output += chunk; });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) {
        reject(new Error('Could not verify whether GTA V is running. Close the game and retry.'));
        return;
      }
      resolve(output.split(/\r?\n/).map(s => s.trim()).filter(Boolean));
    });
  });
}

function isGameFolderRunning(folder, executablePaths) {
  const root = path.resolve(folder).replace(/[\\/]+$/, '').toLowerCase();
  return executablePaths.some(executablePath => {
    if (!executablePath) return false;
    const parent = path.dirname(path.resolve(executablePath)).replace(/[\\/]+$/, '').toLowerCase();
    return parent === root;
  });
}

async function assertGameStopped(folder, executablePaths) {
  const paths = executablePaths || await getRunningGameExecutables();
  if (isGameFolderRunning(folder, paths)) {
    throw new Error('Close GTA V before changing mod files in this game folder.');
  }
}

async function detectGameFolder(folder, options = {}) {
  if (!folder) return { folder: null, candidates: [], launcher: null };
  const absolute = path.resolve(folder);
  const candidates = [];
  for (const edition of ['enhanced', 'legacy']) {
    const executable = path.join(absolute, EXECUTABLES[edition]);
    try {
      const stat = await fs.stat(executable);
      if (!stat.isFile()) continue;
      const version = options.versionReader
        ? await options.versionReader(executable)
        : await getWindowsFileVersion(executable);
      candidates.push({ edition, executable, version: version || 'Unknown build' });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const launcherPath = path.join(absolute, 'PlayGTAV.exe');
  let launcher = null;
  try {
    const stat = await fs.stat(launcherPath);
    if (stat.isFile()) launcher = launcherPath;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return { folder: absolute, candidates, launcher };
}

function isReleaseCompatible(release, game) {
  if (!release || !game || release.edition !== game.edition) return false;
  if (!Array.isArray(release.builds) || release.builds.length === 0) return false;
  return release.builds.includes(game.version);
}

module.exports = {
  EXECUTABLES,
  compareVersions,
  detectGameFolder,
  getWindowsFileVersion,
  getRunningGameExecutables,
  isGameFolderRunning,
  assertGameStopped,
  isReleaseCompatible
};
