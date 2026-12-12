const { app, BrowserWindow, dialog, ipcMain, shell, session, net } = require('electron');
const fs = require('node:fs/promises');
const { mkdirSync, realpathSync } = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { loadCatalog, findDependency, findModByDownload, findModByPage, compatibleRelease } = require('./lib/catalog');
const { SITE, CATEGORIES, modPageUrl, archiveUrl, listingUrl, fetchPage, readListing, readMod, downloadBytes } = require('./lib/gta5mods');
const { FilteredListing } = require('./lib/filtered-listing');
const { checkAppUpdate, downloadAppUpdate } = require('./lib/app-updates');
const { extractMappedFiles } = require('./lib/archive');
const { downloadVerifiedDependency } = require('./lib/download');
const { detectGameFolder, assertGameStopped } = require('./lib/game');
const { findGameFolders, scanGameMods, backUpGameMods, planCleanupRestore, restoreCleanup } = require('./lib/library');
const { releaseFit, catalogFilePlan, summarizeModDropPlan } = require('./lib/install-guide');
const { modForRecord, planManagedChange, applyManagedChange } = require('./lib/managed-mods');
const { hashFile, installFilesTransactional, listInstallations, recoverInterruptedInstall, undoLastInstallation, readJson, writeJsonAtomic, validateTargetPath } = require('./lib/installer');
const {
  ARCHIVE_EXTENSIONS, INSTALL_KINDS, isModDropArchive, readArchive, resolveExecutable,
  findExecutable, managedExecutable, provisionModDrop, executableStamp, installArgs, runModDrop, supportsPreview,
  comparablePlan, latestUndo, parseInstalledMods, parseProfiles
} = require('./lib/moddrop');

const DEFAULT_ENHANCED_PATH = 'C:\\Program Files\\Rockstar Games\\Grand Theft Auto V Enhanced';
const DOWNLOAD_PARTITION = 'persist:gtav-mod-manager-site';
const SUPPORT_URL = 'https://support.rockstargames.com/articles/25mTxnG63MfCGZua50IhjH/launching-grand-theft-auto-v-on-pc-in-offline-mode';
const VERIFY_URL = 'https://support.rockstargames.com/articles/1LPrvXoriD2629aSKW2gnQ/how-to-verify-game-files-in-the-rockstar-games-launcher';
const PROFILE_PREFIX = 'GTA V Manager - ';
const canUpdate = app.isPackaged && process.platform === 'win32' && process.arch === 'x64';
let updateState = { state: 'idle', supported: canUpdate };
let offeredUpdate;

let mainWindow;
let downloadWindow;
let activeDownload;
let downloadProgress;
let progressRevision = 0;
let snapshotRevision = 0;
const detailsCache = new Map();
let activeListing;
const downloadJobs = new Map();
const installReviews = new Map();
let catalog;
let preferences;
let status = { text: 'Ready', kind: 'quiet' };
let selectedModId = null;
let busy = false;
let cleaning = false;
let downloading = false;
let userData;
let preferencesPath;
let manifestPath;
let journalPath;
let downloadsPath;
let stagingPath;
let jobsPath;
let jobsWrite = Promise.resolve();
let preferencesWrite = Promise.resolve();
const modDrop = {
  executable: null,
  verifiedEngine: null,
  archive: null,
  kind: 'auto',
  preview: null,
  result: null,
  history: null,
  operation: null
};

app.setName('gtav-mod-manager');
const haveSingleInstanceLock = app.requestSingleInstanceLock();
if (!haveSingleInstanceLock) app.quit();
else app.on('second-instance', () => {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
});

function setStatus(text, kind = 'quiet') {
  status = { text: String(text), kind };
  broadcastSnapshot().catch(() => {});
}

function publishDownload(state, patch = {}) {
  downloadProgress = { ...downloadProgress, ...patch, state, revision: ++progressRevision };
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app:download-progress', downloadProgress);
}

function jobsSnapshot() {
  return [...downloadJobs.values()].map(({ id, pageUrl, downloadPage, title, version, state, filename, message, received, total, percent }) =>
    ({ id, pageUrl, downloadPage, title, version, state, filename, message, received, total, percent }));
}

async function loadJobs() {
  const saved = await readJson(jobsPath, []);
  if (!Array.isArray(saved)) throw new Error('The download history is invalid.');
  for (const job of saved) {
    if (!/^[a-f0-9-]{36}$/i.test(job?.id || '') || !job.pageUrl || modPageUrl(job.pageUrl) !== job.pageUrl ||
        typeof job.downloadPage !== 'string' || job.metadata?.release?.downloadPage !== job.downloadPage ||
        !job.downloadPage.startsWith(job.pageUrl + '/download/') || !/\/download\/\d+$/.test(job.downloadPage) ||
        typeof job.title !== 'string' || typeof job.version !== 'string' ||
        !['queued', 'preparing', 'downloading', 'ready', 'saved', 'installed', 'failed', 'cancelled'].includes(job.state)) continue;
    const busyDownload = ['preparing', 'downloading'].includes(job.state);
    const expectedRoot = path.join(downloadsPath, 'Mod archives', job.id) + path.sep;
    const missing = ['ready', 'saved'].includes(job.state) && (typeof job.filePath !== 'string' ||
      !path.resolve(job.filePath).toLowerCase().startsWith(expectedRoot.toLowerCase()) ||
      !await fs.access(job.filePath).then(() => true, () => false));
    if (busyDownload || missing) {
      job.state = 'failed';
      job.message = missing ? 'The saved file is missing. Retry the download.' : 'The app closed during the transfer. Retry the download.';
    }
    downloadJobs.set(job.id, job);
  }
}

function publishJobs() {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app:download-jobs', jobsSnapshot());
}

function saveJobs() {
  const snapshot = [...downloadJobs.values()].map(job => ({ ...job }));
  jobsWrite = jobsWrite.catch(() => {}).then(() => writeJsonAtomic(jobsPath, snapshot));
  return jobsWrite;
}

async function savePreferences() {
  const snapshot = structuredClone(preferences);
  preferencesWrite = preferencesWrite.catch(() => {}).then(() => writeJsonAtomic(preferencesPath, snapshot));
  return preferencesWrite;
}

function buildKey(folder, edition) {
  return path.resolve(folder).toLowerCase() + '|' + edition;
}

async function gameSnapshot() {
  const folder = preferences.gameDirectory || DEFAULT_ENHANCED_PATH;
  let detected;
  try { detected = await detectGameFolder(folder); }
  catch (error) { detected = { folder, candidates: [], launcher: null, error: error.message }; }
  let game = detected.candidates.find(item => item.edition === preferences.selectedEdition) || detected.candidates[0] || null;
  if (game && game.edition !== preferences.selectedEdition) {
    preferences.selectedEdition = game.edition;
    await savePreferences().catch(() => {});
  }
  const key = game ? buildKey(folder, game.edition) : null;
  const knownBuild = game?.version && game.version !== 'Unknown build';
  let previousBuild = key ? preferences.observedBuilds?.[key] : null;
  if (key && knownBuild && !previousBuild && folder === preferences.gameDirectory) {
    previousBuild = game.version;
    preferences.observedBuilds = { ...preferences.observedBuilds, [key]: game.version };
    await savePreferences().catch(() => {});
  }
  const buildChanged = Boolean(knownBuild && previousBuild && previousBuild !== game.version);
  const checked = key ? preferences.healthReports?.[key] : null;
  let dependencyStatus = 'Choose a supported game folder';
  const mod = catalog?.mods.find(item => item.id === selectedModId);
  if (game && mod?.dependencies?.length) {
    let missing = 0;
    let unverified = null;
    for (const dependencyId of mod.dependencies) {
      const dependency = findDependency(catalog, dependencyId);
      const variant = dependency?.editionTargets?.[game.edition];
      if (!variant) { missing += 1; continue; }
      const dependencyPath = path.join(folder, variant.targetPath);
      try {
        const stat = await fs.lstat(dependencyPath);
        if (!stat.isFile() || stat.isSymbolicLink()) {
          unverified = dependency.title;
          continue;
        }
        const digest = await hashFile(dependencyPath);
        if (!variant.acceptedHashes?.some(value => value.toLowerCase() === digest.toLowerCase())) unverified = dependency.title;
      } catch (error) {
        if (error.code === 'ENOENT') missing += 1;
        else unverified = dependency.title;
      }
    }
    dependencyStatus = unverified
      ? `${unverified} already exists · version unverified`
      : missing
        ? `Installer will download ${missing} ${missing === 1 ? 'dependency' : 'dependencies'}`
        : `${mod.dependencies.length} compatible ${mod.dependencies.length === 1 ? 'dependency' : 'dependencies'} detected`;
  } else if (game) dependencyStatus = 'No external dependencies';
  return { folder, candidates: detected.candidates, launcher: detected.launcher, game, error: detected.error || null, dependencyStatus,
    previousBuild, buildChanged, health: checked?.build === game?.version ? checked : null };
}

function catalogBuildAlerts(records, game) {
  if (!game) return [];
  return records.filter(record => {
    if (record.disabled || record.edition !== game.edition) return false;
    const mod = modForRecord(catalog, record);
    return mod ? !compatibleRelease(mod, game.edition, game.version) : Boolean(record.version && record.version !== game.version);
  }).map(record => record.title + ' needs a compatibility check for this build.');
}

