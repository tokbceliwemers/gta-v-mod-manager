const assert = require('node:assert/strict');
const test = require('node:test');
const { FilteredListing } = require('../lib/filtered-listing');

const mod = (id, editions) => ({ pageUrl: '/scripts/mod-' + id, editions });

test('fills thirty-result Enhanced pages across source pages in source order without duplicates', async () => {
  const requests = [];
  const listing = new FilteredListing('enhanced', async page => {
    requests.push(page);
    if (page > 7) throw new Error('Page does not exist');
    const entries = Array.from({ length: 10 }, (_, offset) =>
      mod((page - 1) * 9 + offset, ['enhanced', 'legacy']));
    entries.splice(2, 1, mod('legacy-' + page, ['legacy']));
    return { page, entries, more: page < 7 };
  });
  const first = await listing.page(1);
  const second = await listing.page(2);
  const combined = [...first.entries, ...second.entries];
  assert.equal(first.entries.length, 30);
  assert.equal(combined.length, 57);
  assert.equal(first.more, true);
  assert.equal(second.more, false);
  assert.equal(second.canContinue, false);
  assert.equal(new Set(combined.map(item => item.pageUrl)).size, combined.length);
  assert.deepEqual(combined.map(item => Number(item.pageUrl.split('-').at(-1))),
    Array.from({ length: 64 }, (_, number) => number).filter(number => number % 9 !== 2));
  assert.equal(new Set(requests).size, requests.length);
});

test('resumes a sparse search on the same display page instead of discarding earlier matches', async () => {
  const listing = new FilteredListing('legacy', async page => ({
    page, entries: [mod(page, ['legacy'])], more: page < 5
  }), undefined, { pageSize: 3, scanLimit: 2 });
  assert.deepEqual(await listing.page(1), {
    page: 1, entries: [mod(1, ['legacy']), mod(2, ['legacy'])], more: false, canContinue: true
  });
  assert.deepEqual(await listing.page(1), {
    page: 1, entries: [mod(1, ['legacy']), mod(2, ['legacy']), mod(3, ['legacy'])], more: true, canContinue: false
  });
});
