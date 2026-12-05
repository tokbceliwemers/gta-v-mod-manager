const { app, BrowserWindow, WebContentsView, dialog, ipcMain, shell, session, net } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { loadCatalog, ensureOfficialSearchUrl, findDependency, findModByDownload, findModByPage, normalizedUrl, compatibleRelease } = require('./lib/catalog');
const { extractMappedFiles } = require('./lib/archive');
const { downloadVerifiedDependency } = require('./lib/download');
const { detectGameFolder } = require('./lib/game');
const { hashFile, installFilesTransactional, listInstallations, recoverInterruptedInstall, undoLastInstallation, writeJsonAtomic } = require('./lib/installer');

const DEFAULT_ENHANCED_PATH = 'C:\\Program Files\\Rockstar Games\\Grand Theft Auto V Enhanced';
const SITE_ORIGIN = 'https://www.gta5-mods.com';
const SUPPORT_URL = 'https://support.rockstargames.com/articles/25mTxnG63MfCGZua50IhjH/launching-grand-theft-auto-v-on-pc-in-offline-mode';

let mainWindow;
let siteView;
let catalog;
let preferences;
let status = { text: 'Ready', kind: 'quiet' };
let siteUrl = `${SITE_ORIGIN}/all/most-downloaded`;
let siteStatus = 'loading';
let lastOfficialPageUrl = siteUrl;
let selectedModId = null;
let busy = false;
let downloading = false;
let activeGameCache = null;
let userData;
let preferencesPath;
let manifestPath;
let journalPath;
let downloadsPath;
let stagingPath;

const haveSingleInstanceLock = app.requestSingleInstanceLock();
if (!haveSingleInstanceLock) app.quit();
else app.on('second-instance', () => {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
});

async function readJson(filePath, fallback) {
  try { return JSON.parse(await fs.readFile(filePath, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}

function setStatus(text, kind = 'quiet') {
  status = { text: String(text), kind };
  broadcastSnapshot().catch(() => {});
}

function isNavigationAbort(error) {
  return error?.code === 'ERR_ABORTED' || error?.errno === -3 ||
    /ERR_ABORTED|\(-3\) loading/i.test(String(error?.message || ''));
}

function browserSnapshot() {
  const contents = siteView?.webContents;
  return {
    siteUrl,
    siteStatus,
    siteCanGoBack: Boolean(contents && !contents.isDestroyed() && contents.navigationHistory.canGoBack())
  };
}

function updateSiteVisibility() {
  if (!siteView) return;
  const { width, height } = siteView.getBounds();
  siteView.setVisible(siteStatus === 'ready' && width >= 10 && height >= 10);
}

function publishSiteState(next) {
  siteStatus = next;
  updateSiteVisibility();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('app:site-state', browserSnapshot());
  }
}

async function savePreferences() {
  await writeJsonAtomic(preferencesPath, preferences);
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
  activeGameCache = game;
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
  return { folder, candidates: detected.candidates, launcher: detected.launcher, game, error: detected.error || null, dependencyStatus };
}

async function buildSnapshot() {
  const game = await gameSnapshot();
  const installations = await listInstallations(manifestPath).catch(() => []);
  const activeInstallations = installations.filter(item => path.resolve(item.gameDirectory).toLowerCase() === path.resolve(game.folder).toLowerCase());
  let pending = preferences.pendingArchive || null;
  if (pending) {
    try { await fs.access(pending.path); }
    catch { pending = null; preferences.pendingArchive = null; await savePreferences().catch(() => {}); }
  }
  return {
    game,
    mods: catalog.mods.map(mod => ({ id: mod.id, title: mod.title, version: mod.version, category: mod.category, description: mod.description })),
    selectedModId,
    selectedMod: catalog.mods.find(mod => mod.id === selectedModId) || null,
    pending: pending ? { modId: pending.modId, filename: pending.filename, valid: pending.valid !== false } : null,
    installations: activeInstallations,
    status,
    ...browserSnapshot(),
    busy,
    downloading,
    supportUrl: SUPPORT_URL
  };
}

async function broadcastSnapshot() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const snapshot = await buildSnapshot();
  mainWindow.webContents.send('app:snapshot', snapshot);
}

async function selectedGame() {
  const snapshot = await gameSnapshot();
  return { snapshot, game: snapshot.game };
}

async function navigateSite(url) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'www.gta5-mods.com') {
    throw new Error('The in-app browser is limited to gta5-mods.com pages.');
  }
  siteUrl = parsed.href;
  if (siteView && !siteView.webContents.isDestroyed()) {
    const contents = siteView.webContents;
    try { await contents.loadURL(parsed.href); }
    catch (error) {
      if (!isNavigationAbort(error)) throw error;
      return;
    }
    const resultPage = parsed.pathname === '/all/most-downloaded' || parsed.pathname.startsWith('/search/');
    if (resultPage && !contents.isDestroyed() && contents.getURL() === parsed.href) {
      await contents.executeJavaScript(`(() => {
        const results = document.querySelector('.file-list');
        const start = results && (document.querySelector('.category-sort') || results);
        if (!start) return;
        const header = document.querySelector('#main-nav');
        const headerHeight = header?.getBoundingClientRect().height || 0;
        const top = window.scrollY + start.getBoundingClientRect().top - headerHeight - 8;
        window.scrollTo({ top, behavior: 'instant' });
      })()`).catch(() => {});
    }
  }
}

