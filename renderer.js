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
let statusTimer;
let currentProgress = null;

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
  const message = status?.text || 'Ready';
  const kind = status?.kind || 'quiet';
  const bar = $('#app-status');
  if ($('#status-text').textContent === message && $('#status-led').dataset.state === kind) return;
  clearTimeout(statusTimer);
  $('#status-text').textContent = message;
  $('#status-led').dataset.state = kind;
  const setup = $('#setup-dialog').open;
  $('#setup-status').textContent = setup && message !== 'Ready' ? message : '';
  bar.hidden = setup || message === 'Ready';
  if (kind !== 'busy' && kind !== 'error') {
    statusTimer = setTimeout(() => { bar.hidden = true; }, 5500);
  }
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
  preview.append(image, node('span', 'mod-card-category', mod.category));

  const copy = node('span', 'mod-card-copy');
  const title = node('span', 'mod-card-title', mod.title);
  title.title = mod.title;
  const edition = node('span', 'mod-edition-tag', editionLabel(mod.editions));
  edition.dataset.listed = String(Boolean(mod.editions?.length));
  const byline = node('span', 'mod-card-byline', [mod.author, mod.version].filter(Boolean).join(' · '));
  byline.title = byline.textContent;
  const meta = node('span', 'mod-card-meta');
  meta.append(byline, edition);
  copy.append(title, meta);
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
  $('#any-edition').hidden = state !== 'empty' || $('#mod-edition').value === 'all';
}

function updateSearchControls() {
  const hasQuery = Boolean($('#mod-search').value);
  $('#clear-search').hidden = !hasQuery;
  $('#search-shortcut').hidden = hasQuery;
  $('#reset-filters').hidden = !hasQuery && category === 'all' && $('#mod-edition').value === 'all';
}

