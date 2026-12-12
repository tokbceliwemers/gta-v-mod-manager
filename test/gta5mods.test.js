const assert = require('node:assert/strict');
const test = require('node:test');
const { SITE, modPageUrl, archiveUrl, listingUrl, fetchPage, readListing, readMod, matchesEdition, downloadBytes } = require('../lib/gta5mods');

test('builds site routes for native categories, sort, and search pages', () => {
  assert.equal(listingUrl({ category: 'paintjobs', page: 2 }), SITE + '/paintjobs/latest-uploads/2');
  assert.equal(listingUrl({ category: 'vehicles', query: ' Polizei & GT ', sort: 'most-downloaded', page: 3 }),
    SITE + '/search/vehicles/Polizei%20%26%20GT/3');
  assert.equal(listingUrl({ query: 'Simple Camera' }), SITE + '/search/Simple%20Camera/latest-uploads');
  assert.equal(modPageUrl('/tools/moddropv-install-any-mods-in-just-a-few-clicks.'), SITE + '/tools/moddropv-install-any-mods-in-just-a-few-clicks.');
  assert.equal(modPageUrl('https://www.gta5-mods.com:8081/scripts/example'), null);
  assert.equal(archiveUrl('https://files.gta5-mods.com.example.com/uploads/example.zip'), null);
});

test('keeps scope, sort and page when a search redirects to a site tag', async () => {
  const hits = [];
  const options = { category: 'vehicles', query: 'lamborghini', sort: 'latest-uploads', page: 3 };
  const fetchSample = async url => {
    hits.push(url);
    return hits.length === 1
      ? Response.redirect(SITE + '/all/tags/lamborghini/most-downloaded')
      : new Response('<div class="file-list"></div>');
  };
  assert.match(await fetchPage(fetchSample, listingUrl(options), options), /file-list/);
  assert.deepEqual(hits, [
    SITE + '/search/vehicles/lamborghini/latest-uploads/3',
    SITE + '/vehicles/tags/lamborghini/latest-uploads/3'
  ]);
  let requests = 0;
  await assert.rejects(fetchPage(async () => {
    requests += 1;
    return Response.redirect('https://example.com/catalog');
  }, SITE + '/all/latest-uploads'), /unexpected redirect/);
  assert.equal(requests, 1);
});

test('parses native cards and pagination from the public listing section', () => {
  const card = (href, thumbnail) => '<div class="file-list-obj"><a class="preview"><img src="' + thumbnail + '"></a>' +
    '<div class="details"><div class="name"><a href="' + href + '">Custom car</a></div>' +
    '<span class="version">1.0</span><div class="bottom"><a>Modeler</a></div></div></div>';
  const html = '<section class="file-list">' +
    card('/vehicles/custom-car', 'https://img.gta5-mods.com/cars/car.jpg') +
    card('/vehicles/another-car', 'https://example.com/tracker.png') +
    card('/scripts/change-a-car', 'https://img.gta5-mods.com/scripts/other.jpg') +
    card('https://example.com/vehicles/fake', 'https://img.gta5-mods.com/fake.jpg') +
    '</section><ul class="pagination" data-page="2" data-total="3"></ul>';
  const listing = readListing(html, 'vehicles');
  assert.deepEqual([listing.page, listing.more], [2, true]);
  assert.deepEqual(listing.entries.map(mod => mod.pageUrl), [SITE + '/vehicles/custom-car', SITE + '/vehicles/another-car']);
  assert.equal(listing.entries[0].image, 'https://img.gta5-mods.com/cars/car.jpg');
  assert.equal(listing.entries[1].image, null);
  assert.deepEqual(readListing('<div class="file-list"></div>', 'scripts').entries, []);
  assert.throws(() => readListing('<div>Try again</div>', 'scripts'), /did not return search results/);
});

