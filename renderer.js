const $ = selector => document.querySelector(selector);
const desktop = window.manager;
const catalogButtons = new Map();
const views = {
  discover: { panel: '#discover-view', tab: '#nav-discover', focus: '#mod-search' },
  install: { panel: '#moddrop-view', tab: '#nav-install', focus: '#moddrop-heading' },
  library: { panel: '#library-view', tab: '#nav-installed', focus: '#library-heading' },
  downloads: { panel: '#downloads-view', tab: '#nav-downloads', focus: '#downloads-heading' }
};
let lastSnapshot = null;
let modDropRequestPending = false;
let listingRequest = 0;
let detailRequest = 0;
let category = 'all';
let page = 1;
let details = null;
let downloads = null;
let openedJobId = null;
let guideOffer = null;
let guideReview = null;
let guidePending = false;
let guideError = '';
let offerRequest = 0;
let downloadRevision = 0;
let folderScan = null;
let availableProfiles = [];
let conflictRequest = 0;
let scanRequest = 0;
let scanError = '';
let cleanupPending = false;

function editionName(edition) {
  return edition === 'enhanced' ? 'Enhanced' : 'Legacy';
}

function editionLabel(editions = []) {
  return ['enhanced', 'legacy'].filter(edition => editions.includes(edition)).map(editionName).join(' + ') || 'Edition unlisted';
}

function buildLabel(builds) {
  return ['enhanced', 'legacy'].filter(edition => builds?.[edition]?.length)
    .map(edition => editionName(edition) + ' ' + builds[edition].join(', ')).join(' · ');
}

function showBuilds(selector, label, builds) {
  const text = buildLabel(builds);
  const element = $(selector);
  element.textContent = text ? label + ' · ' + text : '';
  element.hidden = !text;
}

function renderStatus(status) {
  $('#status-text').textContent = status?.text || 'Ready';
  $('#status-led').dataset.state = status?.kind || 'quiet';
}

function errorMessage(error) {
  const message = String(error?.message || error || 'The requested action failed.');
  return message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
}

function showError(error) {
  renderStatus({ text: errorMessage(error), kind: 'error' });
}

function run(action) {
  return Promise.resolve().then(action).then(snapshot => {
    if (snapshot) render(snapshot);
  }).catch(showError);
}

function runModDrop(action) {
  if (modDropRequestPending) return;
  modDropRequestPending = true;
  if (lastSnapshot) render(lastSnapshot);
  return Promise.resolve().then(action).then(snapshot => {
    modDropRequestPending = false;
    render(snapshot || lastSnapshot);
  }).catch(error => {
    modDropRequestPending = false;
    if (lastSnapshot) render(lastSnapshot);
    showError(error);
  });
}

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
}

function setImage(image, source) {
  image.hidden = !source;
  if (source) image.src = source;
  else image.removeAttribute('src');
}

function modCard(mod, index) {
  const card = node('li');
  const button = node('button', 'mod-card');
  button.type = 'button';
  const preview = node('span', 'mod-preview');
  const image = node('img');
  image.alt = '';
  image.loading = index < 4 ? 'eager' : 'lazy';
  image.decoding = 'async';
  image.referrerPolicy = 'no-referrer';
  image.addEventListener('error', () => { image.hidden = true; });
  setImage(image, mod.image);
  preview.append(image);

  const copy = node('span', 'mod-card-copy');
  const metadata = node('span', 'mod-card-tags');
  const edition = node('span', 'mod-edition-tag', editionLabel(mod.editions));
  edition.dataset.listed = String(Boolean(mod.editions?.length));
  metadata.append(node('span', 'mod-card-category', mod.category), edition);
  copy.append(
    metadata,
    node('span', 'mod-card-title', mod.title),
    node('span', 'mod-card-byline', [mod.author, mod.version].filter(Boolean).join(' · '))
  );
  button.append(preview, copy);
  button.addEventListener('click', () => openDetails(mod));
  card.append(button);
  return card;
}

function catalogFeedback(message, state) {
  const feedback = $('#catalog-feedback');
  feedback.hidden = !message;
  feedback.dataset.state = state || 'empty';
  $('#catalog-message').textContent = message;
  $('#catalog-spinner').hidden = state !== 'loading';
  $('#catalog-skeleton').hidden = state !== 'loading';
  $('#retry-catalog').hidden = state !== 'error';
}

function updateSearchControls() {
  const hasQuery = Boolean($('#mod-search').value);
  $('#clear-search').hidden = !hasQuery;
  $('#search-shortcut').hidden = hasQuery;
  $('#reset-filters').hidden = category === 'all' && $('#mod-edition').value === 'all';
}

