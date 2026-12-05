const $ = selector => document.querySelector(selector);
const desktop = window.manager;
const catalogButtons = new Map();
let boundsFrame = 0;

function editionName(edition) {
  return edition === 'enhanced' ? 'Enhanced' : 'Legacy';
}

function renderStatus(status) {
  $('#status-text').textContent = status?.text || 'Ready';
  $('#status-led').dataset.state = status?.kind || 'quiet';
}

function showError(error) {
  const message = String(error?.message || error || 'The requested action failed.');
  renderStatus({ text: message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ''), kind: 'error' });
}

function run(action) {
  return Promise.resolve().then(action).then(snapshot => {
    if (snapshot) render(snapshot);
  }).catch(showError);
}

function renderBrowser({ siteUrl, siteStatus = 'loading', siteCanGoBack }) {
  const address = $('#site-address');
  address.textContent = siteUrl || 'https://www.gta5-mods.com';
  address.title = address.textContent;
  $('#back-site').disabled = !siteCanGoBack;

  const state = $('#page-state');
  state.dataset.state = siteStatus;
  state.textContent = { ready: 'Connected', unavailable: 'Unavailable', loading: 'Connecting' }[siteStatus];
  $('#site-placeholder').hidden = siteStatus === 'ready';
  $('#site-spinner').hidden = siteStatus !== 'loading';
  $('#retry-site').hidden = siteStatus !== 'unavailable';
  $('#site-message').textContent = siteStatus === 'unavailable'
    ? 'Could not reach GTA5-Mods.'
    : 'Connecting to GTA5-Mods…';
}

function renderGame(game, busy) {
  const active = game.game;
  const path = $('#game-path');
  path.textContent = game.folder || 'Choose your GTA V folder';
  path.title = path.textContent;
  $('#game-edition').textContent = active ? editionName(active.edition) : '—';
  $('#game-build').textContent = active?.version || '—';

  const indicator = $('#game-pill');
  indicator.textContent = active ? 'Detected' : 'Choose folder';
  indicator.dataset.state = active ? 'ready' : 'missing';

  const options = (game.candidates || []).map(candidate => new Option(editionName(candidate.edition), candidate.edition));
  const editionSelect = $('#edition-select');
  editionSelect.replaceChildren(...options);
  editionSelect.hidden = options.length < 2;
  editionSelect.disabled = busy;
  if (active) editionSelect.value = active.edition;

  const folderButton = $('#choose-folder');
  folderButton.disabled = busy;
  folderButton.title = busy ? 'Wait for the current operation to finish.' : '';
  const playButton = $('#play-story');
  playButton.disabled = !active || !game.launcher || busy;
  playButton.title = busy ? 'Wait for the current operation to finish.' : 'Start GTA V in Story Mode';
}

function createCatalogButton(mod) {
  const button = document.createElement('button');
  button.className = 'catalog-button';
  button.type = 'button';
  button.dataset.modId = mod.id;

  const copy = document.createElement('span');
  const name = document.createElement('span');
  name.className = 'catalog-name';
  name.textContent = mod.title;
  const meta = document.createElement('span');
  meta.className = 'catalog-meta';
  meta.textContent = `${mod.category} · ${mod.version}`;
  copy.append(name, meta);

  const arrow = document.createElement('span');
  arrow.className = 'catalog-arrow';
  arrow.setAttribute('aria-hidden', 'true');
  arrow.textContent = '↗';
  button.append(copy, arrow);
  button.addEventListener('click', () => {
    selectView('discover');
    run(() => desktop.openMod(mod.id));
  });
  return button;
}

function renderCatalog(mods, selected, game, siteUrl) {
  for (const mod of mods) {
    if (!catalogButtons.has(mod.id)) {
      const button = createCatalogButton(mod);
      catalogButtons.set(mod.id, button);
      $('#catalog-list').append(button);
    }
    const button = catalogButtons.get(mod.id);
    if (mod.id === selected?.id) button.setAttribute('aria-current', 'true');
    else button.removeAttribute('aria-current');
  }
  $('#release-details').hidden = !selected;
  if (!selected) return;

  $('#release-description').textContent = selected.description;
  const build = game.game;
  const builds = selected.supportedBuilds?.[build?.edition] || [];
  const compatible = Boolean(build && builds.includes(build.version));
  const fit = $('#release-fit');
  fit.dataset.state = compatible ? 'ready' : 'warning';
  if (compatible) fit.textContent = `Verified for ${editionName(build.edition)} ${build.version}`;
  else if (!build) fit.textContent = 'Choose your GTA V folder to check this release.';
  else if (builds.length) fit.textContent = `Requires ${editionName(build.edition)} ${builds.join(' or ')}`;
  else fit.textContent = 'Choose a compatible game edition.';
  $('#dependency-state').textContent = compatible ? game.dependencyStatus : '';
  $('#dependency-state').hidden = !compatible;
  $('#release-instructions').textContent = siteUrl?.includes('/download/')
    ? 'Confirm the download on GTA5-Mods to install this release.'
    : 'Use Download on the mod page to start the install.';
  $('#release-instructions').hidden = !compatible;
}