function setResultsLayout(layout) {
  $('#catalog-results').dataset.layout = layout;
  $('#grid-mode').setAttribute('aria-pressed', String(layout === 'grid'));
  $('#list-mode').setAttribute('aria-pressed', String(layout === 'list'));
  localStorage.setItem('results-layout', layout);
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
  const title = query ? (category === 'all' ? 'Results' : label) + ' for “' + query + '”' : label;
  heading.textContent = title;
  heading.title = title;
  grid.setAttribute('aria-busy', 'true');
  grid.replaceChildren();
  $('#catalog-pagination').hidden = true;
  $('#catalog-continuation').hidden = true;
  catalogFeedback(edition === 'all' ? 'Loading mods…' : 'Finding mods that match your edition…', 'loading');
  $('#discover-view').scrollTop = 0;
  if (focusHeading) heading.focus({ preventScroll: true });
  try {
    const listing = await desktop.listMods({ category, query, edition, sort: $('#mod-sort').value, page: targetPage });
    if (token !== listingRequest) return;
    grid.replaceChildren(...listing.entries.map(modCard));
    let emptyMessage = query ? 'No mods matched your search.' : 'No mods in this category.';
    if (edition !== 'all') {
      emptyMessage = listing.canContinue ? 'No matching mods found so far.' : 'No more mods match this edition filter.';
    }
    catalogFeedback(listing.entries.length ? '' : emptyMessage, 'empty');
    page = listing.page;
    $('#catalog-pagination').hidden = page <= 1 && !listing.more;
    $('#page-number').textContent = 'Page ' + page;
    $('#previous-page').disabled = page <= 1;
    $('#next-page').disabled = !listing.more;
    $('#catalog-continuation').hidden = !listing.canContinue;
    if (focusHeading) $('.results-toolbar').scrollIntoView({ block: 'start' });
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
  $('#retry-details').hidden = true;
  $('#retry-details').onclick = () => openDetails(mod, jobId);
  $('#install-guide-plan').open = false;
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
    $('.release-info').scrollTop = 0;
    $('#mod-version').replaceChildren(...details.releases.map((release, index) => {
      const label = [release.version + (release.current && release.version !== 'Current release' ? ' (current)' : ''), release.size];
      return new Option(label.filter(Boolean).join(' · '), String(index));
    }));
    if (mod.version && mod.id && !jobId) {
      const reviewedIndex = details.releases.findIndex(release => release.reviewedBuilds && release.version === mod.version);
      if (reviewedIndex >= 0) $('#mod-version').selectedIndex = reviewedIndex;
    }
    changeGuidedRelease();
  } catch (error) {
    if (token !== detailRequest || !dialog.open) return;
    $('#mod-detail-status').textContent = errorMessage(error);
    $('#retry-details').hidden = false;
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
  $('#install-guide-plan').open = false;
  $('.release-info').scrollTop = 0;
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

function transferLabel(progress) {
  const values = [downloadStages[progress.state] || 'Preparing'];
  if (typeof progress.percent === 'number') values.push(progress.percent + '%');
  const size = transferSize(progress);
  if (size) values.push(size);
  return values.join(' · ');
}

function transferSize(progress) {
  if (progress.total > 0) return sizeLabel(progress.received) + ' / ' + sizeLabel(progress.total);
  return progress.received > 0 ? sizeLabel(progress.received) : '';
}

function updateProgress(bar, percent) {
  if (typeof percent === 'number') bar.value = percent;
  else bar.removeAttribute('value');
}

function renderQueueProgress(job) {
  const row = $('#download-list').querySelector('[data-job-id="' + job.id + '"]');
  if (!row) return;
  const bar = row.querySelector('progress');
  const active = ['preparing', 'downloading'].includes(job.state);
  bar.hidden = !active;
  const progress = currentProgress?.jobId === job.id ? currentProgress : job;
  updateProgress(bar, progress.percent);
  const state = downloadStages[job.state];
  let label = job.message || state;
  if (job.state === 'failed' && job.message) label = state + ' · ' + job.message;
  row.querySelector('.install-version').textContent = active ? transferLabel(progress) : label;
}

function rowIcon(name, enabled = false) {
  const icon = node('span', 'install-icon');
  icon.dataset.enabled = String(enabled);
  const source = $('#row-icons').content.querySelector('[data-lucide="' + name + '"]');
  icon.append(source.cloneNode(true));
  return icon;
}

function renderQueue() {
  const jobs = downloads || [];
  $('#empty-downloads').hidden = Boolean(jobs.length || lastSnapshot?.pending);
  const active = jobs.filter(job => ['queued', 'preparing', 'downloading', 'ready'].includes(job.state)).length;
  $('#queue-count').textContent = active;
  $('#queue-count').hidden = !active;
  $('#download-list').replaceChildren(...[...jobs].reverse().map(job => {
    const row = node('article', 'install-item queue-row');
    row.dataset.jobId = job.id;
    row.dataset.state = job.state;
    const copy = node('div', 'install-copy');
    const bar = node('progress', 'queue-progress');
    bar.max = 100;
    bar.setAttribute('aria-label', job.title + ' download progress');
    copy.append(node('div', 'install-name', job.title + ' · ' + job.version), node('div', 'install-version'), bar);
    row.append(rowIcon(job.state === 'installed' ? 'check' : 'file-archive', job.state === 'installed'), copy);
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
  currentProgress = progress;
  const panel = $('#download-panel');
  const bar = $('#download-bar');
  const title = $('#download-title');
  panel.hidden = !['preparing', 'downloading', 'paused', 'interrupted'].includes(progress.state);
  title.textContent = progress.title;
  title.title = progress.filename || progress.title;
  $('#download-percent').textContent = typeof progress.percent === 'number' ? progress.percent + '%' : '';
  updateProgress(bar, progress.percent);
  const stage = downloadStages[progress.state];
  if ($('#download-stage').textContent !== stage) $('#download-stage').textContent = stage;
  $('#download-size').textContent = transferSize(progress);
  const queueJob = downloads?.find(job => job.id === progress.jobId);
  if (queueJob && queueJob.state === 'downloading') {
    Object.assign(queueJob, { percent: progress.percent, received: progress.received, total: progress.total });
    renderQueueProgress(queueJob);
  }
  const chosen = chosenDownload();
  if (chosen?.id === progress.jobId) renderGuideStatus(chosen);
}

function renderGuideStatus(job) {
  const status = $('#install-guide-status');
  const review = guideReview?.id === job?.id ? guideReview : null;
  const bar = $('#guide-progress');
  const progress = currentProgress?.jobId === job?.id ? currentProgress : job;
  const transferring = ['preparing', 'downloading'].includes(job?.state);
  bar.hidden = !transferring;
  if (transferring) updateProgress(bar, progress.percent);
  let message = job?.message || '';
  if (job?.state === 'queued') message = 'Waiting for the active download.';
  if (transferring) message = transferLabel(progress);
  if (review?.ready) message = 'Check the changes above before installing.';
  if (guidePending && job?.state === 'ready') message = review?.ready ? 'Installing mod…' : 'Checking the archive…';
  if (guidePending && lastSnapshot?.modDrop.settingUp) message = 'Downloading and verifying the official ModDrop V package…';
  message = guideError || review?.warning || message;
  status.dataset.state = guideError || job?.state === 'failed' ? 'error' : review?.warning && !review.installed ? 'warning' : job?.state;
  if (status.textContent !== message) status.textContent = message;
}

function updateDownloadButton() {
  const release = chosenRelease();
  const job = chosenDownload();
  const review = guideReview?.id === job?.id ? guideReview : null;
  const plan = review?.folder ? review : guideOffer;
  const files = review ? review.files : guideOffer?.files;
  const jobWaiting = ['queued', 'preparing', 'downloading'].includes(job?.state);
  const button = $('#download-mod');
  const installed = Boolean(review?.installed);
  $('#view-library').hidden = !installed;
  button.hidden = installed;
  $('#mod-download-note').hidden = installed;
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
  renderGuideStatus(job);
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
      const id = await desktop.downloadRelease(pageUrl, release.downloadPage);
      if (token === offerRequest) openedJobId = id;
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
  $('#open-setup').dataset.state = warning ? 'warning' : active ? 'ready' : 'missing';
  $('#open-setup').title = warning || 'Game setup';
  $('#dock-edition').textContent = active ? 'GTA V ' + editionName(active.edition) : 'Game setup';
  $('#dock-build').textContent = warning ? 'Check setup' : active ? 'Build ' + active.version : 'Choose folder';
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
    $('#reviewed-dialog').close();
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

  const icon = rowIcon(record.disabled ? 'box' : 'check', !record.disabled);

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
    row.append(rowIcon(mod.enabled ? 'check' : 'box', mod.enabled), copy, modControls(desktop.changeModDropMod, mod.id, mod.enabled, busy));
    return row;
  }));
  $('#detected-mods').replaceChildren(...matchingDetected.map(mod => {
    const row = node('article', 'install-item');
    const copy = node('div');
    const icon = rowIcon('box');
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
  $('#refresh-library').disabled = busy || $('#refresh-library').ariaBusy === 'true';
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
  else status.textContent = scan.count ? scan.count + (scan.count === 1 ? ' item' : ' items') + ' detected. Cleaning moves these to a backup.' : '';
}

async function refreshLibrary() {
  if (!lastSnapshot) return;
  const ticket = ++scanRequest;
  const refresh = $('#refresh-library');
  refresh.ariaBusy = 'true';
  refresh.disabled = true;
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
  } finally {
    if (ticket === scanRequest) {
      refresh.ariaBusy = 'false';
      refresh.disabled = Boolean(lastSnapshot.busy || cleanupPending || modDropRequestPending);
    }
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
  installer.textContent = state.settingUp ? 'Downloading and verifying the official package…'
    : state.executable || 'The official package downloads automatically when you preview your first archive.';
  installer.title = state.executable || '';
  $('#moddrop-setup').hidden = Boolean(state.executable);
  $('#moddrop-setup').disabled = busy;
  $('#moddrop-archive').textContent = state.archive?.filename || 'Choose a ZIP, RAR, 7Z, or OIV package.';
  $('#moddrop-choose-executable').disabled = busy;
  $('#moddrop-choose-archive').disabled = busy;
  $('#moddrop-kind').value = state.kind || 'auto';
  $('#moddrop-kind').disabled = busy;

  const canUseInstaller = Boolean(state.executable && game.game && !busy);
  $('#moddrop-preview').disabled = !game.game || busy || !state.archive;
  $('#moddrop-install').disabled = !canUseInstaller || !state.preview?.ready;

  const preview = $('#moddrop-plan');
  preview.hidden = !state.preview?.text;
  preview.textContent = state.preview?.text || '';
  const placeholder = $('#moddrop-plan-note');
  placeholder.hidden = Boolean(state.preview?.text);
  if (state.operation === 'previewing') placeholder.textContent = 'ModDrop V is analyzing the archive…';
  else if (!game.game) placeholder.textContent = 'Choose a GTA V folder in Game setup to preview an install.';
  else if (!state.archive) placeholder.textContent = 'Choose an archive to preview the files and dependencies it will change.';
  else placeholder.textContent = 'Preview the package to check file changes before installing.';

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
  $('#empty-downloads').hidden = Boolean(downloads.length || pending);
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
  if (focus) {
    $(views[view].panel).scrollTop = 0;
    $(views[view].focus).focus({ preventScroll: true });
  }
  if (view === 'library') refreshLibrary();
  if (view === 'downloads') renderQueue();
}

$('#search-form').addEventListener('submit', event => {
  event.preventDefault();
  browse();
});
$('#mod-search').addEventListener('input', updateSearchControls);
$('#grid-mode').addEventListener('click', () => setResultsLayout('grid'));
$('#list-mode').addEventListener('click', () => setResultsLayout('list'));
setResultsLayout(localStorage.getItem('results-layout') === 'list' ? 'list' : 'grid');
$('#clear-search').addEventListener('click', () => {
  const search = $('#mod-search');
  search.value = '';
  search.focus();
  browse();
});
document.addEventListener('keydown', event => {
  if (!event.ctrlKey || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'k' || $('dialog[open]')) return;
  event.preventDefault();
  selectView('discover', true);
  $('#mod-search').select();
});
$('#mod-categories').addEventListener('click', event => {
  const button = event.target.closest('[data-category]');
  if (!button) return;
  selectView('discover');
  if (button.dataset.category === category) {
    $('#discover-view').scrollTop = 0;
    return;
  }
  chooseCategory(button);
  browse();
});
$('#mod-sort').addEventListener('change', () => browse());
$('#mod-edition').addEventListener('change', () => browse());
$('#any-edition').addEventListener('click', () => {
  $('#mod-edition').value = 'all';
  browse(1, true);
});
$('#reset-filters').addEventListener('click', () => {
  chooseCategory($('#mod-categories [data-category="all"]'));
  $('#mod-edition').value = 'all';
  $('#mod-search').value = '';
  browse();
  $('#mod-search').focus();
});
$('#retry-catalog').addEventListener('click', () => browse(page));
$('#continue-catalog').addEventListener('click', () => browse(page, true));
$('#previous-page').addEventListener('click', () => browse(page - 1, true));
$('#next-page').addEventListener('click', () => browse(page + 1, true));
$('#mod-image').addEventListener('error', event => { event.target.hidden = true; });
for (const button of document.querySelectorAll('.close-dialog')) {
  button.addEventListener('click', () => button.closest('dialog').close());
}
$('#open-reviewed').addEventListener('click', () => $('#reviewed-dialog').showModal());
$('#open-setup').addEventListener('click', () => {
  $('#setup-status').textContent = '';
  $('#setup-dialog').showModal();
});
$('#dismiss-status').addEventListener('click', () => { $('#app-status').hidden = true; });
$('#view-library').addEventListener('click', () => {
  $('#mod-dialog').close();
  $('#library-search').value = '';
  selectView('library', true);
});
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
$('#download-panel').addEventListener('click', () => selectView('downloads', true));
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
$('#moddrop-setup').addEventListener('click', () => runModDrop(() => desktop.setUpModDrop()));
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
function renderAppUpdate(update) {
  $('#update-settings').hidden = !update.supported;
  const messages = { checking: 'Checking GitHub…', current: 'You have the latest version.', available: 'Version ' + update.version + ' is available.' };
  const labels = {
    available: 'Update to ' + update.version,
    downloading: 'Downloading update · ' + update.percent + '%',
    ready: 'Install update',
    failed: 'Retry update',
    opening: 'Opening installer…'
  };
  const label = labels[update.state];
  for (const selector of ['#app-update', '#apply-app-update']) {
    const button = $(selector);
    button.hidden = !label;
    button.textContent = label || '';
    button.disabled = ['downloading', 'opening'].includes(update.state);
    button.title = update.message || '';
  }
  $('#check-app-update').disabled = ['checking', 'downloading', 'opening'].includes(update.state);
  $('#app-update-status').textContent = update.message || messages[update.state] || '';
}

for (const selector of ['#app-update', '#apply-app-update']) {
  $(selector).addEventListener('click', () => desktop.applyAppUpdate().catch(showError));
}
$('#check-app-update').addEventListener('click', () => desktop.checkAppUpdate().catch(showError));
desktop.onAppUpdate(renderAppUpdate);
desktop.getAppUpdate().then(renderAppUpdate).catch(showError);
desktop.onDownloadProgress(renderDownload);
desktop.onDownloadJobs(jobs => {
  downloads = jobs;
  renderQueue();
  updateDownloadButton();
});
desktop.getSnapshot().then(render).catch(showError);
browse();