function chooseCategory(button) {
  $('#mod-categories [aria-pressed="true"]').setAttribute('aria-pressed', 'false');
  button.setAttribute('aria-pressed', 'true');
  category = button.dataset.category;
}

async function browse(targetPage = 1, focusHeading = false) {
  const token = ++listingRequest;
  updateSearchControls();
  page = targetPage;
  const grid = $('#mod-grid');
  const heading = $('#results-heading');
  const query = $('#mod-search').value.trim();
  const edition = $('#mod-edition').value;
  const label = $('#mod-categories [aria-pressed="true"]').textContent;
  const title = query ? label + ' results for “' + query + '”' : category === 'all' ? 'All mods' : label;
  heading.textContent = title;
  heading.title = title;
  grid.setAttribute('aria-busy', 'true');
  grid.replaceChildren();
  $('#catalog-pagination').hidden = true;
  catalogFeedback('Loading mods…', 'loading');
  $('#catalog-results').scrollTop = 0;
  if (focusHeading) heading.focus();
  try {
    const listing = await desktop.listMods({ category, query, edition, sort: $('#mod-sort').value, page: targetPage });
    if (token !== listingRequest) return;
    grid.replaceChildren(...listing.entries.map(modCard));
    let emptyMessage = query ? 'No mods matched your search.' : 'No mods in this category.';
    if (edition !== 'all') {
      emptyMessage = listing.more || listing.page > 1 ? 'No matching editions on this page.' : 'No mods matched this edition filter.';
    }
    catalogFeedback(listing.entries.length ? '' : emptyMessage);
    page = listing.page;
    $('#catalog-pagination').hidden = page <= 1 && !listing.more;
    $('#page-number').textContent = 'Page ' + page;
    $('#previous-page').disabled = page <= 1;
    $('#next-page').disabled = !listing.more;
  } catch (error) {
    if (token === listingRequest) catalogFeedback(errorMessage(error), 'error');
  } finally {
    if (token === listingRequest) grid.setAttribute('aria-busy', 'false');
  }
}

async function openDetails(mod, jobId = null) {
  const token = ++detailRequest;
  const dialog = $('#mod-dialog');
  details = null;
  openedJobId = jobId;
  guideOffer = null;
  guideReview = null;
  guideError = '';
  $('#mod-meta').textContent = mod.category || '';
  $('#mod-title').textContent = mod.title;
  $('#mod-description').hidden = true;
  $('#mod-compatibility').hidden = true;
  $('#install-guide').hidden = true;
  $('#mod-download-options').hidden = true;
  $('#mod-version').replaceChildren();
  $('#mod-detail-status').textContent = 'Loading mod details…';
  setImage($('#mod-image'), mod.image);
  if (!dialog.open) dialog.showModal();
  $('.mod-dialog-content').scrollTop = 0;
  try {
    const result = await (jobId ? desktop.downloadDetails(jobId) : desktop.modDetails(mod.pageUrl));
    if (token !== detailRequest || !dialog.open) return;
    details = result;
    $('#mod-title').textContent = details.title;
    $('#mod-meta').textContent = [details.category, details.author].filter(Boolean).join(' · ');
    setImage($('#mod-image'), details.image || mod.image);
    $('#mod-description').textContent = details.description;
    $('#mod-description').hidden = !details.description;
    const { editions, builds } = details.compatibility;
    const reviewedEditions = details.releases.flatMap(release => Object.keys(release.reviewedBuilds || {}));
    const listed = [...editions, ...reviewedEditions];
    $('#mod-compatibility-title').textContent = listed.length ? 'GTA V ' + editionLabel(listed) : 'GTA V edition unlisted';
    showBuilds('#mod-listed-builds', 'Builds listed on the mod page', builds);
    $('#mod-compatibility').hidden = false;
    $('#mod-detail-status').textContent = details.releases.length ? '' : 'This mod has no file available for in-app download.';
    $('#mod-download-options').hidden = !details.releases.length;
    $('#mod-version').replaceChildren(...details.releases.map((release, index) => {
      const label = [release.version + (release.current && release.version !== 'Current release' ? ' (current)' : ''), release.size];
      return new Option(label.filter(Boolean).join(' · '), String(index));
    }));
    changeGuidedRelease();
  } catch (error) {
    if (token === detailRequest && dialog.open) $('#mod-detail-status').textContent = errorMessage(error);
  }
}

function showReviewedBuilds() {
  const release = details?.releases[Number($('#mod-version').value)];
  showBuilds('#mod-reviewed-builds', 'Reviewed game builds for this release', release?.reviewedBuilds);
}

function chosenRelease() {
  return details?.releases[Number($('#mod-version').value)];
}