function createInstallRow(record) {
  const row = document.createElement('article');
  row.className = 'install-item';

  const icon = document.createElement('span');
  icon.className = 'install-icon';
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = '✓';

  const copy = document.createElement('div');
  const title = document.createElement('div');
  title.className = 'install-name';
  title.textContent = record.title;
  const meta = document.createElement('div');
  const count = record.files?.length || 0;
  meta.className = 'install-version';
  const edition = record.edition ? editionName(record.edition) : 'GTA V';
  meta.textContent = `${edition} · ${count} managed ${count === 1 ? 'file' : 'files'}`;
  copy.append(title, meta);
  row.append(icon, copy);
  return row;
}

function renderLibrary(installed, busy) {
  $('#nav-count').textContent = String(installed.length);
  $('#empty-library').hidden = installed.length > 0;
  $('#install-list').hidden = installed.length === 0;
  $('#install-list').replaceChildren(...[...installed].reverse().map(createInstallRow));
  $('#undo-install').disabled = !installed.length || busy;
}

function render(snapshot) {
  const game = snapshot.game || {};
  const busy = Boolean(snapshot.busy || snapshot.downloading);
  renderGame(game, busy);
  renderBrowser(snapshot);
  renderCatalog(snapshot.mods || [], snapshot.selectedMod, game, snapshot.siteUrl);
  renderLibrary(snapshot.installations || [], busy);
  renderStatus(snapshot.status);

  const pending = snapshot.pending;
  $('#pending-panel').hidden = !pending;
  $('#retry-install').disabled = busy || !pending?.valid;
  if (pending) $('#pending-name').textContent = pending.valid ? pending.filename : 'Download the release again to replace this archive.';
}

function syncSiteBounds() {
  cancelAnimationFrame(boundsFrame);
  boundsFrame = requestAnimationFrame(() => {
    const rect = $('#site-frame').getBoundingClientRect();
    desktop.setSiteBounds({ x: rect.left, y: rect.top, width: rect.width, height: rect.height }).catch(showError);
  });
}

function selectView(view, focus = false) {
  const discover = view === 'discover';
  $('#discover-view').hidden = !discover;
  $('#library-view').hidden = discover;
  const active = discover ? '#nav-discover' : '#nav-installed';
  const inactive = discover ? '#nav-installed' : '#nav-discover';
  $(active).setAttribute('aria-current', 'page');
  $(inactive).removeAttribute('aria-current');
  if (focus) $(discover ? '#site-search' : '#library-heading').focus();
  syncSiteBounds();
}

$('#search-form').addEventListener('submit', event => {
  event.preventDefault();
  run(() => desktop.searchSite($('#site-search').value));
});
$('#nav-discover').addEventListener('click', () => selectView('discover', true));
$('#nav-installed').addEventListener('click', () => selectView('library', true));
$('#discover-from-library').addEventListener('click', () => selectView('discover', true));
$('#choose-folder').addEventListener('click', () => run(() => desktop.pickGameFolder()));
$('#edition-select').addEventListener('change', event => run(() => desktop.selectEdition(event.target.value)));
$('#retry-install').addEventListener('click', () => run(() => desktop.retryInstall()));
$('#undo-install').addEventListener('click', () => run(() => desktop.undo()));
$('#play-story').addEventListener('click', () => run(() => desktop.launchStory()));
$('#support-link').addEventListener('click', () => run(() => desktop.openSupport()));
$('#back-site').addEventListener('click', () => run(() => desktop.goBackSite()));
$('#refresh-site').addEventListener('click', () => run(() => desktop.reloadSite()));
$('#retry-site').addEventListener('click', () => run(() => desktop.reloadSite()));
$('#open-download-folder').addEventListener('click', () => run(() => desktop.openDownloads()));

desktop.onSnapshot(render);
desktop.onResizeSite(syncSiteBounds);
desktop.onSiteState(renderBrowser);
window.addEventListener('resize', syncSiteBounds);
const resizeObserver = new ResizeObserver(syncSiteBounds);
resizeObserver.observe($('#site-frame'));
desktop.getSnapshot().then(render).catch(showError);
syncSiteBounds();