async function buildSnapshot() {
  const revision = ++snapshotRevision;
  const game = await gameSnapshot();
  const installations = await listInstallations(manifestPath).catch(() => []);
  const activeInstallations = installations.filter(item => path.resolve(item.gameDirectory).toLowerCase() === path.resolve(game.folder).toLowerCase());
  game.buildAlerts = catalogBuildAlerts(activeInstallations, game.game);
  let pending = preferences.pendingArchive || null;
  if (pending) {
    try { await fs.access(pending.path); }
    catch { pending = null; preferences.pendingArchive = null; await savePreferences().catch(() => {}); }
  }
  return {
    revision,
    game,
    mods: catalog.mods.map(mod => ({ id: mod.id, title: mod.title, version: mod.version, category: mod.category, pageUrl: mod.pageUrl })),
    selectedModId,
    selectedMod: catalog.mods.find(mod => mod.id === selectedModId) || null,
    pending: pending ? { modId: pending.modId, filename: pending.filename, valid: pending.valid !== false } : null,
    installations: activeInstallations,
    modDrop: {
      executable: modDrop.executable,
      archive: modDrop.archive ? { filename: modDrop.archive.filename } : null,
      kind: modDrop.kind,
      preview: modDrop.preview ? { text: modDrop.preview.text, ready: modDrop.preview.ready } : null,
      result: modDrop.result,
      history: modDrop.history ? {
        installed: modDrop.history.installed, changes: modDrop.history.changes, latest: modDrop.history.latest
      } : null,
      operation: modDrop.operation,
      settingUp: Boolean(modDrop.settingUp)
    },
    status,
    downloadProgress,
    downloads: jobsSnapshot(),
    busy,
    downloading,
    supportUrl: SUPPORT_URL
  };
}

async function broadcastSnapshot() {
  const snapshot = await buildSnapshot();
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app:snapshot', snapshot);
  return snapshot;
}

async function selectedGame() {
  const snapshot = await gameSnapshot();
  return { snapshot, game: snapshot.game };
}

function checkIdle() {
  if (busy) throw new Error('Wait for the current install or library operation to finish.');
}

function clearModDropReview() {
  modDrop.preview = null;
  modDrop.result = null;
}

function clearModDropGameState() {
  clearModDropReview();
  modDrop.history = null;
}

async function rememberModDropArchive(filePath, filename) {
  const archive = await readArchive(filePath);
  modDrop.archive = { ...archive, filename: filename || archive.filename };
  modDrop.kind = 'auto';
  clearModDropReview();
  preferences.modDropArchive = modDrop.archive;
  await savePreferences();
}

async function prepareModDrop() {
  modDrop.settingUp = true;
  const previousStatus = status;
  setStatus('Downloading and verifying the official ModDrop V package…', 'busy');
  const setupStatus = status;
  try {
    const executable = await provisionModDrop(userData);
    modDrop.executable = executable;
    modDrop.verifiedEngine = null;
    return executable;
  } finally {
    modDrop.settingUp = false;
    if (status === setupStatus) status = previousStatus;
  }
}

async function modDropTarget(installIfMissing = false) {
  const { snapshot, game } = await selectedGame();
  if (!game) throw new Error('Choose a GTA V Legacy or Enhanced game folder first.');
  const executable = await resolveExecutable(modDrop.executable) || (installIfMissing ? await prepareModDrop() : null);
  if (!executable) throw new Error('Open Install archive to download ModDrop V or choose an existing installation.');
  const engine = `${executable}:${await executableStamp(executable)}`;
  if (modDrop.verifiedEngine !== engine) {
    const help = await runModDrop(executable, [], { timeout: 15_000 });
    if (!supportsPreview(help.text)) throw new Error('Choose a ModDrop V version that supports install previews and undo.');
    modDrop.verifiedEngine = engine;
  }
  const folder = await fs.realpath(snapshot.folder);
  const { edition, version } = game;
  return { executable, folder, edition, version, key: JSON.stringify([engine, folder, edition, version]) };
}

async function runModDropTask(operation, waitingText, action) {
  checkIdle();
  busy = true;
  modDrop.operation = operation;
  setStatus(waitingText, 'busy');
  try {
    status = await action();
  } catch (error) {
    status = { text: error.message, kind: 'error' };
  } finally {
    busy = false;
    modDrop.operation = null;
  }
  return broadcastSnapshot();
}

async function previewModDrop(target, archive, digest, kind = modDrop.kind) {
  const result = await runModDrop(target.executable,
    installArgs(target.folder, archive.path, target.edition, kind, true), { timeout: 300_000 });
  return { ...result, ready: result.code === 0 && Boolean(result.text), archive: archive.path, digest, key: target.key, kind };
}

async function checkModDropOverlap(target, preview) {
  const matchingMod = catalog.mods.find(mod => mod.archiveSha256 === preview.digest);
  const planned = new Set(preview.text.split(/\r?\n/).flatMap(line => {
    const output = line.match(/ -> (.+?)\s*(?:\s+\[[^\]]*\])?\s*$/)?.[1];
    if (!output) return [];
    const relative = path.isAbsolute(output) ? path.relative(target.folder, output) : output;
    return /^\.\.(?:[\\/]|$)/.test(relative) || path.isAbsolute(relative) ? [] : [relative.replaceAll('\\', '/').toLowerCase()];
  }));
  const records = await listInstallations(manifestPath);
  const conflict = records.find(record => record.gameDirectory.toLowerCase() === target.folder.toLowerCase() && (
    (matchingMod && record.id.startsWith(`${matchingMod.id}-`)) ||
    record.files.some(file => file.owned && planned.has(file.relativePath.toLowerCase()))
  ));
  if (conflict) throw new Error(`Undo the app-managed install of ${conflict.title} before applying a ModDrop plan that changes its files.`);
}

async function readModDropHistory(target) {
  const installed = await runModDrop(target.executable, ['installed', target.folder, '--edition', target.edition], { timeout: 30_000 });
  const history = await runModDrop(target.executable, ['undo', target.folder, 'list'], { timeout: 30_000 });
  if (installed.code !== 0 || history.code !== 0) {
    throw new Error(installed.code !== 0 ? installed.text || 'Could not read the ModDrop mod list.' : history.text || 'Could not read ModDrop history.');
  }
  return { key: target.key, installed: installed.text, changes: history.text, latest: latestUndo(history.text) };
}

async function installPendingArchive(pending = preferences.pendingArchive, { locked = false, targetKey } = {}) {
  if (busy && !locked) throw new Error('An install operation is already in progress.');
  if (!pending || pending.valid === false) throw new Error('There is no verified release ready to install.');
  if (!locked) busy = true;
  let workDirectory;
  try {
    await broadcastSnapshot();
    const { snapshot: detectedGame, game } = await selectedGame();
    if (!game) throw new Error('Choose a folder containing GTA5.exe or GTA5_Enhanced.exe first.');
    if (targetKey && targetKey !== JSON.stringify([await fs.realpath(detectedGame.folder), game.edition, game.version])) {
      throw new Error('The selected game changed. Review the install again.');
    }
    const mod = catalog.mods.find(item => item.id === pending.modId);
    if (!mod) throw new Error('The pending download is no longer in the reviewed catalog.');
    if (!compatibleRelease(mod, game.edition, game.version)) {
      throw new Error(`${mod.title} is reviewed for ${game.edition === 'enhanced' ? 'Enhanced 1.0.1158.16' : 'Legacy 1.0.3889.0'} only. This game reports ${game.version}.`);
    }
    const actualArchiveHash = await hashFile(pending.path);
    if (actualArchiveHash.toLowerCase() !== mod.archiveSha256.toLowerCase()) {
      if (pending === preferences.pendingArchive) {
        pending.valid = false;
        await savePreferences();
      }
      throw new Error('The downloaded archive did not match the reviewed release hash. It was not installed.');
    }

    status = { text: 'Checking dependencies and preparing the verified files…', kind: 'busy' };
    await broadcastSnapshot();
    workDirectory = await fs.mkdtemp(path.join(stagingPath, 'install-'));
    const installFiles = [];

    for (const dependencyId of mod.dependencies || []) {
      const dependency = findDependency(catalog, dependencyId);
      const variant = dependency?.editionTargets?.[game.edition];
      if (!dependency || !variant) throw new Error(`No reviewed ${game.edition} release is configured for a required dependency.`);
      const dependencyPath = path.join(detectedGame.folder, variant.targetPath);
      let presentHash = null;
      try {
        const stat = await fs.lstat(dependencyPath);
        if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`The existing dependency path is not a regular file: ${variant.targetPath}`);
        presentHash = await hashFile(dependencyPath);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (presentHash && variant.acceptedHashes.some(hash => hash.toLowerCase() === presentHash.toLowerCase())) continue;
      if (presentHash) {
        throw new Error(`A different ${dependency.title} file already exists at ${variant.targetPath}. It was preserved; verify it or remove it before installing this mod.`);
      }

      const dependencyArchive = path.join(downloadsPath, `${dependency.id}-${dependency.archiveSha256}.zip`);
      let archiveVerified = false;
      try { archiveVerified = (await hashFile(dependencyArchive)).toLowerCase() === dependency.archiveSha256.toLowerCase(); }
      catch { archiveVerified = false; }
      if (!archiveVerified) {
        await fs.rm(dependencyArchive, { force: true }).catch(() => {});
        status = { text: `Downloading official dependency: ${dependency.title}…`, kind: 'busy' };
        await broadcastSnapshot();
        const fetchArchive = dependency.sourceReferrer ? (url, options) => net.fetch(url, {
          ...options,
          referrer: dependency.sourceReferrer,
          headers: { ...options.headers, Referer: dependency.sourceReferrer, Accept: 'application/zip, application/octet-stream, */*' }
        }) : undefined;
        try {
          await downloadVerifiedDependency(dependency, dependencyArchive, { fetchArchive });
        } catch (error) {
          throw new Error('Could not get ' + dependency.title + '. ' +
            (error instanceof TypeError ? 'Check your connection and retry the install.' : error.message), { cause: error });
        }
      }
      const dependencyFiles = await extractMappedFiles(dependencyArchive, [{
        archivePath: dependency.archivePath,
        targetPath: variant.targetPath,
        sha256: dependency.payloadSha256
      }], path.join(workDirectory, 'dependency'));
      installFiles.push(...dependencyFiles);
    }

    const modFiles = await extractMappedFiles(pending.path, mod.payload, path.join(workDirectory, 'mod'));
    installFiles.push(...modFiles);
    status = { text: 'Installing the verified release…', kind: 'busy' };
    await broadcastSnapshot();
    const record = await installFilesTransactional({
      gameDirectory: detectedGame.folder,
      installId: `${mod.id}-${randomUUID()}`,
      title: `${mod.title} ${mod.version}`,
      modId: mod.id,
      edition: game.edition,
      version: game.version,
      files: installFiles,
      manifestPath,
      journalPath
    });
    if (pending === preferences.pendingArchive) {
      preferences.pendingArchive = null;
      await savePreferences();
    }
    clearModDropGameState();
    status = { text: `${mod.title} ${mod.version} installed.`, kind: 'success' };
    await broadcastSnapshot();
    return record;
  } catch (error) {
    status = { text: error.message, kind: 'error' };
    await broadcastSnapshot();
    throw error;
  } finally {
    if (!locked) busy = false;
    if (workDirectory) await fs.rm(workDirectory, { recursive: true, force: true }).catch(() => {});
    await broadcastSnapshot();
  }
}