async function installPendingArchive() {
  if (busy) throw new Error('An install operation is already in progress.');
  const pending = preferences.pendingArchive;
  if (!pending || pending.valid === false) throw new Error('There is no verified release ready to install.');
  busy = true;
  await broadcastSnapshot();
  let workDirectory;
  try {
    const { snapshot: detectedGame, game } = await selectedGame();
    if (!game) throw new Error('Choose a folder containing GTA5.exe or GTA5_Enhanced.exe first.');
    const mod = catalog.mods.find(item => item.id === pending.modId);
    if (!mod) throw new Error('The pending download is no longer in the reviewed catalog.');
    if (!compatibleRelease(mod, game.edition, game.version)) {
      throw new Error(`${mod.title} is reviewed for ${game.edition === 'enhanced' ? 'Enhanced 1.0.1158.16' : 'Legacy 1.0.3889.0'} only. This game reports ${game.version}.`);
    }
    const actualArchiveHash = await hashFile(pending.path);
    if (actualArchiveHash.toLowerCase() !== mod.archiveSha256.toLowerCase()) {
      pending.valid = false;
      await savePreferences();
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
        await downloadVerifiedDependency(dependency, dependencyArchive, { fetchArchive });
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
      edition: game.edition,
      version: game.version,
      files: installFiles,
      manifestPath,
      journalPath
    });
    preferences.pendingArchive = null;
    await savePreferences();
    status = { text: `${mod.title} ${mod.version} installed.`, kind: 'success' };
    await broadcastSnapshot();
    return record;
  } catch (error) {
    status = { text: error.message, kind: 'error' };
    await broadcastSnapshot();
    throw error;
  } finally {
    busy = false;
    if (workDirectory) await fs.rm(workDirectory, { recursive: true, force: true }).catch(() => {});
    await broadcastSnapshot();
  }
}

function handleSiteDownload(event, item, sourceWebContents) {
  const downloadUrl = item.getURL();
  const mod = findModByDownload(catalog, downloadUrl);
  const currentPage = siteView?.webContents.getURL() || siteUrl;
  const pageMod = findModByPage(catalog, currentPage) || findModByPage(catalog, lastOfficialPageUrl);
  let sourceIsOfficial = false;
  try { sourceIsOfficial = new URL(currentPage).hostname === 'www.gta5-mods.com' || new URL(currentPage).hostname === 'files.gta5-mods.com'; } catch { /* blocked below */ }
  if (sourceWebContents !== siteView?.webContents || !sourceIsOfficial) {
    event.preventDefault();
    setStatus('Downloads can only be saved from the in-app gta5-mods.com view.', 'error');
    return;
  }
  if (downloading || busy) {
    event.preventDefault();
    setStatus('Finish the current download or install before starting another.', 'error');
    return;
  }
  const exactCatalogRelease = Boolean(mod && pageMod && pageMod.id === mod.id);
  const game = activeGameCache;
  const supportedBuild = exactCatalogRelease && game && compatibleRelease(mod, game.edition, game.version);
  const fileName = sanitizeFileName(item.getFilename() || 'gta5-mod-download');
  const target = path.join(downloadsPath, `${exactCatalogRelease ? mod.id : 'site-download'}-${Date.now()}-${fileName}`);
  downloading = true;
  item.setSavePath(target);
  setStatus(exactCatalogRelease ? `Downloading ${mod.title} ${mod.version} from gta5-mods.com…` : 'Saving the official site download. It will remain outside the automatic installer.', 'busy');
  item.on('done', async (_downloadEvent, state) => {
    if (state !== 'completed') {
      downloading = false;
      setStatus(state === 'cancelled' ? 'Download cancelled.' : 'The official download did not complete.', 'error');
      return;
    }
    if (!exactCatalogRelease) {
      downloading = false;
      setStatus(`Saved ${fileName} from the official site. This release is not in the reviewed automatic installer.`, 'quiet');
      await broadcastSnapshot();
      return;
    }
    if (!supportedBuild) {
      downloading = false;
      setStatus(`Saved ${fileName}, but this catalog release does not match the selected GTA V build. It was not installed.`, 'error');
      await broadcastSnapshot();
      return;
    }
    try {
      preferences.pendingArchive = { path: target, modId: mod.id, filename: fileName, valid: true };
      await savePreferences();
      setStatus('Official download received. Verifying the exact release and installing…', 'busy');
      downloading = false;
      await installPendingArchive();
    } catch (error) {
      downloading = false;
      setStatus(`Download saved. ${error.message}`, 'error');
      await broadcastSnapshot();
    }
  });
  broadcastSnapshot().catch(() => {});
}