test('allows only releases listed for the selected mod and returns plain text', () => {
  const modPath = '/scripts/a-mod';
  const release = (href, version) => '<div class="file-version-container">' +
    '<div class="pull-left">' + version + '<p><span class="file-size">, 3 MB</span></p></div>' +
    '<a href="' + href + '"><i class="download-version"></i></a></div>';
  const html = '<meta property="og:title" content="Example mod">' +
    '<div class="file-description"><span class="description-body">Story Mode<br>Second line<script>ignore()</script></span></div>' +
    '<a class="btn-download" href="' + modPath + '/download/12">Download</a>' +
    release(modPath + '/download/12', '2.0 <span>(current)</span>') +
    release(modPath + '/download/11', '1.0') +
    release('/scripts/different-mod/download/22', '3.0') +
    release('https://example.com' + modPath + '/download/13', '4.0');
  const mod = readMod(html, SITE + modPath);
  assert.equal(mod.description, 'Story Mode\nSecond line');
  assert.deepEqual(mod.releases, [
    { downloadPage: SITE + modPath + '/download/12', version: '2.0', size: '3 MB', current: true },
    { downloadPage: SITE + modPath + '/download/11', version: '1.0', size: '3 MB' }
  ]);
});

test('calculates real transfer percentage and reports unknown totals as indeterminate', () => {
  assert.deepEqual(downloadBytes(25, 100), { received: 25, total: 100, percent: 25 });
  assert.deepEqual(downloadBytes(27, 0), { received: 27, total: 0, percent: null });
  assert.equal(downloadBytes(100, 100).percent, 99);
  assert.equal(downloadBytes(100, 100, true).percent, 100);
  assert.equal(downloadBytes(27, 0, true).percent, 100);
});

test('filters Enhanced and Legacy together with source pagination and unknown editions', () => {
  const card = (slug, title, tags = '') => '<div class="file-list-obj"><div class="details"><div class="name">' +
    '<a href="/vehicles/' + slug + '">' + title + '</a></div></div><ul class="categories">' + tags + '</ul></div>';
  const html = '<div class="file-list">' +
    card('convertible', 'Convertible', '<li>Car</li><li>Add-On</li><li>Featured</li><li>Enhanced</li>') +
    card('pickup', 'Pickup [Legacy + Enhanced]') +
    card('coupe', 'Coupe [Add-On l Legacy / Enhanced]') +
    card('sedan', 'Sedan [Legacy only]') +
    card('textures', 'Textures [Enhanced Graphics]') +
    '</div><ul class="pagination" data-page="2" data-total="4"></ul>';
  const listing = readListing(html, 'vehicles');
  const matches = filter => listing.entries.filter(entry => matchesEdition(entry.editions, filter)).map(entry => entry.title);
  assert.deepEqual(matches('enhanced'), ['Convertible', 'Pickup [Legacy + Enhanced]', 'Coupe [Add-On l Legacy / Enhanced]']);
  assert.deepEqual(matches('legacy'), ['Pickup [Legacy + Enhanced]', 'Coupe [Add-On l Legacy / Enhanced]', 'Sedan [Legacy only]']);
  assert.deepEqual(matches('both'), ['Pickup [Legacy + Enhanced]', 'Coupe [Add-On l Legacy / Enhanced]']);
  assert.deepEqual(matches('unlisted'), ['Textures [Enhanced Graphics]']);
  assert.deepEqual([listing.page, listing.more], [2, true]);
  assert.equal(readListing('<div class="file-list"></div>', 'vehicles', 4).page, 4);
});

test('reads game builds associated with an edition without taking the mod version or unrelated tags', () => {
  const html = '<meta property="og:title" content="Camera mod">' +
    '<div class="file-description"><p>Mod release 1.0.22.7.</p>' +
    '<p>GTA V Enhanced (tested on 1.0.1158.16, Steam).</p>' +
    '<p>Compatible with GTA V Legacy build 1.0.3889.0.</p>' +
    '<p>Does not support GTA V Enhanced 1.0.9000.0.</p></div>' +
    '<a href="/all/tags/enhanced/most-downloaded">Enhanced</a>';
  const { compatibility } = readMod(html, SITE + '/scripts/camera-mod');
  assert.deepEqual(compatibility, {
    editions: ['enhanced', 'legacy'],
    builds: { enhanced: ['1.0.1158.16'], legacy: ['1.0.3889.0'] }
  });
  const unlisted = readMod('<meta property="og:title" content="Unknown edition">' +
    '<div class="file-description">Mod release 1.0.22.7.</div>' +
    '<a href="/all/tags/enhanced/most-downloaded">Enhanced</a>', SITE + '/scripts/unknown-edition');
  assert.deepEqual(unlisted.compatibility.editions, []);
});