function hiddenDownloadWindow() {
  if (downloadWindow && !downloadWindow.isDestroyed()) return downloadWindow;
  downloadWindow = new BrowserWindow({
    show: false,
    skipTaskbar: true,
    webPreferences: {
      partition: DOWNLOAD_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      disableDialogs: true,
      sandbox: true
    }
  });
  const contents = downloadWindow.webContents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', event => {
    if (!activeDownload?.asset || archiveUrl(event.url) !== activeDownload.asset) event.preventDefault();
  });
  contents.on('will-redirect', (event, _url, _sameDocument, mainFrame) => {
    if (!(event.isMainFrame ?? mainFrame)) return;
    const url = event.url || _url;
    if (originOf(url) !== SITE && !archiveUrl(url)) event.preventDefault();
  });
  return downloadWindow;
}

function originOf(value) {
  try { return new URL(value).origin; } catch { return null; }
}

async function openModDetails(value) {
  const pageUrl = modPageUrl(value);
  if (!pageUrl) throw new Error('Choose a mod from the search results.');
  const reviewed = findModByPage(catalog, pageUrl);
  selectedModId = reviewed?.id || null;
  broadcastSnapshot().catch(() => {});
  const details = readMod(await fetchPage(fetch, pageUrl), pageUrl);
  const release = details.releases.find(item => item.downloadPage === reviewed?.downloadPageUrl);
  if (release) release.reviewedBuilds = reviewed.supportedBuilds;
  detailsCache.set(pageUrl, details);
  if (detailsCache.size > 32) detailsCache.delete(detailsCache.keys().next().value);
  return details;
}

function getRelease(pageUrl, downloadPage) {
  const details = detailsCache.get(pageUrl);
  const release = details?.releases.find(item => item.downloadPage === downloadPage);
  if (!release) throw new Error('Open the mod details again to choose a release.');
  const mod = findModByPage(catalog, pageUrl);
  return { details, release, reviewed: mod?.downloadPageUrl === downloadPage ? mod : null };
}

async function installOffer(pageUrl, downloadPage, id) {
  const job = downloadJobs.get(id);
  const known = job?.pageUrl === pageUrl && job?.downloadPage === downloadPage ? job.metadata : null;
  const reviewedMod = known ? findModByPage(catalog, pageUrl) : null;
  const { details, release, reviewed } = known
    ? { details: known, release: known.release, reviewed: reviewedMod?.downloadPageUrl === downloadPage ? reviewedMod : null }
    : getRelease(pageUrl, downloadPage);
  const { snapshot, game } = await selectedGame();
  const fit = releaseFit(details, release, game, reviewed);
  const files = reviewed && game ? await catalogFilePlan(catalog, reviewed, game, snapshot.folder) : [];
  return { fit, files, folder: snapshot.folder, edition: game?.edition, build: game?.version };
}

function selectedDownload(id) {
  const job = downloadJobs.get(id);
  if (job?.state !== 'ready' || !job.filePath) throw new Error('Download a mod archive before reviewing the install.');
  return job;
}

async function makeInstallReview(job) {
  const physicalDownloads = await fs.realpath(downloadsPath);
  const expectedRoot = path.join(physicalDownloads, 'Mod archives', job.id);
  const realFile = await fs.realpath(job.filePath).catch(async error => {
    if (error.code !== 'ENOENT') throw error;
    job.state = 'failed';
    job.message = 'The archive is missing. Retry the download.';
    publishJobs();
    await saveJobs();
    throw new Error(job.message);
  });
  if (!realFile.toLowerCase().startsWith(expectedRoot.toLowerCase() + path.sep) ||
      realFile.toLowerCase() !== path.join(physicalDownloads, path.relative(downloadsPath, job.filePath)).toLowerCase()) {
    throw new Error('The archive no longer points to its original download folder.');
  }
  const archive = await readArchive(job.filePath);
  const digest = await hashFile(archive.path);
  const { snapshot, game } = await selectedGame();
  if (!game) throw new Error('Choose a GTA V installation to preview this package.');
  const folder = await fs.realpath(snapshot.folder);
  const targetKey = JSON.stringify([folder, game.edition, game.version]);
  const mod = catalog.mods.find(item => item.id === job.modId);
  if (mod && digest.toLowerCase() !== mod.archiveSha256.toLowerCase()) {
    job.state = 'failed';
    job.message = 'The file hash differs from the reviewed release. Retry the download.';
    publishJobs();
    await saveJobs();
    throw new Error(job.message);
  }
  const base = { folder, edition: game.edition, build: game.version, targetKey, digest };
  if (compatibleRelease(mod, game.edition, game.version)) {
    const files = await catalogFilePlan(catalog, mod, game, folder);
    const existing = (await listInstallations(manifestPath)).find(record =>
      record.gameDirectory.toLowerCase() === folder.toLowerCase() && (record.modId === mod.id || record.id.startsWith(mod.id + '-')));
    const ready = !existing && !files.some(file => file.state === 'conflict');
    const warning = existing?.disabled ? 'Enable or remove the disabled copy in Installed first.'
      : existing ? 'This release is already tracked in Installed.' : '';
    return { ...base, mode: 'catalog', ready, files, warning };
  }
  const target = await modDropTarget(true);
  if (target.folder !== folder || target.edition !== game.edition || target.version !== game.version) {
    throw new Error('The game changed during preview. Review the archive again.');
  }
  const preview = await previewModDrop(target, archive, digest, 'auto');
  let warning = mod ? 'The catalog review covers other game builds. Review this package’s ModDrop V plan.' : '';
  let ready = preview.ready;
  if (ready) {
    try { await checkModDropOverlap(target, preview); }
    catch (error) { ready = false; warning = error.message; }
  }
  return { ...base, mode: 'moddrop', ready, warning, text: preview.text, target, archive };
}

function reviewSignature(review) {
  return JSON.stringify([review.mode, review.targetKey, review.target?.key, review.digest,
    review.mode === 'catalog' ? review.files : comparablePlan(review.text)]);
}

function showInstallReview(review) {
  const { folder, edition, build, mode, ready, files, warning, text } = review;
  return { folder, edition, build, mode, ready, files, warning, text, notes: text ? summarizeModDropPlan(text) : [] };
}

async function guidedInstallAction(id, apply) {
  checkIdle();
  const job = selectedDownload(id);
  const approved = installReviews.get(id);
  if (apply && !approved?.ready) throw new Error('Review the downloaded package before installing it.');
  busy = true;
  modDrop.operation = apply ? 'installing' : 'previewing';
  try {
    const review = await makeInstallReview(job);
    installReviews.set(id, review);
    if (!apply) return showInstallReview(review);
    if (!review.ready || reviewSignature(review) !== reviewSignature(approved)) {
      return { ...showInstallReview(review), warning: 'The game, package, or file plan changed. Review the plan again.' };
    }
    await assertGameStopped(review.folder);
    if (review.mode === 'catalog') {
      await installPendingArchive({ path: job.filePath, modId: job.modId }, { locked: true, targetKey: review.targetKey });
    } else {
      const result = await runModDrop(review.target.executable,
        installArgs(review.folder, review.archive.path, review.edition, 'auto', false), { timeout: 300_000 });
      modDrop.result = { title: 'ModDrop V install output', text: result.text };
      modDrop.history = await readModDropHistory(review.target).catch(() => null);
      if (result.code !== 0) throw new Error(result.text || 'ModDrop V could not finish the install.');
    }
    installReviews.delete(id);
    job.state = 'installed';
    job.message = 'Installed for ' + (review.edition === 'enhanced' ? 'Enhanced' : 'Legacy') + ' ' + review.build + '.';
    await saveJobs();
    setStatus(job.title + ' installed.', 'success');
    publishJobs();
    return { installed: true, ready: false, warning: job.message };
  } finally {
    busy = false;
    modDrop.operation = null;
    broadcastSnapshot().catch(() => {});
  }
}

