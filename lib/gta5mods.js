const { load } = require('cheerio');

const SITE = 'https://www.gta5-mods.com';
const IMAGES = 'https://img.gta5-mods.com';
const FILES = 'https://files.gta5-mods.com';
const CATEGORIES = Object.freeze({
  all: 'All',
  tools: 'Tools',
  vehicles: 'Vehicles',
  paintjobs: 'Paint Jobs',
  weapons: 'Weapons',
  scripts: 'Scripts',
  player: 'Player',
  maps: 'Maps',
  misc: 'Misc'
});
const SORT_OPTIONS = ['latest-uploads', 'most-downloaded', 'most-liked'];

function urlAt(value, origin) {
  if (typeof value !== 'string' || !value) return null;
  try {
    const url = new URL(value, origin);
    if (url.origin === origin && !url.username && !url.password) return url;
  } catch { /* The source did not provide a usable URL. */ }
  return null;
}

function modPageUrl(value) {
  const url = urlAt(value, SITE);
  const match = url?.pathname.match(/^\/([a-z]+)\/([a-z0-9][a-z0-9._~-]*)\/?$/i);
  if (!match || match[1] === 'all' || !Object.hasOwn(CATEGORIES, match[1])) return null;
  if (SORT_OPTIONS.includes(match[2]) || ['latest', 'highest-rated', 'tags'].includes(match[2])) return null;
  return SITE + '/' + match[1] + '/' + match[2];
}

function confirmationUrl(value, pageUrl) {
  const url = urlAt(value, SITE);
  const match = url?.pathname.match(/^(\/.+)\/download\/(\d+)\/?$/);
  if (!match || modPageUrl(match[1]) !== pageUrl) return null;
  return pageUrl + '/download/' + match[2];
}