function chosenDownload() {
  const release = chosenRelease();
  if (!release) return null;
  const matches = job => job.pageUrl === details.pageUrl && job.downloadPage === release.downloadPage;
  return downloads?.find(job => job.id === openedJobId && matches(job)) || downloads?.findLast(matches);
}

async function changeGuidedRelease() {
  showReviewedBuilds();
  const token = ++offerRequest;
  const pageUrl = details?.pageUrl;
  const release = chosenRelease();
  guideOffer = null;
  guideReview = null;
  guideError = '';
  updateDownloadButton();
  if (!release) return;
  try {
    const offer = await desktop.installOffer(pageUrl, release.downloadPage, chosenDownload()?.id);
    if (token === offerRequest && $('#mod-dialog').open) guideOffer = offer;
  } catch (error) {
    if (token === offerRequest && $('#mod-dialog').open) guideError = errorMessage(error);
  }
  updateDownloadButton();
}

const downloadStages = {
  queued: 'Queued',
  preparing: 'Preparing',
  downloading: 'Downloading',
  paused: 'Paused',
  interrupted: 'Connection interrupted',
  downloaded: 'Download complete',
  verifying: 'Verifying files',
  dependency: 'Getting dependency',
  installing: 'Installing',
  ready: 'Ready to install',
  saved: 'Download complete',
  installed: 'Installed',
  cancelled: 'Cancelled',
  failed: 'Download failed',
  'install-failed': 'File downloaded'
};

function renderQueueProgress(job, progress = job) {
  const row = $('#download-list').querySelector('[data-job-id="' + job.id + '"]');
  if (!row) return;
  const bar = row.querySelector('progress');
  bar.hidden = job.state !== 'downloading';
  if (typeof progress.percent === 'number') bar.value = progress.percent;
  else bar.removeAttribute('value');
  const state = downloadStages[progress.state] || downloadStages[job.state] || 'Preparing';
  const detail = job.state === 'downloading' && typeof progress.percent === 'number' ? ' · ' + progress.percent + '%' : '';
  row.querySelector('.install-version').textContent = state + detail + (job.message ? ' · ' + job.message : '');
}

function renderQueue() {
  const jobs = downloads || [];
  $('#empty-downloads').hidden = Boolean(jobs.length);
  $('#download-list').replaceChildren(...[...jobs].reverse().map(job => {
    const row = node('article', 'install-item queue-row');
    row.dataset.jobId = job.id;
    row.dataset.state = job.state;
    const copy = node('div', 'install-copy');
    const bar = node('progress', 'queue-progress');
    bar.max = 100;
    bar.setAttribute('aria-label', job.title + ' download progress');
    copy.append(node('div', 'install-name', job.title + ' · ' + job.version), node('div', 'install-version'), bar);
    row.append(copy);
    const controls = {
      queued: ['Cancel', () => desktop.cancelDownload(job.id)],
      preparing: ['Cancel', () => desktop.cancelDownload(job.id)],
      downloading: ['Cancel', () => desktop.cancelDownload(job.id)],
      failed: ['Retry', () => desktop.retryDownload(job.id)],
      cancelled: ['Retry', () => desktop.retryDownload(job.id)],
      ready: ['Review install', () => openDetails(job, job.id)]
    };
    const control = controls[job.state];
    if (control) {
      const button = node('button', 'button ' + (job.state === 'ready' ? 'button-accent' : 'button-secondary'), control[0]);
      button.type = 'button';
      button.addEventListener('click', async () => {
        button.disabled = true;
        try { await control[1](); }
        catch (error) { showError(error); }
        finally { button.disabled = false; }
      });
      row.append(button);
    }
    return row;
  }));
  for (const job of jobs) renderQueueProgress(job);
}

function sizeLabel(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(1) + ' KB';
  if (bytes < 1024 ** 3) return (bytes / 1024 ** 2).toFixed(1) + ' MB';
  return (bytes / 1024 ** 3).toFixed(2) + ' GB';
}