function finishDownload(request, state, message) {
  if (activeDownload !== request) return;
  clearTimeout(request.startTimer);
  activeDownload = null;
  downloading = false;
  request.job.state = state;
  request.job.message = message;
  publishDownload(state, { message });
  publishJobs();
  const kind = state === 'failed' || state === 'install-failed' ? 'error' : state === 'cancelled' ? 'quiet' : 'success';
  if (!busy) setStatus(message, kind);
  saveJobs().catch(error => setStatus('Could not save the download history. ' + error.message, 'error'));
  queueMicrotask(pumpDownloads);
}

async function downloadRelease(pageUrl, downloadPage) {
  if (updateState.state === 'opening') throw new Error('The app is starting its update installer.');
  const { details, release } = getRelease(pageUrl, downloadPage);
  const existing = [...downloadJobs.values()].find(job => job.downloadPage === downloadPage && job.pageUrl === pageUrl &&
    ['queued', 'preparing', 'downloading', 'ready'].includes(job.state));
  if (existing) return existing.id;
  if ([...downloadJobs.values()].filter(job => ['queued', 'preparing', 'downloading'].includes(job.state)).length >= 24) {
    throw new Error('The queue already has 24 active downloads.');
  }
  const metadata = {
    pageUrl, title: details.title, category: details.category, author: details.author, image: details.image,
    compatibility: details.compatibility, release
  };
  const job = { id: randomUUID(), pageUrl, downloadPage, title: details.title, version: release.version, metadata, state: 'queued' };
  downloadJobs.set(job.id, job);
  try { await saveJobs(); }
  catch (error) {
    downloadJobs.delete(job.id);
    throw error;
  }
  publishJobs();
  pumpDownloads();
  return job.id;
}

function pumpDownloads() {
  if (activeDownload || !mainWindow || mainWindow.isDestroyed()) return;
  const job = [...downloadJobs.values()].find(item => item.state === 'queued');
  if (job) startDownload(job);
}

async function startDownload(job) {
  const { pageUrl, downloadPage } = job;
  const request = { pageUrl, downloadPage, job };
  activeDownload = request;
  downloading = true;
  job.state = 'preparing';
  publishDownload('preparing', { jobId: job.id, title: job.title, filename: null, received: 0, total: 0, percent: null, message: '' });
  publishJobs();
  if (!busy) setStatus('Preparing the download…', 'busy');

  try {
    await saveJobs();
    if (activeDownload !== request) return;
    const window = hiddenDownloadWindow();
    const contents = window.webContents;
    request.contents = contents;
    request.startTimer = setTimeout(() => {
      finishDownload(request, 'failed', 'The download did not start. Try again.');
      if (!window.isDestroyed()) window.destroy();
    }, 30_000);
    await contents.loadURL(downloadPage, { httpReferrer: pageUrl });
    if (activeDownload !== request) return;
    if (contents.getURL() !== downloadPage) throw new Error('This release is unavailable for in-app download.');
    request.asset = archiveUrl(await contents.executeJavaScript("document.querySelector('a.btn-download')?.href || ''"));
    if (activeDownload !== request) return;
    if (!request.asset) throw new Error('This release has no file hosted by GTA5-Mods.');
    const clicked = await contents.executeJavaScript("(" + function clickDownload(url) {
      const link = [...document.querySelectorAll('a.btn-download')].find(item => item.href === url);
      if (!link) return false;
      link.target = '_self';
      link.click();
      return true;
    }.toString() + ")(" + JSON.stringify(request.asset) + ")", true);
    if (!clicked) throw new Error('The download link changed. Open the mod and try again.');
  } catch (error) {
    if (request.started || activeDownload !== request) return;
    const loadError = /ERR_[A-Z_]+|loading 'https:/i.test(error.message);
    finishDownload(request, 'failed', loadError ? 'Could not reach the download. Try again.' : error.message);
  }
}

function handleSiteDownload(event, item, sourceWebContents) {
  const request = activeDownload;
  const urls = item.getURLChain();
  if (!request?.asset || request.started || sourceWebContents !== request.contents ||
      !urls.length || archiveUrl(urls[0]) !== request.asset || urls.some(url => !archiveUrl(url))) {
    event.preventDefault();
    return;
  }
  request.started = true;
  request.item = item;
  clearTimeout(request.startTimer);
  const mod = findModByDownload(catalog, item.getURL());
  const exactRelease = mod && mod.pageUrl === request.pageUrl && mod.downloadPageUrl === request.downloadPage;
  const filename = sanitizeFileName(item.getFilename());
  const supportedArchive = isModDropArchive(filename);
  const parent = path.join(downloadsPath, 'Mod archives');
  const folder = path.join(parent, request.job.id, randomUUID());
  const target = path.join(folder, filename);
  try {
    const physical = realpathSync(downloadsPath);
    mkdirSync(parent, { recursive: true });
    if (realpathSync(parent).toLowerCase() !== path.join(physical, 'Mod archives').toLowerCase()) {
      throw new Error('The archive folder is redirected.');
    }
    const jobFolder = path.dirname(folder);
    mkdirSync(jobFolder, { recursive: true });
    if (realpathSync(jobFolder).toLowerCase() !== path.join(physical, 'Mod archives', request.job.id).toLowerCase()) {
      throw new Error('The download destination is redirected.');
    }
    mkdirSync(folder, { recursive: true });
    item.setSavePath(target);
  } catch (error) {
    event.preventDefault();
    finishDownload(request, 'failed', 'Could not prepare the download folder. ' + error.message);
    return;
  }

  const bytes = complete => downloadBytes(item.getReceivedBytes(), item.getTotalBytes(), complete);
  Object.assign(request.job, { state: 'downloading', filename, ...bytes(false) });
  publishJobs();
  publishDownload('downloading', { filename, ...bytes(false) });
  item.on('updated', (_event, state) => {
    const next = state === 'interrupted' ? 'interrupted' : item.isPaused() ? 'paused' : 'downloading';
    const progress = bytes(false);
    Object.assign(request.job, progress);
    publishDownload(next, progress);
  });
  item.once('done', async (_event, state) => {
    if (state !== 'completed') {
      const message = state === 'cancelled' ? 'Download cancelled.' : 'The download was interrupted. Try again.';
      finishDownload(request, state === 'cancelled' ? 'cancelled' : 'failed', message);
      return;
    }

    Object.assign(request.job, bytes(true), { filePath: target, modId: exactRelease ? mod.id : null });
    publishDownload('downloaded', bytes(true));
    finishDownload(request, supportedArchive ? 'ready' : 'saved',
      supportedArchive ? 'Package downloaded. Review the install plan.' : 'File is in Saved downloads.');
  });
}


function sanitizeFileName(value) {
  const clean = String(value || 'download').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '') || 'download';
  const name = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(clean) ? `_${clean}` : clean;
  if (name.length <= 120) return name;
  const extension = path.extname(name).slice(0, 12);
  return name.slice(0, 120 - extension.length) + extension;
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1080,
    minHeight: 700,
    backgroundColor: '#101014',
    title: 'GTA V Mod Manager',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadFile(path.join(__dirname, 'index.html'));

  mainWindow.on('close', event => {
    if (cleaning || modDrop.operation === 'installing' || modDrop.operation === 'undoing') {
      event.preventDefault();
      setStatus('Wait for the app to finish changing the game files.', 'busy');
    }
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
    if (downloadWindow && !downloadWindow.isDestroyed()) downloadWindow.destroy();
    downloadWindow = null;
  });
}

ipcMain.handle('app:get-snapshot', () => buildSnapshot());
ipcMain.handle('app:get-update', () => updateState);

function publishUpdate(state, fields = {}) {
  updateState = { state, supported: canUpdate, version: offeredUpdate?.version, ...fields };
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app:update', updateState);
  return updateState;
}

async function refreshUpdate(quiet = false) {
  if (!canUpdate || ['checking', 'downloading', 'opening'].includes(updateState.state)) return updateState;
  publishUpdate('checking');
  try {
    offeredUpdate = await checkAppUpdate(app.getVersion());
    return publishUpdate(offeredUpdate ? 'available' : 'current');
  } catch (error) {
    return publishUpdate(quiet ? 'idle' : 'check-failed', { message: error.message });
  }
}