function archiveUrl(value) {
  if (!/^https:\/\//i.test(value || '')) return null;
  const url = urlAt(value, FILES);
  if (!url) return null;
  url.hash = '';
  return url.href;
}

function imageUrl(value) {
  if (!/^https:\/\//i.test(value || '')) return null;
  return urlAt(value, IMAGES)?.href || null;
}

function listingUrl(options = {}) {
  const { category, query, sort, page } = options || {};
  const scope = Object.hasOwn(CATEGORIES, category) ? category : 'all';
  const order = SORT_OPTIONS.includes(sort) ? sort : SORT_OPTIONS[0];
  const number = Number.isSafeInteger(page) && page > 1 ? page : 1;
  const term = typeof query === 'string' ? Array.from(query.trim()).slice(0, 120).join('') : '';
  if (term === '.' || term === '..') throw new Error('Enter a mod name or search term.');
  if (term) {
    const prefix = scope === 'all' ? '/search/' : '/search/' + scope + '/';
    const ranked = order === 'most-downloaded' ? '' : '/' + order;
    return SITE + prefix + encodeURIComponent(term.toWellFormed()) + ranked + (number > 1 ? '/' + number : '');
  }
  return SITE + '/' + scope + '/' + order + (number > 1 ? '/' + number : '');
}

async function fetchPage(fetchImpl, value, options, cancellation) {
  let url = urlAt(value, SITE);
  const timeout = AbortSignal.timeout(18_000);
  const signal = cancellation ? AbortSignal.any([timeout, cancellation]) : timeout;
  for (let hops = 0; hops < 4 && url; hops += 1) {
    let response;
    try {
      response = await fetchImpl(url.href, { redirect: 'manual', headers: { Accept: 'text/html' }, signal });
    } catch (error) {
      cancellation?.throwIfAborted();
      if (timeout.aborted) throw new Error('GTA5-Mods took too long to respond. Try again.');
      throw new Error('Could not connect to GTA5-Mods. Try again.', { cause: error });
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      try { url = urlAt(new URL(location || '', url).href, SITE); }
      catch { url = null; }
      if (options?.query && url?.pathname.startsWith('/all/tags/')) {
        const category = Object.hasOwn(CATEGORIES, options.category) ? options.category : 'all';
        const tag = url.pathname.split('/')[3];
        const sort = SORT_OPTIONS.includes(options.sort) ? options.sort : SORT_OPTIONS[0];
        const page = Number.isSafeInteger(options.page) && options.page > 1 ? '/' + options.page : '';
        url.pathname = '/' + category + '/tags/' + tag + '/' + sort + page;
      }
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(response.status === 404 ? 'This page is no longer available.' : 'GTA5-Mods is temporarily unavailable. Try again.');
    }
    return await htmlText(response);
  }
  throw new Error('GTA5-Mods returned an unexpected redirect. Try again.');
}

async function htmlText(response) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('GTA5-Mods returned an empty response.');
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > 4 * 1024 * 1024) {
        await reader.cancel();
        throw new Error('GTA5-Mods returned an unexpectedly large page.');
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

function compact(value, limit = 200) {
  return value.replace(/\s+/g, ' ').trim().slice(0, limit);
}

function categoryOf(pageUrl) {
  return new URL(pageUrl).pathname.split('/')[1];
}

function listedEditions(title, tags) {
  const editions = new Set();
  const explicit = title.match(/\b(?:only\s+(?:for\s+)?(?:gta\s*[v5]\s+)?(enhanced|legacy)|(enhanced|legacy)\s+only)\b/i);
  if (explicit) return [(explicit[1] || explicit[2]).toLowerCase()];
  const labels = title.match(/\[[^\]]+\]|\([^)]*\)|\bgta\s*[v5]\s+(?:enhanced|legacy)\b|\b(?:enhanced|legacy)\s+edition\b/gi) || [];
  // Paired editions can follow other text in the same bracketed label.
  const pairs = title.match(/\b(?:enhanced|legacy)\s*(?:and|[+&/|])\s*(?:enhanced|legacy)\b/gi) || [];
  for (const tag of tags) {
    if (/^(enhanced|legacy)$/i.test(tag)) editions.add(tag.toLowerCase());
  }
  for (const label of [...labels, ...pairs]) {
    const parts = label.replace(/^\[|\]$|^\(|\)$/g, '').split(/\s*(?:[+&/|,]|\band\b)\s*/i);
    for (const part of parts) {
      const match = part.trim().match(/^(?:gta\s*[v5]\s+)?(enhanced|legacy)(?:\s+(?:edition|support))?$/i);
      if (match) editions.add(match[1].toLowerCase());
    }
  }
  return [...editions];
}