function renderDownload(progress) {
  if (!progress || progress.revision <= downloadRevision) return;
  downloadRevision = progress.revision;
  const panel = $('#download-panel');
  const bar = $('#download-bar');
  const title = $('#download-title');
  panel.hidden = false;
  if (progress.state === 'preparing') $('.inspector').scrollTop = 0;
  panel.dataset.state = progress.state;
  title.textContent = progress.title;
  title.title = progress.filename || progress.title;
  $('#download-percent').textContent = progress.percent === null ? '' : progress.percent + '%';
  if (progress.percent === null && ['preparing', 'downloading', 'interrupted'].includes(progress.state)) bar.removeAttribute('value');
  else bar.value = progress.percent ?? 0;
  const stage = downloadStages[progress.state];
  if ($('#download-stage').textContent !== stage) $('#download-stage').textContent = stage;
  $('#download-size').textContent = progress.total > 0
    ? sizeLabel(progress.received) + ' / ' + sizeLabel(progress.total)
    : progress.received > 0 ? sizeLabel(progress.received) : '';
  $('#download-message').textContent = progress.message;
  $('#download-message').hidden = !progress.message;
  const queueJob = downloads?.find(job => job.id === progress.jobId);
  if (queueJob && queueJob.state === 'downloading') {
    Object.assign(queueJob, { percent: progress.percent, received: progress.received, total: progress.total });
    renderQueueProgress(queueJob, progress);
  }
  if (chosenDownload()?.id === progress.jobId) updateDownloadButton();
}

function updateDownloadButton() {
  const release = chosenRelease();
  const job = chosenDownload();
  const review = guideReview?.id === job?.id ? guideReview : null;
  const plan = review?.folder ? review : guideOffer;
  const files = review ? review.files : guideOffer?.files;
  const jobWaiting = ['queued', 'preparing', 'downloading'].includes(job?.state);
  const button = $('#download-mod');
  $('#install-guide').hidden = !release;
  $('#mod-version').disabled = guidePending;
  button.disabled = !release || !lastSnapshot || guidePending || jobWaiting || job?.state === 'saved' ||
    (job?.state === 'ready' && Boolean(lastSnapshot.busy || modDropRequestPending || cleanupPending));
  button.textContent = guidePending ? 'Working…' : job?.state === 'queued' ? 'In queue' : jobWaiting ? 'Downloading…'
    : job?.state === 'installed' ? 'Download again' : job?.state === 'saved' ? 'File saved'
      : review?.ready ? 'Install mod' : job?.state === 'ready' ? 'Review install'
        : ['failed', 'cancelled'].includes(job?.state) ? 'Retry download' : 'Download for review';
  $('#install-guide-target').textContent = plan?.edition ? editionName(plan.edition) + ' ' + plan.build + ' · ' + plan.folder : '';
  const fit = $('#install-guide-fit');
  fit.textContent = guideOffer?.fit.label || (release ? 'Checking the selected release…' : '');
  fit.dataset.state = guideOffer?.fit.state || 'unknown';
  const list = $('#install-guide-files');
  const fileRows = (files || []).map(file => {
    const item = node('li', '', (file.name === file.relativePath ? [file.name, file.label] : [file.name, file.relativePath, file.label]).join(' · '));
    item.dataset.state = file.state;
    return item;
  });
  const notes = (review?.notes || []).map(note => {
    const item = node('li', '', note.text);
    if (note.warning) item.dataset.state = 'conflict';
    return item;
  });
  list.replaceChildren(...fileRows, ...notes);
  list.hidden = !fileRows.length && !notes.length;
  $('#install-guide-plan').hidden = !review?.text;
  $('#install-guide-output').textContent = review?.text || '';
  const progress = $('#download-panel').dataset.state;
  const percent = $('#download-percent').textContent;
  const message = guideError || review?.warning || (job?.state === 'queued' ? 'Waiting for the active download.'
    : jobWaiting ? (downloadStages[progress] || 'Preparing') + (percent ? ' · ' + percent : '') : job?.message || '');
  if ($('#install-guide-status').textContent !== message) $('#install-guide-status').textContent = message;
}

async function runGuidedAction() {
  const release = chosenRelease();
  if (guidePending || !release) return;
  const token = offerRequest;
  const pageUrl = details.pageUrl;
  const job = chosenDownload();
  guidePending = true;
  guideError = '';
  updateDownloadButton();
  try {
    if (job?.state === 'ready') {
      const installing = guideReview?.id === job.id && guideReview.ready;
      const review = await (installing ? desktop.installDownload(job.id) : desktop.reviewDownload(job.id));
      if (token === offerRequest && $('#mod-dialog').open) {
        guideReview = { ...review, id: job.id };
        $('#install-guide-plan').open = Boolean(review.text && !review.notes?.length);
        $('#install-guide').scrollIntoView({ block: 'nearest' });
      }
    } else if (['failed', 'cancelled'].includes(job?.state)) {
      await desktop.retryDownload(job.id);
    } else {
      openedJobId = await desktop.downloadRelease(pageUrl, release.downloadPage);
    }
  } catch (error) {
    if (token === offerRequest) guideError = errorMessage(error);
  } finally {
    guidePending = false;
    updateDownloadButton();
  }
}