ipcMain.handle('app:check-update', () => refreshUpdate());
ipcMain.handle('app:apply-update', async () => {
  if (!canUpdate || !offeredUpdate || !['available', 'failed', 'ready'].includes(updateState.state)) return updateState;
  publishUpdate('downloading', { percent: 0 });
  try {
    const setup = await downloadAppUpdate(offeredUpdate, userData, percent => {
      if (percent !== updateState.percent) publishUpdate('downloading', { percent });
    });
    if (busy || downloading || [...downloadJobs.values()].some(job => job.state === 'queued')) {
      return publishUpdate('ready', { message: 'Finish the current mod operation, then install the update.' });
    }
    // Keep game and archive changes blocked while Windows starts the installer.
    busy = true;
    publishUpdate('opening');
    let error;
    try { error = await shell.openPath(setup); }
    finally { busy = false; }
    if (error) throw new Error('Windows could not open the update installer. ' + error);
    app.quit();
    return updateState;
  } catch (error) {
    return publishUpdate('failed', { message: error.message });
  }
});
ipcMain.handle('app:list-mods', async (_event, options) => {
  const category = Object.hasOwn(CATEGORIES, options?.category) ? options.category : 'all';
  const page = Number.isSafeInteger(options?.page) && options.page > 0 ? options.page : 1;
  const edition = ['enhanced', 'legacy', 'both', 'unlisted'].includes(options?.edition) ? options.edition : 'all';
  const query = { category, sort: options?.sort, query: typeof options?.query === 'string' ? options.query.trim().slice(0, 120) : '' };
  const key = listingUrl(query) + '|' + edition;
  if (activeListing?.key !== key) {
    activeListing?.controller.abort();
    const controller = new AbortController();
    async function readSource(sourcePage) {
      const request = { ...query, page: sourcePage };
      const html = await fetchPage(fetch, listingUrl(request), request, controller.signal);
      const listing = readListing(html, category, sourcePage);
      listing.entries = listing.entries.map(entry => {
        const cached = detailsCache.get(entry.pageUrl)?.compatibility.editions || [];
        const reviewed = findModByPage(catalog, entry.pageUrl);
        const known = reviewed && reviewed.version === entry.version ? Object.keys(reviewed.supportedBuilds) : [];
        return { ...entry, editions: [...new Set([...entry.editions, ...cached, ...known])] };
      });
      return listing;
    }
    activeListing = { key, controller, readSource, filtered: new FilteredListing(edition, readSource, controller.signal) };
  }
  return edition === 'all' ? activeListing.readSource(page) : activeListing.filtered.page(page);
});
ipcMain.handle('app:mod-details', (_event, pageUrl) => openModDetails(pageUrl));
ipcMain.handle('app:download-release', (_event, pageUrl, downloadPage) => downloadRelease(pageUrl, downloadPage));
ipcMain.handle('app:install-offer', (_event, pageUrl, downloadPage, id) => installOffer(pageUrl, downloadPage, id));
ipcMain.handle('app:review-download', (_event, id) => guidedInstallAction(id, false));
ipcMain.handle('app:install-download', (_event, id) => guidedInstallAction(id, true));
ipcMain.handle('app:download-details', (_event, id) => {
  const job = selectedDownload(id);
  const { release, ...details } = job.metadata;
  return { ...details, description: '', releases: [release] };
});
ipcMain.handle('app:cancel-download', async (_event, id) => {
  const job = downloadJobs.get(id);
  if (!job) throw new Error('This download is unavailable.');
  if (job.state === 'queued') {
    job.state = 'cancelled';
    job.message = 'Removed from the queue.';
    publishJobs();
    await saveJobs();
    return;
  }
  const request = activeDownload;
  if (request?.job !== job) return;
  if (request.item) {
    if (['progressing', 'interrupted'].includes(request.item.getState())) request.item.cancel();
    return;
  }
  if (downloadWindow && !downloadWindow.isDestroyed()) downloadWindow.destroy();
  finishDownload(request, 'cancelled', 'Download cancelled.');
});
ipcMain.handle('app:retry-download', async (_event, id) => {
  if (updateState.state === 'opening') throw new Error('The app is starting its update installer.');
  const job = downloadJobs.get(id);
  if (!job || !['failed', 'cancelled'].includes(job.state)) throw new Error('This download is already queued or completed.');
  Object.assign(job, { state: 'queued', filename: null, received: 0, total: 0, percent: null, message: '' });
  downloadJobs.delete(id);
  downloadJobs.set(id, job);
  await saveJobs();
  publishJobs();
  pumpDownloads();
});
async function changeGameFolder(folder) {
  checkIdle();
  const detected = await detectGameFolder(folder);
  const selected = detected.candidates.length ? await fs.realpath(folder) : path.resolve(folder);
  checkIdle();
  const previous = preferences.gameDirectory;
  preferences.gameDirectory = selected;
  if (detected.candidates.length) {
    preferences.selectedEdition = detected.candidates[0].edition;
    const known = preferences.knownGameFolders || [];
    preferences.knownGameFolders = [...new Set([...known, previous, selected])];
  }
  clearModDropGameState();
  await savePreferences();
  setStatus(detected.candidates.length ? 'GTA V folder detected.' : 'That folder does not contain GTA5.exe or GTA5_Enhanced.exe.', detected.candidates.length ? 'success' : 'error');
  return buildSnapshot();
}

ipcMain.handle('app:pick-game-folder', async () => {
  checkIdle();
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose your GTA V installation folder',
    defaultPath: preferences.gameDirectory || DEFAULT_ENHANCED_PATH,
    properties: ['openDirectory']
  });
  if (result.canceled || !result.filePaths[0]) return buildSnapshot();
  return changeGameFolder(result.filePaths[0]);
});
ipcMain.handle('app:select-game-folder', async (_event, folder) => {
  checkIdle();
  const choices = await findGameFolders(preferences.gameDirectory, preferences.knownGameFolders || []);
  if (!choices.some(choice => choice.folder === folder)) throw new Error('Choose a GTA V installation from the library.');
  return changeGameFolder(folder);
});

function cleanupBackup(folder) {
  return preferences.cleanupBackups?.[folder.toLowerCase()] || null;
}

ipcMain.handle('app:scan-library', async () => {
  const folder = preferences.gameDirectory;
  const folders = await findGameFolders(folder, preferences.knownGameFolders || []);
  const root = await fs.realpath(folder).catch(() => null);
  const current = folders.find(item => item.folder.toLowerCase() === root?.toLowerCase());
  const scan = current ? await scanGameMods(current.folder) : null;
  let modDropMods = [];
  if (current && modDrop.executable && !busy) {
    const edition = current.editions.includes(preferences.selectedEdition) ? preferences.selectedEdition : current.editions[0];
    const result = await runModDrop(modDrop.executable, ['installed', current.folder, '--edition', edition], { timeout: 12_000 }).catch(() => null);
    if (result?.code === 0) modDropMods = parseInstalledMods(result.text);
  }
  return { folder, folders, mods: scan?.mods || [], modDropMods, count: scan?.items.length || 0, skipped: scan?.skipped || [], backup: current ? cleanupBackup(current.folder) : null };
});

async function forgetCleanedInstalls(folder, names, backup) {
  const moved = new Set(names.map(name => name.toLowerCase()));
  const manifest = await readJson(manifestPath, { version: 1, installations: [] });
  const records = manifest.installations;
  const cleared = records.filter(record => !record.disabled && record.gameDirectory.toLowerCase() === folder.toLowerCase() &&
    record.files.some(file => file.owned && moved.has(file.relativePath.split('/')[0].toLowerCase())));
  if (cleared.length) {
    await writeJsonAtomic(path.join(backup, 'managed.json'), cleared);
    await writeJsonAtomic(manifestPath, { ...manifest, installations: records.filter(record => !cleared.includes(record)) });
  }
}

ipcMain.handle('app:clean-game-folder', async (_event, expectedFolder) => {
  checkIdle();
  if (expectedFolder !== preferences.gameDirectory) throw new Error('The selected game folder changed. Review the library again.');
  busy = true;
  cleaning = true;
  try {
    const plan = await scanGameMods(expectedFolder);
    if (!plan.items.length) {
      status = { text: 'No detected mod files to clean in this folder.', kind: 'quiet' };
    } else {
      await assertGameStopped(plan.root);
      const names = plan.items.slice(0, 10).map(item => item.name).join(', ');
      const more = plan.items.length > 10 ? ' and ' + (plan.items.length - 10) + ' more' : '';
      const missed = plan.skipped.length ? '\n\nLinked mod paths will stay in place: ' + plan.skipped.join(', ') + '.' : '';
      const confirmation = await dialog.showMessageBox(mainWindow, {
        type: 'warning',
        title: 'Clean GTA V game folder',
        message: 'Move detected mods out of this GTA V installation?',
        detail: plan.root + '\n\n' + names + more + '\n\nThese mods, their settings, and their loaders will stop working. The app will move them to a backup beside the game. Use your launcher’s file verification to restore any edited original game files.' + missed,
        buttons: ['Move mods to backup', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        noLink: true
      });
      if (confirmation.response === 0) {
        await assertGameStopped(plan.root);
        setStatus('Moving detected mods to a backup…', 'busy');
        const result = await backUpGameMods(plan, (names, backup) => forgetCleanedInstalls(plan.root, names, backup));
        preferences.cleanupBackups = { ...preferences.cleanupBackups, [plan.root.toLowerCase()]: result.backup };
        clearModDropGameState();
        status = { text: 'Moved ' + result.moved + ' mod items to backup. Use launcher verification to restore edited game files.', kind: 'success' };
        try { await savePreferences(); }
        catch { status = { text: 'Mods moved. Backup is at ' + result.backup, kind: 'quiet' }; }
      } else {
        status = { text: 'Cleanup cancelled.', kind: 'quiet' };
      }
    }
  } catch (error) {
    status = { text: error.message, kind: 'error' };
  } finally {
    cleaning = false;
    busy = false;
  }
  return broadcastSnapshot();
});

async function confirmGameChange(title, message, detail, action) {
  const result = await dialog.showMessageBox(mainWindow, {
    type: 'warning', title, message, detail, buttons: [action, 'Cancel'], defaultId: 1, cancelId: 1, noLink: true
  });
  return result.response === 0;
}

async function runFolderAction(expectedFolder, action) {
  checkIdle();
  if (expectedFolder !== preferences.gameDirectory) throw new Error('The selected game folder changed. Refresh Installed.');
  busy = true;
  cleaning = true;
  try {
    const folder = await fs.realpath(expectedFolder);
    await assertGameStopped(folder);
    status = await action(folder);
  } catch (error) {
    status = { text: error.message, kind: 'error' };
  } finally {
    cleaning = false;
    busy = false;
  }
  return broadcastSnapshot();
}

async function recoverCatalogRecords(plan, moved) {
  const savedPath = path.join(plan.backup, 'managed.json');
  const stat = await fs.lstat(savedPath).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!stat?.isFile()) return;
  const saved = await readJson(savedPath, []);
  const manifest = await readJson(manifestPath, { version: 1, installations: [] });
  const restored = new Set(moved.map(name => name.toLowerCase()));
  let changed = false;
  for (const record of saved) {
    if (record.gameDirectory.toLowerCase() !== plan.root.toLowerCase() ||
        manifest.installations.some(item => item.id === record.id) || !modForRecord(catalog, record) ||
        !record.files.some(file => file.owned && restored.has(file.relativePath.split('/')[0].toLowerCase()))) continue;
    const verified = await Promise.all(record.files.map(async file => {
      const target = path.join(plan.root, ...validateTargetPath(file.relativePath));
      try {
        const stat = await fs.lstat(target);
        return stat.isFile() && (await fs.realpath(target)).toLowerCase() === target.toLowerCase() &&
          await hashFile(target) === file.sha256.toLowerCase();
      } catch { return false; }
    }));
    if (verified.every(Boolean)) {
      manifest.installations.push(record);
      changed = true;
    }
  }
  if (changed) await writeJsonAtomic(manifestPath, manifest);
}

