const { matchesEdition } = require('./gta5mods');

const PAGE_SIZE = 30;
const SCAN_LIMIT = 32;
const CONCURRENCY = 4;

class FilteredListing {
  constructor(edition, loadPage, signal, { pageSize = PAGE_SIZE, scanLimit = SCAN_LIMIT } = {}) {
    this.edition = edition;
    this.loadPage = loadPage;
    this.signal = signal;
    this.pageSize = pageSize;
    this.scanLimit = scanLimit;
    this.entries = new Map();
    this.sourcePage = 1;
    this.exhausted = false;
    this.pending = null;
  }

  async page(number) {
    // Share an in-flight scan if the same query is submitted twice.
    while (this.pending) await this.pending;
    this.pending = this.scan(number);
    try { return await this.pending; }
    finally { this.pending = null; }
  }

  async scan(number) {
    const end = number * this.pageSize;
    let remaining = this.scanLimit;
    while (!this.exhausted && this.entries.size <= end && remaining > 0) {
      this.signal?.throwIfAborted();
      const count = Math.min(CONCURRENCY, remaining);
      const pages = await Promise.allSettled(Array.from({ length: count }, (_, index) =>
        this.loadPage(this.sourcePage + index, this.signal)));
      this.signal?.throwIfAborted();
      for (const result of pages) {
        if (result.status === 'rejected') throw result.reason;
        const listing = result.value;
        for (const entry of listing.entries) {
          if (matchesEdition(entry.editions, this.edition) && !this.entries.has(entry.pageUrl)) {
            this.entries.set(entry.pageUrl, entry);
          }
        }
        this.sourcePage += 1;
        this.exhausted = !listing.more || listing.page < this.sourcePage - 1;
        if (this.exhausted) break;
      }
      remaining -= count;
    }

    return {
      entries: [...this.entries.values()].slice(end - this.pageSize, end),
      page: number,
      more: this.entries.size > end,
      canContinue: !this.exhausted && this.entries.size <= end
    };
  }
}

module.exports = { FilteredListing };