function renderGame(game, busy) {
  const active = game.game;
  const path = $('#game-path');
  path.textContent = game.folder || 'Choose your GTA V folder';
  path.title = path.textContent;
  $('#game-edition').textContent = active ? editionName(active.edition) : '—';
  $('#game-build').textContent = active?.version || '—';
  const alerts = game.health?.alerts || [];
  const warning = game.buildChanged ? 'Game updated from ' + game.previousBuild + '. Check your setup before playing.'
    : game.buildAlerts?.[0] || (alerts.length ? 'Game check found items to review.' : '');
  $('#game-health-warning').textContent = warning;
  $('#game-health-warning').hidden = !warning;
  $('#check-game-health').disabled = busy || !active;
  $('#game-health-report').hidden = !game.health;
  $('#game-health-output').textContent = [game.health?.previous ? 'Previous build ' + game.health.previous : '',
    ...alerts, game.health?.text].filter(Boolean).join('\n\n') || 'No issues reported by the available checks.';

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
  arrow.textContent = '›';
  button.append(copy, arrow);
  button.addEventListener('click', () => {
    selectView('discover');
    openDetails(mod);
  });
  return button;
}

function renderCatalog(mods, selected, game) {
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
  $('#release-instructions').textContent = 'Choose the reviewed version to see its install plan.';
  $('#release-instructions').hidden = !compatible;
}

function modControls(method, id, enabled, busy) {
  const actions = node('div', 'install-row-actions');
  for (const [label, action] of [[enabled ? 'Disable' : 'Enable', enabled ? 'disable' : 'enable'], ['Remove', 'remove']]) {
    const button = node('button', 'button ' + (action === 'remove' ? 'button-warning' : 'button-secondary'), label);
    button.type = 'button';
    button.disabled = busy;
    button.addEventListener('click', () => runLibraryAction(folder => method(folder, id, action)));
    actions.append(button);
  }
  return actions;
}

function createInstallRow(record, busy) {
  const row = document.createElement('article');
  row.className = 'install-item';

  const icon = document.createElement('span');
  icon.className = 'install-icon';
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = '✓';

  const copy = document.createElement('div');
  copy.className = 'install-copy';
  const title = document.createElement('div');
  title.className = 'install-name';
  title.textContent = record.title;
  const meta = document.createElement('div');
  const count = record.files?.length || 0;
  meta.className = 'install-version';
  const edition = record.edition ? editionName(record.edition) : 'GTA V';
  meta.textContent = (record.disabled ? 'Disabled' : 'Enabled') + ' · ' + edition + ' · ' + count + ' managed files';
  copy.append(title, meta);
  row.append(icon, copy);
  if (lastSnapshot?.mods.some(mod => record.modId === mod.id || record.id.startsWith(mod.id + '-'))) {
    row.append(modControls(desktop.changeCatalogMod, record.id, !record.disabled, busy));
  }
  return row;
}

function selectedFolderScan() {
  return folderScan && folderScan.folder === lastSnapshot?.game.folder ? folderScan : null;
}

function renderLibraryRows(installed, scan, game, busy) {
  const query = $('#library-search').value.trim().toLowerCase();
  const contains = value => value.toLowerCase().includes(query);
  const matchingInstalls = installed.filter(record => contains(record.title) || record.files.some(file => contains(file.relativePath)));
  const managedPaths = new Set(installed.flatMap(record => record.files.map(file => file.relativePath.toLowerCase())));
  const detected = (scan?.mods || []).filter(mod => !managedPaths.has(mod.relativePath.toLowerCase()));
  const engineMods = scan?.modDropMods || [];
  const matchingDetected = detected.filter(mod => contains(mod.name) || contains(mod.relativePath) || contains(mod.kind));
  const matchingEngine = engineMods.filter(mod => contains(mod.title) || contains(mod.id));
  const hasRows = Boolean(installed.length || detected.length || engineMods.length);
  $('#library-search-form').hidden = !hasRows;
  $('#library-no-match').hidden = !hasRows || !query || Boolean(matchingInstalls.length || matchingDetected.length || matchingEngine.length);
  $('#managed-library').hidden = matchingInstalls.length === 0;
  $('#install-list').replaceChildren(...matchingInstalls.reverse().map(record => createInstallRow(record, busy)));
  $('#moddrop-library').hidden = !matchingEngine.length;
  $('#moddrop-library-list').replaceChildren(...matchingEngine.map(mod => {
    const row = node('article', 'install-item');
    const copy = node('div', 'install-copy');
    copy.append(node('div', 'install-name', mod.title), node('div', 'install-version', mod.enabled ? 'Enabled' : 'Disabled'));
    row.append(copy, modControls(desktop.changeModDropMod, mod.id, mod.enabled, busy));
    return row;
  }));
  $('#detected-mods').replaceChildren(...matchingDetected.map(mod => {
    const row = node('article', 'install-item');
    const copy = node('div');
    const icon = node('span', 'install-icon', '▤');
    icon.setAttribute('aria-hidden', 'true');
    copy.append(node('div', 'install-name', mod.name), node('div', 'install-version', mod.kind + ' · ' + mod.relativePath));
    row.append(icon, copy);
    return row;
  }));
  $('#detected-library').hidden = matchingDetected.length === 0;
  $('#empty-library').hidden = !game?.game || !scan || hasRows || Boolean(scan.count || scan.skipped.length);
}