ipcMain.handle('app:restore-cleanup', (_event, expectedFolder) => runFolderAction(expectedFolder, async folder => {
  const plan = await planCleanupRestore(folder, cleanupBackup(folder));
  if (!plan.items.length) return { text: plan.conflicts.length ? 'Existing paths kept all backup files in place.' : 'All files from this backup are already restored.', kind: 'quiet' };
  const detail = [plan.root, 'Restore ' + plan.items.length + ' item(s) from ' + plan.backup];
  if (plan.conflicts.length) detail.push('Items already in the game folder stay in place: ' + plan.conflicts.join(', '));
  if (!await confirmGameChange('Restore last cleanup', 'Restore the backed-up mods?', detail.join('\n\n'), 'Restore files')) {
    return { text: 'Restore cancelled.', kind: 'quiet' };
  }
  await assertGameStopped(folder);
  const count = await restoreCleanup(plan, names => recoverCatalogRecords(plan, names));
  clearModDropGameState();
  return { text: 'Restored ' + count + ' item(s).' + (plan.conflicts.length ? ' Existing paths were skipped.' : ''), kind: 'success' };
}));

ipcMain.handle('app:change-catalog-mod', (_event, folder, id, action) => runFolderAction(folder, async root => {
  const options = { folder: root, id, action, catalog, manifestPath };
  const plan = await planManagedChange(options);
  if (action === 'enable') {
    const { game } = await selectedGame();
    if (!compatibleRelease(plan.mod, game?.edition, game?.version)) {
      throw new Error('Choose the edition and build this catalog release was reviewed for before enabling it.');
    }
  }
  const verb = action[0].toUpperCase() + action.slice(1);
  if (!await confirmGameChange(verb + ' mod', verb + ' ' + plan.record.title + '?', root +
    '\n\n' + (action === 'enable' ? 'Restore files from the saved copy.' : 'Move the mod’s files to backup.'), verb + ' mod')) {
    return { text: verb + ' cancelled.', kind: 'quiet' };
  }
  await assertGameStopped(root);
  if (action === 'enable') {
    const { game } = await selectedGame();
    if (!compatibleRelease(plan.mod, game?.edition, game?.version)) throw new Error('The selected game build changed. Review the mod again.');
  }
  const backup = await applyManagedChange(options, plan);
  clearModDropGameState();
  return { text: verb + ' completed for ' + plan.record.title + '.' + (backup ? ' Backup: ' + backup : ''), kind: 'success' };
}));

ipcMain.handle('app:change-moddrop-mod', (_event, folder, id, action) => runFolderAction(folder, async root => {
  if (!['enable', 'disable', 'remove'].includes(action)) throw new Error('Unknown ModDrop V action.');
  const target = await modDropTarget();
  const history = await readModDropHistory(target);
  const item = parseInstalledMods(history.installed).find(mod => mod.id === id);
  if (!item) throw new Error('Refresh Installed to choose a ModDrop V mod.');
  const verb = action[0].toUpperCase() + action.slice(1);
  if (!await confirmGameChange(verb + ' ModDrop V mod', verb + ' ' + item.title + '?', root, verb + ' mod')) {
    return { text: verb + ' cancelled.', kind: 'quiet' };
  }
  await assertGameStopped(root);
  const fresh = await readModDropHistory(target);
  if (fresh.installed !== history.installed) throw new Error('ModDrop V’s library changed. Review the action again.');
  const args = action === 'remove' ? ['remove', root, id] : ['switch', root, id, action === 'enable' ? 'on' : 'off'];
  const result = await runModDrop(target.executable, args, { timeout: 300_000 });
  if (result.code !== 0) throw new Error(result.text || 'ModDrop V could not change this mod.');
  clearModDropReview();
  modDrop.history = await readModDropHistory(target).catch(() => null);
  return { text: verb + ' completed for ' + item.title + '.', kind: 'success' };
}));

async function profileContext() {
  const { snapshot, game } = await selectedGame();
  if (!game) throw new Error('Choose a GTA V installation first.');
  const folder = await fs.realpath(snapshot.folder);
  const key = folder.toLowerCase() + '|' + game.edition;
  const records = (await listInstallations(manifestPath)).filter(record =>
    record.gameDirectory.toLowerCase() === folder.toLowerCase() && record.edition === game.edition && modForRecord(catalog, record));
  return { folder, key, game, records, profiles: preferences.profiles?.[key] || [] };
}

async function engineProfiles(target) {
  const result = await runModDrop(target.executable, ['profile', target.folder, 'list'], { timeout: 15_000 });
  if (result.code !== 0) throw new Error(result.text || 'Could not list ModDrop V profiles.');
  return parseProfiles(result.text);
}

ipcMain.handle('app:list-profiles', async () => {
  const context = await profileContext();
  const owned = context.profiles.map(profile => ({ id: profile.id, name: profile.name }));
  if (!modDrop.executable) return owned;
  const external = await modDropTarget().then(engineProfiles).catch(() => []);
  return owned.concat(external.filter(profile => !context.profiles.some(item => item.engineName === profile.name))
    .map(profile => ({ id: 'engine:' + profile.name, name: profile.name + ' · ModDrop V', active: profile.active })));
});

ipcMain.handle('app:save-profile', (_event, folder, label) => runFolderAction(folder, async root => {
  const name = typeof label === 'string' ? label.trim().normalize('NFC') : '';
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._'-]{0,31}$/u.test(name) || /[. ]$/.test(name) || name.startsWith(PROFILE_PREFIX)) {
    throw new Error('Enter a profile name of up to 32 letters, numbers, spaces, or simple punctuation.');
  }
  const { key, records, profiles } = await profileContext();
  const previous = profiles.find(profile => profile.name.toLowerCase() === name.toLowerCase());
  if (previous && !await confirmGameChange('Replace profile', 'Save over ' + previous.name + '?', root, 'Replace profile')) {
    return { text: 'Profile save cancelled.', kind: 'quiet' };
  }
  const profile = { id: previous?.id || randomUUID(), name, catalogIds: records.filter(record => !record.disabled).map(record => record.id) };
  if (modDrop.executable) {
    const target = await modDropTarget();
    profile.engineName = previous?.engineName || PROFILE_PREFIX + name;
    const result = await runModDrop(target.executable, ['profile', root, 'save', profile.engineName], { timeout: 30_000 });
    if (result.code !== 0) throw new Error(result.text || 'Could not save the ModDrop V profile.');
  }
  preferences.profiles = { ...preferences.profiles, [key]: [...profiles.filter(item => item !== previous), profile] };
  await savePreferences();
  return { text: 'Saved profile ' + name + '.', kind: 'success' };
}));

async function catalogPayloads(context) {
  const manifest = await listInstallations(manifestPath);
  const files = manifest.filter(record => !record.disabled && record.gameDirectory.toLowerCase() === context.folder.toLowerCase())
    .flatMap(record => record.files).filter(file => file.owned);
  return Promise.all(files.map(async file => {
    const absolute = path.join(context.folder, ...validateTargetPath(file.relativePath));
    try {
      const stat = await fs.lstat(absolute);
      const digest = stat.isFile() && (await fs.realpath(absolute)).toLowerCase() === absolute.toLowerCase()
        ? await hashFile(absolute) : null;
      return [file.relativePath, digest];
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return [file.relativePath, null];
    }
  }));
}

