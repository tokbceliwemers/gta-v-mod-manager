const fs = require('node:fs/promises');
const path = require('node:path');

function normalizedUrl(value) {
  const url = new URL(value);
  url.hash = '';
  return `${url.protocol}//${url.host}${url.pathname}`.replace(/\/$/, '');
}

function validateCatalog(catalog) {
  if (catalog?.schemaVersion !== 1 || !Array.isArray(catalog.mods) || !Array.isArray(catalog.dependencies)) {
    throw new Error('The verified release catalog has an unsupported format.');
  }
  const ids = new Set();
  for (const mod of catalog.mods) {
    if (!mod.id || ids.has(mod.id)) throw new Error('The verified release catalog contains a duplicate mod id.');
    ids.add(mod.id);
    for (const url of [mod.pageUrl, mod.downloadPageUrl, mod.downloadUrl]) {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:' || parsed.hostname !== 'www.gta5-mods.com' && parsed.hostname !== 'files.gta5-mods.com') {
        throw new Error(`A mod release uses an unapproved source URL: ${url}`);
      }
    }
    if (!/^[a-f0-9]{64}$/i.test(mod.archiveSha256 || '') || !mod.payload?.length) {
      throw new Error(`The verified release catalog is incomplete for ${mod.title}.`);
    }
  }
  for (const dependency of catalog.dependencies) {
    const parsed = new URL(dependency.sourceUrl);
    if (!['https://github.com', 'https://www.dev-c.com'].includes(parsed.origin)) {
      throw new Error(`A dependency uses an unapproved source URL: ${dependency.sourceUrl}`);
    }
    if (dependency.sourceReferrer && new URL(dependency.sourceReferrer).origin !== parsed.origin) {
      throw new Error(`A dependency uses an invalid download referrer: ${dependency.sourceReferrer}`);
    }
    if (!/^[a-f0-9]{64}$/i.test(dependency.archiveSha256 || '') ||
        !/^[a-f0-9]{64}$/i.test(dependency.payloadSha256 || '')) {
      throw new Error(`The dependency catalog is incomplete for ${dependency.title}.`);
    }
  }
  return catalog;
}

async function loadCatalog(filePath) {
  return validateCatalog(JSON.parse(await fs.readFile(filePath, 'utf8')));
}

function findModByPage(catalog, pageUrl) {
  let candidate;
  try { candidate = normalizedUrl(pageUrl); } catch { return null; }
  return catalog.mods.find(mod => [mod.pageUrl, mod.downloadPageUrl]
    .some(url => normalizedUrl(url) === candidate)) || null;
}

function findModByDownload(catalog, downloadUrl) {
  let candidate;
  try { candidate = normalizedUrl(downloadUrl); } catch { return null; }
  return catalog.mods.find(mod => normalizedUrl(mod.downloadUrl) === candidate) || null;
}

function findDependency(catalog, id) {
  return catalog.dependencies.find(dependency => dependency.id === id) || null;
}

function compatibleRelease(mod, edition, build) {
  return Boolean(mod?.supportedBuilds?.[edition]?.includes(build));
}

function ensureOfficialSearchUrl(term) {
  const clean = String(term || '').trim().slice(0, 160);
  if (!clean) return 'https://www.gta5-mods.com/search';
  return `https://www.gta5-mods.com/search/${encodeURIComponent(clean)}`;
}

module.exports = {
  compatibleRelease,
  ensureOfficialSearchUrl,
  findDependency,
  findModByDownload,
  findModByPage,
  loadCatalog,
  normalizedUrl,
  validateCatalog
};