function renderLibrary(installed, busy) {
  $('#undo-install').disabled = !installed.length || busy;
  const game = lastSnapshot?.game;
  const scan = selectedFolderScan();
  const status = $('#library-status');
  const folders = $('#library-folder');
  const choices = (scan?.folders || []).map(item => new Option(editionLabel(item.editions) + ' · ' + item.folder, item.folder));
  if (!choices.length || !game?.game) {
    const placeholder = new Option('Choose a GTA V folder', '');
    placeholder.disabled = true;
    choices.unshift(placeholder);
  }
  folders.replaceChildren(...choices);
  folders.value = choices.find(choice => choice.value.toLowerCase() === game?.folder?.toLowerCase())?.value || choices[0].value;
  folders.disabled = busy || !scan || !scan.folders.length;
  $('#add-library-folder').disabled = busy;
  $('#refresh-library').disabled = busy;
  $('#clean-game-folder').disabled = busy || !scan?.count;
  $('#restore-cleanup').hidden = !scan?.backup;
  $('#restore-cleanup').disabled = busy;
  $('#open-cleanup-backup').hidden = !scan?.backup;
  $('#open-cleanup-backup').title = scan?.backup || '';
  $('#open-verify-help').hidden = !game?.game;
  const picker = $('#profile-select');
  const lastProfile = picker.value;
  const profiles = scan ? availableProfiles : [];
  picker.replaceChildren(...(profiles.length
    ? profiles.map(profile => new Option(profile.name, profile.id))
    : [new Option('No saved profiles', '')]));
  if (profiles.some(profile => profile.id === lastProfile)) picker.value = lastProfile;
  picker.disabled = busy || !profiles.length;
  $('#apply-profile').disabled = picker.disabled;
  $('#save-profile').disabled = busy || !game?.game;
  $('#profile-name').disabled = busy || !game?.game;
  $('#disable-managed').disabled = busy || !game?.game;
  $('#check-conflicts').disabled = busy || !game?.game || !lastSnapshot?.modDrop.executable;
  renderLibraryRows(installed, scan, game, busy);
  if (cleanupPending) status.textContent = 'Checking the selected folder…';
  else if (scanError) status.textContent = scanError;
  else if (!scan) status.textContent = 'Scanning game folders…';
  else if (!game?.game) status.textContent = 'Choose a Legacy or Enhanced installation to see its mods.';
  else if (scan.skipped.length) status.textContent = 'Linked mod paths were skipped. ' + scan.skipped.join(', ');
  else status.textContent = scan.count ? scan.count + ' detected mod items can be moved to backup.' : '';
}

async function refreshLibrary() {
  if (!lastSnapshot) return;
  const ticket = ++scanRequest;
  const folder = lastSnapshot.game.folder;
  const edition = lastSnapshot.game.game?.edition;
  scanError = '';
  try {
    const [result, profiles] = await Promise.all([desktop.scanLibrary(), desktop.listProfiles().catch(() => [])]);
    if (ticket !== scanRequest || folder !== lastSnapshot.game.folder || edition !== lastSnapshot.game.game?.edition) return;
    folderScan = result;
    availableProfiles = profiles;
  } catch (error) {
    if (ticket !== scanRequest) return;
    folderScan = null;
    scanError = errorMessage(error);
  }
  render(lastSnapshot);
}

async function runLibraryAction(action) {
  const folder = lastSnapshot?.game.folder;
  if (!folder || cleanupPending) return;
  cleanupPending = true;
  render(lastSnapshot);
  await run(() => action(folder));
  cleanupPending = false;
  await refreshLibrary();
}