function sanitizeFileName(value) {
  return String(value || 'download').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '').slice(0, 120) || 'download';
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1080,
    minHeight: 700,
    backgroundColor: '#0b121b',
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

  const siteSession = session.fromPartition('persist:gtav-mod-manager-site');
  siteSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  siteView = new WebContentsView({
    webPreferences: {
      partition: 'persist:gtav-mod-manager-site',
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  mainWindow.contentView.addChildView(siteView);
  siteStatus = 'loading';
  siteView.setBackgroundColor('#0d1823');
  siteView.setVisible(false);
  siteView.webContents.setWindowOpenHandler(details => {
    const { url, referrer } = details;
    let parsed;
    try { parsed = new URL(url); } catch { return { action: 'deny' }; }
    if (parsed.protocol === 'https:' && ['www.gta5-mods.com', 'files.gta5-mods.com'].includes(parsed.hostname)) {
      const loadOptions = referrer?.url ? { httpReferrer: referrer.url } : undefined;
      siteView.webContents.loadURL(url, loadOptions).catch(() => {});
    }
    return { action: 'deny' };
  });
  siteView.webContents.on('will-navigate', (event, url) => {
    let parsed;
    try { parsed = new URL(url); } catch { event.preventDefault(); return; }
    const officialAttachment = parsed.protocol === 'https:' && parsed.hostname === 'files.gta5-mods.com';
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'www.gta5-mods.com' && !officialAttachment) {
      event.preventDefault();
      setStatus('The in-app browser stays on gta5-mods.com. External pages were not opened.', 'quiet');
    }
  });
  siteView.webContents.on('did-navigate', (_event, url) => {
    let isSite = false;
    try { isSite = new URL(url).hostname === 'www.gta5-mods.com'; } catch { /* leave prior page context */ }
    if (isSite) {
      siteUrl = url;
      lastOfficialPageUrl = url;
      const mod = findModByPage(catalog, url);
      selectedModId = mod?.id || null;
      publishSiteState(siteStatus);
    }
    broadcastSnapshot().catch(() => {});
  });
  siteView.webContents.on('did-start-loading', () => {
    if (siteStatus === 'unavailable') publishSiteState('loading');
  });
  siteView.webContents.on('did-finish-load', () => {
    if (siteStatus !== 'unavailable') publishSiteState('ready');
  });
  siteView.webContents.on('did-fail-load', (_event, code, _description, _url, mainFrame) => {
    if (mainFrame && code !== -3) publishSiteState('unavailable');
  });
  siteSession.on('will-download', handleSiteDownload);
  navigateSite(siteUrl).catch(error => {
    if (!isNavigationAbort(error)) setStatus(`Could not load gta5-mods.com: ${error.message}`, 'error');
  });

  mainWindow.on('resize', () => mainWindow.webContents.send('app:resize-site'));
  mainWindow.on('closed', () => { mainWindow = null; siteView = null; });
}

ipcMain.handle('app:get-snapshot', () => buildSnapshot());
ipcMain.handle('app:site-bounds', (_event, bounds) => {
  if (!siteView || !mainWindow || !bounds) return;
  if (![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)) return;
  const [contentWidth, contentHeight] = mainWindow.getContentSize();
  const x = Math.min(contentWidth, Math.max(0, Math.round(bounds.x)));
  const y = Math.min(contentHeight, Math.max(0, Math.round(bounds.y)));
  const width = Math.min(contentWidth - x, Math.max(0, Math.round(bounds.width)));
  const height = Math.min(contentHeight - y, Math.max(0, Math.round(bounds.height)));
  siteView.setBounds({ x, y, width, height });
  updateSiteVisibility();
});
ipcMain.handle('app:search-site', async (_event, term) => {
  await navigateSite(ensureOfficialSearchUrl(term));
  return buildSnapshot();
});
ipcMain.handle('app:reload-site', async () => {
  if (siteStatus === 'unavailable') {
    await navigateSite(siteUrl);
    return;
  }
  if (siteView && !siteView.webContents.isDestroyed()) siteView.webContents.reload();
});
ipcMain.handle('app:go-back-site', () => {
  const history = siteView?.webContents.navigationHistory;
  if (history?.canGoBack()) history.goBack();
});
ipcMain.handle('app:open-mod', async (_event, modId) => {
  const mod = catalog.mods.find(item => item.id === modId);
  if (!mod) throw new Error('That release is not in the reviewed catalog.');
  await navigateSite(mod.pageUrl);
  return buildSnapshot();
});
ipcMain.handle('app:pick-game-folder', async () => {
  if (busy || downloading) throw new Error('Wait for the current install or download to finish before changing the game folder.');
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose your GTA V installation folder',
    defaultPath: preferences.gameDirectory || DEFAULT_ENHANCED_PATH,
    properties: ['openDirectory']
  });
  if (result.canceled || !result.filePaths[0]) return buildSnapshot();
  preferences.gameDirectory = path.resolve(result.filePaths[0]);
  const detected = await detectGameFolder(preferences.gameDirectory);
  if (detected.candidates.length) preferences.selectedEdition = detected.candidates[0].edition;
  await savePreferences();
  setStatus(detected.candidates.length ? 'GTA V folder detected.' : 'That folder does not contain GTA5.exe or GTA5_Enhanced.exe.', detected.candidates.length ? 'success' : 'error');
  return buildSnapshot();
});
ipcMain.handle('app:select-edition', async (_event, edition) => {
  if (busy || downloading) throw new Error('Wait for the current install or download to finish before changing editions.');
  if (!['legacy', 'enhanced'].includes(edition)) throw new Error('Unknown GTA V edition.');
  preferences.selectedEdition = edition;
  await savePreferences();
  return buildSnapshot();
});
ipcMain.handle('app:retry-install', () => installPendingArchive());
ipcMain.handle('app:undo', async () => {
  if (busy) throw new Error('Wait for the current operation to finish.');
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
  if (busy) throw new Error('Wait for the current operation to finish.');
  busy = true;
  try {
    const outcome = await undoLastInstallation({ gameDirectory: preferences.gameDirectory, manifestPath });
    const preserved = outcome.preserved.length ? ` Modified files were preserved: ${outcome.preserved.join(', ')}.` : '';
    setStatus(`Undid ${outcome.record.title}.${preserved}`, outcome.preserved.length ? 'quiet' : 'success');
  } finally {
    busy = false;
  }
  return buildSnapshot();
});
ipcMain.handle('app:launch-story', async () => {
  if (busy || downloading) throw new Error('Wait for the current operation to finish before starting GTA V.');
  const { snapshot, game } = await selectedGame();
  if (!game) throw new Error('Choose a valid GTA V folder first.');
  if (!snapshot.launcher) throw new Error('PlayGTAV.exe was not found in the selected folder.');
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
  stagingPath = path.join(userData, 'staging');
  await fs.mkdir(userData, { recursive: true });
  preferences = await readJson(preferencesPath, { gameDirectory: DEFAULT_ENHANCED_PATH, selectedEdition: 'enhanced', pendingArchive: null });
  if (!preferences.gameDirectory) preferences.gameDirectory = DEFAULT_ENHANCED_PATH;
  catalog = await loadCatalog(path.join(__dirname, 'data', 'catalog.json'));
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
  createMainWindow();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