async function switchEngineProfile(target, action, name, context) {
  await assertGameStopped(target.folder);
  const files = await catalogPayloads(context);
  const before = await readModDropHistory(target);
  const args = ['profile', target.folder, action];
  if (name) args.push(name);
  const result = await runModDrop(target.executable, args, { timeout: 300_000 });
  const after = await readModDropHistory(target);
  const changed = JSON.stringify(files) !== JSON.stringify(await catalogPayloads(context));
  if (result.code !== 0 || changed) {
    if (before.changes !== after.changes && after.latest) {
      const rollback = await runModDrop(target.executable, ['undo', target.folder, '1'], { timeout: 300_000 });
      if (rollback.code !== 0) throw new Error('A profile change was interrupted. Review ModDrop V history.');
    }
    if (changed) throw new Error('The ModDrop V profile overlaps files owned by a catalog install.');
    throw new Error(result.text || 'ModDrop V could not apply the profile.');
  }
  modDrop.history = after;
}

ipcMain.handle('app:apply-profile', (_event, folder, id) => runFolderAction(folder, async root => {
  if (typeof id !== 'string') throw new Error('Choose a saved profile.');
  const context = await profileContext();
  const allOff = id === 'disable-managed';
  const external = id.startsWith('engine:');
  const profile = context.profiles.find(item => item.id === id);
  if (!allOff && !external && !profile) throw new Error('Choose a saved profile.');
  const name = allOff ? 'Disable tracked mods' : external ? id.slice(7) : profile.name;
  const engineName = external ? name : profile?.engineName;
  const target = engineName || (allOff && modDrop.executable) ? await modDropTarget() : null;
  if (engineName && !(await engineProfiles(target)).some(item => item.name === engineName)) {
    throw new Error('The ModDrop V copy of this profile is unavailable.');
  }
  const desired = new Set(profile?.catalogIds || []);
  if ([...desired].some(recordId => !context.records.some(record => record.id === recordId))) {
    throw new Error('This profile includes catalog mods that have been removed. Reinstall them or save a new profile.');
  }
  const changes = [];
  if (!external) {
    for (const record of context.records) {
      const enable = desired.has(record.id);
      if (enable === !record.disabled) continue;
      if (enable && !compatibleRelease(modForRecord(catalog, record), context.game.edition, context.game.version)) {
        throw new Error(record.title + ' needs a build compatibility check before enabling.');
      }
      const options = { folder: root, id: record.id, action: enable ? 'enable' : 'disable', catalog, manifestPath };
      changes.push({ options, plan: await planManagedChange(options) });
    }
  }
  if (!await confirmGameChange('Switch mod profile', name + '?', root + '\n\n' +
    changes.length + ' catalog mod change(s).' + (target ? ' ModDrop V will also apply its saved selection.' : ''), 'Apply profile')) {
    return { text: 'Profile switch cancelled.', kind: 'quiet' };
  }
  await assertGameStopped(root);
  const fresh = await selectedGame();
  if (fresh.game?.version !== context.game.version || fresh.game?.edition !== context.game.edition) {
    throw new Error('The game build changed. Review the profile again.');
  }
  const applied = [];
  try {
    for (const change of changes) {
      await applyManagedChange(change.options, change.plan);
      applied.push(change.options);
    }
    if (target) await switchEngineProfile(target, allOff ? 'none' : 'switch', engineName, context);
  } catch (error) {
    const failures = [];
    for (const change of applied.reverse()) {
      const reverse = { ...change, action: change.action === 'enable' ? 'disable' : 'enable' };
      try { await applyManagedChange(reverse, await planManagedChange(reverse)); }
      catch (failure) { failures.push(failure.message); }
    }
    if (failures.length) throw new Error(error.message + ' Review Installed. ' + failures.join(' '));
    throw error;
  }
  clearModDropReview();
  return { text: allOff ? 'Tracked mods are disabled. Review the file scan for manually added mods.' : 'Applied profile ' + name + '.', kind: 'success' };
}));

ipcMain.handle('app:check-conflicts', async () => {
  const target = await modDropTarget();
  const result = await runModDrop(target.executable, ['conflicts', target.folder], { timeout: 30_000 });
  if (result.code !== 0) throw new Error(result.text || 'Could not read ModDrop V conflicts.');
  return result.text;
});

ipcMain.handle('app:open-cleanup-backup', async () => {
  const backup = cleanupBackup(await fs.realpath(preferences.gameDirectory));
  if (!backup) throw new Error('No cleanup backup for this game folder.');
  const message = await shell.openPath(backup);
  if (message) throw new Error(message);
});

ipcMain.handle('app:open-verify-help', () => shell.openExternal(VERIFY_URL));
ipcMain.handle('app:select-edition', async (_event, edition) => {
  checkIdle();
  if (!['legacy', 'enhanced'].includes(edition)) throw new Error('Unknown GTA V edition.');
  preferences.selectedEdition = edition;
  clearModDropGameState();
  await savePreferences();
  return buildSnapshot();
});
ipcMain.handle('app:retry-install', async () => {
  checkIdle();
  await installPendingArchive();
  return buildSnapshot();
});
ipcMain.handle('app:undo', async () => {
  checkIdle();
  const installations = await listInstallations(manifestPath);
  const current = installations.filter(item => path.resolve(item.gameDirectory).toLowerCase() === path.resolve(preferences.gameDirectory).toLowerCase());
  const latest = current.at(-1);
  if (!latest) throw new Error('There is no managed installation in this game folder.');
  const result = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: 'Undo managed install',
    message: `Undo ${latest.title}?`,
    detail: 'The manager removes only files it installed that still match their verified hashes. Modified files are preserved.',
    buttons: ['Undo install', 'Cancel'],
    cancelId: 1,
    defaultId: 1,
    noLink: true
  });
  if (result.response !== 0) return buildSnapshot();
  checkIdle();
  busy = true;
  try {
    const outcome = await undoLastInstallation({ gameDirectory: preferences.gameDirectory, manifestPath });
    clearModDropGameState();
    const preserved = outcome.preserved.length ? ` Modified files were preserved: ${outcome.preserved.join(', ')}.` : '';
    setStatus(`Undid ${outcome.record.title}.${preserved}`, outcome.preserved.length ? 'quiet' : 'success');
  } finally {
    busy = false;
  }
  return buildSnapshot();
});
ipcMain.handle('app:moddrop-setup', () => runModDropTask('preparing', 'Setting up ModDrop V…', async () => {
  await prepareModDrop();
  clearModDropGameState();
  return { text: 'ModDrop V is ready to preview archives.', kind: 'success' };
}));
ipcMain.handle('app:moddrop-choose-executable', async () => {
  checkIdle();
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose mdvctl.exe in your ModDrop V folder',
    defaultPath: modDrop.executable || path.dirname(process.execPath),
    filters: [{ name: 'ModDrop V command-line tool', extensions: ['exe'] }],
    properties: ['openFile']
  });
  if (result.canceled || !result.filePaths[0]) return buildSnapshot();
  checkIdle();
  const executable = await resolveExecutable(result.filePaths[0]);
  if (!executable) throw new Error('Choose the mdvctl.exe file that came with ModDrop V.');
  modDrop.executable = executable;
  modDrop.verifiedEngine = null;
  clearModDropGameState();
  preferences.modDropExecutable = executable;
  await savePreferences();
  return buildSnapshot();
});
ipcMain.handle('app:moddrop-choose-archive', async () => {
  checkIdle();
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose a mod archive',
    defaultPath: downloadsPath,
    filters: [{ name: 'GTA V mod archives', extensions: ARCHIVE_EXTENSIONS }],
    properties: ['openFile']
  });
  if (result.canceled || !result.filePaths[0]) return buildSnapshot();
  checkIdle();
  await rememberModDropArchive(result.filePaths[0]);
  return buildSnapshot();
});
ipcMain.handle('app:moddrop-kind', async (_event, kind) => {
  checkIdle();
  if (!INSTALL_KINDS.includes(kind)) throw new Error('Choose a supported install type.');
  modDrop.kind = kind;
  clearModDropReview();
  return buildSnapshot();
});
ipcMain.handle('app:moddrop-preview', () => runModDropTask('previewing', 'Building the ModDrop V install plan…', async () => {
  clearModDropReview();
  const archive = await readArchive(modDrop.archive?.path);
  const target = await modDropTarget(true);
  modDrop.preview = await previewModDrop(target, archive, await hashFile(archive.path));
  if (!modDrop.preview.ready) return { text: 'ModDrop V could not prepare this package. Review its output.', kind: 'error' };
  try { await checkModDropOverlap(target, modDrop.preview); }
  catch (error) {
    modDrop.preview.ready = false;
    throw error;
  }
  return { text: 'ModDrop V install plan is ready to review.', kind: 'success' };
}));
ipcMain.handle('app:moddrop-install', () => runModDropTask('installing', 'Rechecking the approved ModDrop V plan…', async () => {
  const reviewed = modDrop.preview;
  if (!reviewed?.ready) throw new Error('Preview the archive before installing it.');
  const target = await modDropTarget();
  const archive = await readArchive(modDrop.archive?.path);
  const digest = await hashFile(archive.path);
  if (reviewed.key !== target.key || reviewed.archive !== archive.path || reviewed.digest !== digest || reviewed.kind !== modDrop.kind) {
    clearModDropReview();
    throw new Error('The archive, game, or installer changed. Preview the package again.');
  }
  await assertGameStopped(target.folder);
  const current = await previewModDrop(target, archive, digest);
  modDrop.preview = current;
  if (!current.ready || comparablePlan(current.text) !== comparablePlan(reviewed.text)) {
    return { text: 'The install plan changed. Review the current output before installing.', kind: 'quiet' };
  }
  await checkModDropOverlap(target, current);
  await assertGameStopped(target.folder);
  clearModDropGameState();
  setStatus('ModDrop V is applying the install plan…', 'busy');
  const result = await runModDrop(target.executable,
    installArgs(target.folder, archive.path, target.edition, modDrop.kind, false));
  modDrop.result = { title: 'ModDrop V install output', text: result.text };
  modDrop.history = await readModDropHistory(target).catch(() => null);
  if (result.code !== 0) return { text: 'ModDrop V could not finish the install. Review its output.', kind: 'error' };
  return { text: `${modDrop.archive.filename} installed with ModDrop V.`, kind: 'success' };
}));
ipcMain.handle('app:moddrop-history', () => runModDropTask('history', 'Reading ModDrop V installs and history…', async () => {
  modDrop.history = await readModDropHistory(await modDropTarget());
  return { text: 'ModDrop V history is ready.', kind: 'quiet' };
}));
ipcMain.handle('app:moddrop-undo', () => runModDropTask('undoing', 'Checking the latest ModDrop V change…', async () => {
  const reviewed = modDrop.history;
  const target = await modDropTarget();
  if (!reviewed?.latest || reviewed.key !== target.key) throw new Error('Load the ModDrop V history to review the latest change.');
  await assertGameStopped(target.folder);
  modDrop.history = await readModDropHistory(target);
  if (modDrop.history.changes !== reviewed.changes) return { text: 'ModDrop V history changed. Review the latest entry.', kind: 'quiet' };
  const confirmation = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: 'Undo ModDrop V change',
    message: 'Undo the latest change shown by ModDrop V?',
    detail: `${reviewed.latest}\n\n${target.folder}`,
    buttons: ['Undo change', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    noLink: true
  });
  if (confirmation.response !== 0) return { text: 'Undo cancelled.', kind: 'quiet' };
  await assertGameStopped(target.folder);
  modDrop.history = await readModDropHistory(target);
  if (modDrop.history.changes !== reviewed.changes) return { text: 'ModDrop V history changed. Review the latest entry.', kind: 'quiet' };
  clearModDropReview();
  setStatus('ModDrop V is undoing its latest change…', 'busy');
  const result = await runModDrop(target.executable, ['undo', target.folder, '1']);
  modDrop.result = { title: 'ModDrop V undo output', text: result.text };
  modDrop.history = await readModDropHistory(target).catch(() => null);
  if (result.code !== 0) return { text: 'ModDrop V could not finish undoing the change. Review its output.', kind: 'error' };
  return { text: 'ModDrop V undid its latest change.', kind: 'success' };
}));