function renderModDrop(state, game, busy) {
  const installer = $('#moddrop-executable');
  installer.textContent = state.executable || 'Choose the mdvctl.exe file inside ModDrop V.';
  installer.title = state.executable || '';
  $('#moddrop-archive').textContent = state.archive?.filename || 'Choose a ZIP, RAR, 7Z, or OIV package.';
  $('#moddrop-choose-executable').disabled = busy;
  $('#moddrop-choose-archive').disabled = busy;
  $('#moddrop-kind').value = state.kind || 'auto';
  $('#moddrop-kind').disabled = busy;

  const canUseInstaller = Boolean(state.executable && game.game && !busy);
  $('#moddrop-preview').disabled = !canUseInstaller || !state.archive;
  $('#moddrop-install').disabled = !canUseInstaller || !state.preview?.ready;

  const preview = $('#moddrop-plan');
  preview.hidden = !state.preview?.text;
  preview.textContent = state.preview?.text || '';
  const placeholder = $('#moddrop-plan-note');
  placeholder.hidden = Boolean(state.preview?.text);
  placeholder.textContent = state.operation === 'previewing'
    ? 'ModDrop V is analyzing the archive…'
    : 'Preview the package to see the files, dependencies, and game settings it will change.';

  $('#moddrop-result').hidden = !state.result?.text;
  if (state.result?.text) {
    $('#moddrop-result-heading').textContent = state.result.title;
    $('#moddrop-result-text').textContent = state.result.text;
  }

  $('#moddrop-load-history').disabled = !canUseInstaller;
  $('#moddrop-history').hidden = !state.history;
  $('#moddrop-installed').textContent = state.history?.installed || '';
  $('#moddrop-changes').textContent = state.history?.changes || '';
  $('#moddrop-undo').disabled = !canUseInstaller || !state.history?.latest;

}

function render(snapshot) {
  if (snapshot.revision < lastSnapshot?.revision) return;
  const previous = lastSnapshot;
  lastSnapshot = snapshot;
  if (!downloads) {
    downloads = snapshot.downloads || [];
    renderQueue();
  }
  const game = snapshot.game || {};
  const gameChanged = previous?.game.folder !== game.folder || previous?.game.game?.edition !== game.game?.edition;
  const busy = Boolean(snapshot.busy || modDropRequestPending || cleanupPending);
  renderGame(game, busy);
  renderCatalog(snapshot.mods || [], snapshot.selectedMod, game);
  renderLibrary(snapshot.installations || [], busy);
  renderModDrop(snapshot.modDrop || {}, game, busy);
  renderStatus(snapshot.status);
  renderDownload(snapshot.downloadProgress);
  updateDownloadButton();

  const pending = snapshot.pending;
  $('#pending-panel').hidden = !pending;
  $('#retry-install').disabled = busy || !pending?.valid;
  if (pending) $('#pending-name').textContent = pending.valid ? pending.filename : 'Download the release again to replace this archive.';
  if (!$('#library-view').hidden && (gameChanged ||
      (!busy && (previous?.busy || previous?.downloading)))) {
    refreshLibrary();
  }
  if (gameChanged) {
    conflictRequest += 1;
    $('#conflict-report').hidden = true;
  }
}

function selectView(view, focus = false) {
  for (const [name, entry] of Object.entries(views)) {
    const active = name === view;
    $(entry.panel).hidden = !active;
    if (active) $(entry.tab).setAttribute('aria-current', 'page');
    else $(entry.tab).removeAttribute('aria-current');
  }
  if (focus) $(views[view].focus).focus();
  if (view === 'library') refreshLibrary();
  if (view === 'downloads') renderQueue();
}

