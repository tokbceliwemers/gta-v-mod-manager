const fs = require('node:fs/promises');
const path = require('node:path');
const { downloadVerifiedDependency } = require('./download');
const { hashFile } = require('./installer');

const REPOSITORY = 'tokbceliwemers/gta-v-mod-manager';
const RELEASE_API = 'https://api.github.com/repos/' + REPOSITORY + '/releases/latest';
const RELEASES = 'https://github.com/' + REPOSITORY + '/releases/';
const MAX_SETUP_BYTES = 512 * 1024 ** 2;

function versionParts(version) {
  return /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(version) ? version.split('.').map(Number) : null;
}

function updateFromRelease(release, installedVersion) {
  if (!release || release.draft !== false || release.prerelease !== false) return null;
  const tag = typeof release.tag_name === 'string' && release.tag_name.startsWith('v') ? release.tag_name : '';
  const version = tag.slice(1);
  const latest = versionParts(version);
  const installed = versionParts(installedVersion);
  if (!latest || !installed) return null;
  const changed = latest.findIndex((part, index) => part !== installed[index]);
  if (changed < 0 || latest[changed] < installed[changed]) return null;

  const filename = 'GTA-V-Mod-Manager-Setup-' + version + '-win-x64.exe';
  const sourceUrl = RELEASES + 'download/' + tag + '/' + filename;
  const asset = release.assets?.find(item => item.name === filename && item.state === 'uploaded');
  if (!asset || asset.browser_download_url !== sourceUrl || !/^sha256:[a-f0-9]{64}$/i.test(asset.digest) ||
      !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > MAX_SETUP_BYTES) return null;
  return { version, filename, sourceUrl, expectedBytes: asset.size, archiveSha256: asset.digest.slice(7).toLowerCase() };
}

async function checkAppUpdate(currentVersion, fetchRelease = fetch) {
  const response = await fetchRelease(RELEASE_API, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'GTAV-Mod-Manager/' + currentVersion },
    redirect: 'error',
    signal: AbortSignal.timeout(10_000)
  });
  if (!response.ok) throw new Error('GitHub could not check for updates (HTTP ' + response.status + ').');
  return updateFromRelease(await response.json(), currentVersion);
}

async function downloadAppUpdate(update, userData, onProgress) {
  const directory = path.join(userData, 'updates');
  await fs.mkdir(directory, { recursive: true });
  const destination = path.join(directory, update.filename);
  const existing = await fs.lstat(destination).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (existing?.isFile() && existing.size === update.expectedBytes &&
      await hashFile(destination) === update.archiveSha256) return destination;
  if (existing) await fs.unlink(destination);
  await downloadVerifiedDependency({
    sourceUrl: update.sourceUrl,
    sourceOrigins: ['https://github.com', 'https://release-assets.githubusercontent.com', 'https://objects.githubusercontent.com'],
    archiveSha256: update.archiveSha256
  }, destination, {
    maxBytes: MAX_SETUP_BYTES,
    expectedBytes: update.expectedBytes,
    timeoutMs: 300_000,
    onProgress: bytes => onProgress(Math.min(99, Math.floor(100 * bytes / update.expectedBytes)))
  });
  return destination;
}

module.exports = { checkAppUpdate, updateFromRelease, downloadAppUpdate };