function authorCompatibility(description, editions) {
  const supported = new Set(editions);
  const builds = { enhanced: [], legacy: [] };
  for (const line of description.split('\n')) {
    if (/\b(?:not|unsupported|incompatible|only planned)\b|n't\b/i.test(line)) continue;
    const claims = line.matchAll(/\b(?:supports?|compatible with|works (?:with|on)|tested on|requires?)\s+(?:both\s+)?(?:the\s+)?(?:gta\s*[v5]\s+)?(enhanced|legacy)(?:\s*(?:and|[+&/|])\s*(enhanced|legacy))?\b/gi);
    for (const [, edition, other] of claims) {
      supported.add(edition.toLowerCase());
      if (other) supported.add(other.toLowerCase());
    }
    const buildClaims = line.matchAll(/\b(?:gta\s*[v5]\s+|(?:tested on|compatible with|requires?)\s+)(enhanced|legacy)(?:\s+edition)?\s*(?:\(\s*)?(?:tested on\s+)?(?:build\s+|version\s+|v)?(1\.0\.\d+\.\d+)\b/gi);
    for (const [, edition, build] of buildClaims) {
      const key = edition.toLowerCase();
      supported.add(key);
      if (!builds[key].includes(build)) builds[key].push(build);
    }
  }
  return { editions: [...supported], builds };
}

function matchesEdition(editions, filter) {
  if (filter === 'unlisted') return editions.length === 0;
  if (filter === 'both') return editions.length === 2;
  if (filter === 'enhanced' || filter === 'legacy') return editions.includes(filter);
  return true;
}

function readListing(html, category, requestedPage = 1) {
  const $ = load(html);
  if (!$('.file-list').length) throw new Error('GTA5-Mods did not return search results. Try again.');
  const entries = new Map();
  $('.file-list .file-list-obj').each((_, element) => {
    const card = $(element);
    const link = card.find('.details .name a').first();
    const pageUrl = modPageUrl(link.attr('href'));
    const title = compact(link.text());
    if (!pageUrl || !title || entries.has(pageUrl)) return;
    const itemCategory = categoryOf(pageUrl);
    if (category && category !== 'all' && itemCategory !== category) return;
    const tags = card.find('.categories li').map((_, tag) => compact($(tag).text(), 40)).get();
    entries.set(pageUrl, {
      pageUrl, title, category: CATEGORIES[itemCategory],
      version: compact(card.find('.details .version').first().text(), 60),
      author: compact(card.find('.details .bottom a').first().text(), 80),
      image: imageUrl(card.find('.preview img').first().attr('src')),
      editions: listedEditions(title, tags)
    });
  });
  const pagination = $('.pagination[data-page][data-total]').first();
  const page = Number(pagination.attr('data-page')) || requestedPage;
  const lastPage = Number(pagination.attr('data-total')) || 1;
  return { entries: [...entries.values()], page, more: page < lastPage };
}

function readMod(html, pageUrl) {
  const $ = load(html);
  const title = compact($('meta[property="og:title"]').attr('content') || '');
  if (!title || !$('.file-description, .btn-download, .file-version-container').length) {
    throw new Error('GTA5-Mods did not return the mod details. Try again.');
  }
  const releases = new Map();
  const latest = confirmationUrl($('a.btn-download').first().attr('href'), pageUrl);
  $('.file-version-container').each((_, element) => {
    const row = $(element);
    const downloadPage = confirmationUrl(row.find('a:has(.download-version)').attr('href'), pageUrl);
    if (!downloadPage || releases.has(downloadPage)) return;
    const text = row.children('.pull-left').first().clone();
    text.find('p, i, script, style').remove();
    releases.set(downloadPage, {
      downloadPage,
      version: compact(text.text().replace(/\s*\(current\)\s*$/, ''), 70) || 'Download',
      size: compact(row.find('.file-size').first().text().replace(/^\s*,/, ''), 30)
    });
  });
  if (latest && !releases.has(latest)) releases.set(latest, { downloadPage: latest, version: 'Current release', size: '' });
  const description = $('.file-description .description-body, .file-description').first().clone();
  const body = description.find('.description-body').first();
  const copy = body.length ? body : description;
  copy.find('script, style, button').remove();
  copy.find('br').replaceWith('\n');
  copy.find('li, p').after('\n');
  const descriptionText = copy.text().replace(/[^\S\n]+/g, ' ').replace(/\n\s*\n/g, '\n\n').trim().slice(0, 18_000);
  const tags = $('#tag-list a[href^="/all/tags/"]').map((_, tag) => compact($(tag).text(), 40)).get();
  return {
    pageUrl,
    title,
    category: CATEGORIES[categoryOf(pageUrl)],
    author: compact($('.user-panel .username').first().text(), 80),
    image: imageUrl($('meta[property="og:image"]').attr('content')),
    description: descriptionText,
    compatibility: authorCompatibility(descriptionText, listedEditions(title, tags)),
    releases: [
      ...(releases.has(latest) ? [{ ...releases.get(latest), current: true }] : []),
      ...[...releases.values()].filter(release => release.downloadPage !== latest)
    ]
  };
}

function downloadBytes(received, total, complete = false) {
  const percent = complete ? 100 : total > 0 ? Math.min(99, Math.floor(100 * received / total)) : null;
  return { received, total, percent };
}

module.exports = { SITE, CATEGORIES, modPageUrl, archiveUrl, listingUrl, fetchPage, readListing, readMod, matchesEdition, downloadBytes };