$('#search-form').addEventListener('submit', event => {
  event.preventDefault();
  browse();
});
$('#mod-search').addEventListener('input', updateSearchControls);
$('#clear-search').addEventListener('click', () => {
  const search = $('#mod-search');
  search.value = '';
  search.focus();
  browse();
});
document.addEventListener('keydown', event => {
  if (!event.ctrlKey || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'k' || $('#mod-dialog').open) return;
  event.preventDefault();
  selectView('discover', true);
  $('#mod-search').select();
});
$('#mod-categories').addEventListener('click', event => {
  const button = event.target.closest('[data-category]');
  if (!button || button.dataset.category === category) return;
  chooseCategory(button);
  browse();
});
$('#mod-sort').addEventListener('change', () => browse());
$('#mod-edition').addEventListener('change', () => browse());
$('#reset-filters').addEventListener('click', () => {
  chooseCategory($('#mod-categories [data-category="all"]'));
  $('#mod-edition').value = 'all';
  browse(1, true);
});
$('#retry-catalog').addEventListener('click', () => browse(page));
$('#previous-page').addEventListener('click', () => browse(page - 1, true));
$('#next-page').addEventListener('click', () => browse(page + 1, true));
$('#mod-image').addEventListener('error', event => { event.target.hidden = true; });
$('#close-mod').addEventListener('click', () => $('#mod-dialog').close());
$('#mod-version').addEventListener('change', changeGuidedRelease);
$('#mod-dialog').addEventListener('close', () => {
  if ($('#mod-dialog').open) return;
  detailRequest += 1;
  offerRequest += 1;
  details = null;
});
$('#download-mod').addEventListener('click', runGuidedAction);
$('#nav-discover').addEventListener('click', () => selectView('discover', true));
$('#nav-install').addEventListener('click', () => selectView('install', true));
$('#nav-installed').addEventListener('click', () => selectView('library', true));
$('#nav-downloads').addEventListener('click', () => selectView('downloads', true));
$('#discover-from-library').addEventListener('click', () => selectView('discover', true));
$('#discover-from-downloads').addEventListener('click', () => selectView('discover', true));
$('#refresh-library').addEventListener('click', refreshLibrary);
$('#save-profile-form').addEventListener('submit', event => {
  event.preventDefault();
  const name = $('#profile-name').value;
  if (name.trim()) runLibraryAction(folder => desktop.saveProfile(folder, name));
});
$('#apply-profile').addEventListener('click', () => {
  const id = $('#profile-select').value;
  if (id) runLibraryAction(folder => desktop.applyProfile(folder, id));
});
$('#disable-managed').addEventListener('click', () => runLibraryAction(folder => desktop.applyProfile(folder, 'disable-managed')));
$('#check-conflicts').addEventListener('click', async () => {
  const request = ++conflictRequest;
  const report = $('#conflict-report');
  report.hidden = false;
  report.textContent = 'Checking file conflicts…';
  try {
    const result = await desktop.checkConflicts();
    if (request === conflictRequest) report.textContent = result || 'No reported conflicts.';
  } catch (error) {
    if (request === conflictRequest) report.textContent = errorMessage(error);
  }
});
$('#library-search-form').addEventListener('submit', event => event.preventDefault());
$('#library-search').addEventListener('input', () => {
  if (lastSnapshot) renderLibraryRows(lastSnapshot.installations || [], selectedFolderScan(), lastSnapshot.game,
    lastSnapshot.busy || cleanupPending || modDropRequestPending);
});
$('#add-library-folder').addEventListener('click', () => run(() => desktop.pickGameFolder()).then(refreshLibrary));
$('#library-folder').addEventListener('change', event => {
  const folder = event.target.value;
  run(() => desktop.selectGameFolder(folder));
});
$('#clean-game-folder').addEventListener('click', () => runLibraryAction(desktop.cleanGameFolder));
$('#restore-cleanup').addEventListener('click', () => runLibraryAction(desktop.restoreCleanup));
$('#open-cleanup-backup').addEventListener('click', () => run(() => desktop.openCleanupBackup()));
$('#open-verify-help').addEventListener('click', () => run(() => desktop.openVerifyHelp()));
$('#choose-folder').addEventListener('click', () => run(() => desktop.pickGameFolder()));
$('#check-game-health').addEventListener('click', () => runModDrop(() => desktop.checkGameHealth()));
$('#edition-select').addEventListener('change', event => run(() => desktop.selectEdition(event.target.value)));
$('#retry-install').addEventListener('click', () => run(() => desktop.retryInstall()));
$('#undo-install').addEventListener('click', () => run(() => desktop.undo()).then(refreshLibrary));
$('#moddrop-choose-executable').addEventListener('click', () => runModDrop(() => desktop.chooseModDropExecutable()));
$('#moddrop-choose-archive').addEventListener('click', () => runModDrop(() => desktop.chooseModDropArchive()));
$('#moddrop-kind').addEventListener('change', event => {
  const kind = event.target.value;
  runModDrop(() => desktop.selectModDropKind(kind));
});
$('#moddrop-preview').addEventListener('click', () => runModDrop(() => desktop.previewModDrop()));
$('#moddrop-install').addEventListener('click', () => runModDrop(() => desktop.installModDrop()));
$('#moddrop-load-history').addEventListener('click', () => runModDrop(() => desktop.loadModDropHistory()));
$('#moddrop-undo').addEventListener('click', () => runModDrop(() => desktop.undoModDrop()));
$('#play-story').addEventListener('click', () => run(() => desktop.launchStory()));
$('#support-link').addEventListener('click', () => run(() => desktop.openSupport()));
$('#open-download-folder').addEventListener('click', () => run(() => desktop.openDownloads()));

desktop.onSnapshot(render);
desktop.onDownloadProgress(renderDownload);
desktop.onDownloadJobs(jobs => {
  downloads = jobs;
  renderQueue();
  updateDownloadButton();
});
desktop.getSnapshot().then(render).catch(showError);
browse();