ipcMain.handle('app:check-game-health', () => runModDropTask('checking', 'Checking the game build, loaders, and installed mods…', async () => {
  const { snapshot, game } = await selectedGame();
  if (!game || game.version === 'Unknown build') throw new Error('The GTA V executable must report a game build.');
  const root = await fs.realpath(snapshot.folder);
  const records = (await listInstallations(manifestPath)).filter(item => !item.disabled &&
    item.edition === game.edition && item.gameDirectory.toLowerCase() === root.toLowerCase());
  const alerts = catalogBuildAlerts(records, game);
  for (const record of records) {
    const mod = modForRecord(catalog, record);
    if (!mod) continue;
    const files = await catalogFilePlan(catalog, mod, game, root);
    for (const file of files) {
      if (file.state !== 'present') alerts.push(file.relativePath + (file.state === 'missing' ? ' is missing.' : ' differs from the reviewed file.'));
    }
  }
  const raw = [];
  if (modDrop.executable) {
    const target = await modDropTarget();
    const [setup, check] = await Promise.all([
      runModDrop(target.executable, ['status', root, '--edition', game.edition], { timeout: 30_000 }),
      runModDrop(target.executable, ['check', root, '--quick'], { timeout: 90_000 })
    ]);
    raw.push(setup.text, check.text);
    if (setup.code !== 0) alerts.push('ModDrop V reported game setup warnings. Review the loader and archive details.');
    if (check.code !== 0) alerts.push('ModDrop V reported installed mods that need attention.');
  }
  if (snapshot.buildChanged) {
    const scanned = await scanGameMods(root);
    if (scanned.mods.length) alerts.push('Review the authors’ build notes for independently installed mods.');
  }
  const key = buildKey(snapshot.folder, game.edition);
  const report = { build: game.version, previous: snapshot.buildChanged ? snapshot.previousBuild : null,
    alerts: [...new Set(alerts)], text: raw.filter(Boolean).join('\n\n').slice(0, 10000) };
  preferences.healthReports = { ...preferences.healthReports, [key]: report };
  preferences.observedBuilds = { ...preferences.observedBuilds, [key]: game.version };
  await savePreferences();
  return { text: report.alerts.length ? 'Game check found items that need review.' : 'Game and tracked mod checks finished.', kind: report.alerts.length ? 'quiet' : 'success' };
}));

ipcMain.handle('app:launch-story', async () => {
  checkIdle();
  const { snapshot, game } = await selectedGame();
  if (!game) throw new Error('Choose a valid GTA V folder first.');
  if (!snapshot.launcher) throw new Error('PlayGTAV.exe was not found in the selected folder.');
  const records = (await listInstallations(manifestPath)).filter(item => path.resolve(item.gameDirectory).toLowerCase() === path.resolve(snapshot.folder).toLowerCase());
  const notes = [
    ...(snapshot.buildChanged ? ['GTA V changed from ' + snapshot.previousBuild + ' to ' + game.version + '.'] : []),
    ...catalogBuildAlerts(records, game), ...(snapshot.health?.alerts || [])
  ];
  if (notes.length && !await confirmGameChange('Review game and mods', 'Launch Story Mode with these items to review?',
    [...new Set(notes)].slice(0, 8).join('\n') + '\n\nGame build: ' + game.version, 'Launch Story Mode')) {
    return buildSnapshot();
  }
  checkIdle();
  const selected = await selectedGame();
  if (selected.snapshot.folder !== snapshot.folder || selected.game?.version !== game.version || selected.game?.edition !== game.edition) {
    throw new Error('The game selection changed. Review it again before launching.');
  }
  checkIdle();
  const child = spawn(snapshot.launcher, ['-scofflineonly'], {
    cwd: snapshot.folder,
    detached: true,
    stdio: 'ignore',
    windowsHide: false
  });
  child.on('error', error => setStatus(`Could not start PlayGTAV.exe: ${error.message}`, 'error'));
  child.unref();
  setStatus('Started PlayGTAV.exe in Rockstar Story Mode offline mode.', 'success');
  return buildSnapshot();
});
ipcMain.handle('app:open-support', async () => {
  await shell.openExternal(SUPPORT_URL);
});
ipcMain.handle('app:open-downloads', async () => {
  await fs.mkdir(downloadsPath, { recursive: true });
  const message = await shell.openPath(downloadsPath);
  if (message) throw new Error(message);
});

app.whenReady().then(async () => {
  if (!haveSingleInstanceLock) return;
  app.setAppUserModelId('com.codex.gtav-mod-manager');
  userData = app.getPath('userData');
  preferencesPath = path.join(userData, 'preferences.json');
  manifestPath = path.join(userData, 'installations.json');
  journalPath = path.join(userData, 'install-journal.json');
  downloadsPath = path.join(userData, 'downloads');
  jobsPath = path.join(userData, 'download-jobs.json');
  stagingPath = path.join(userData, 'staging');
  await fs.mkdir(userData, { recursive: true });
  preferences = await readJson(preferencesPath, { gameDirectory: DEFAULT_ENHANCED_PATH, selectedEdition: 'enhanced', pendingArchive: null });
  if (!preferences.gameDirectory) preferences.gameDirectory = DEFAULT_ENHANCED_PATH;
  catalog = await loadCatalog(path.join(__dirname, 'data', 'catalog.json'));
  const appDirectory = app.isPackaged ? path.dirname(process.execPath) : __dirname;
  modDrop.executable = await (async () => {
    return await resolveExecutable(preferences.modDropExecutable) ||
      await resolveExecutable(managedExecutable(userData)) ||
      await findExecutable(null, appDirectory);
  })().catch(() => null);
  if (preferences.modDropArchive?.path) {
    modDrop.archive = await readArchive(preferences.modDropArchive.path).then(archive => ({
      ...archive, filename: preferences.modDropArchive.filename || archive.filename
    })).catch(() => null);
  }
  try {
    const gameDirectoryStat = await fs.stat(preferences.gameDirectory);
    if (gameDirectoryStat.isDirectory()) {
      const recovery = await recoverInterruptedInstall(preferences.gameDirectory, journalPath, manifestPath);
      if (recovery.recovered) status = { text: 'Recovered an interrupted install and restored its managed files.', kind: 'quiet' };
      if (recovery.preserved?.length) status = { text: recovery.preserved.join(' '), kind: 'error' };
    }
  } catch (error) {
    if (error.code !== 'ENOENT') status = { text: `Could not inspect the selected game folder: ${error.message}`, kind: 'error' };
  }
  await gameSnapshot();
  await fs.mkdir(downloadsPath, { recursive: true });
  await fs.mkdir(stagingPath, { recursive: true });
  await loadJobs().catch(error => { status = { text: 'Could not read the download queue. ' + error.message, kind: 'error' }; });
  const siteSession = session.fromPartition(DOWNLOAD_PARTITION);
  siteSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  siteSession.setPermissionCheckHandler(() => false);
  siteSession.on('will-download', handleSiteDownload);
  createMainWindow();
  pumpDownloads();
  refreshUpdate(true);
});

app.on('activate', () => {
  if (!mainWindow) {
    createMainWindow();
    pumpDownloads();
  }
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
