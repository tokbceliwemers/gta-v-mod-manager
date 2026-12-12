const fs = require('node:fs/promises');
const { createWriteStream } = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

async function downloadVerifiedDependency(dependency, destination, options = {}) {
  const maxBytes = options.maxBytes || 64 * 1024 * 1024;
  const allowedOrigins = new Set(dependency.sourceOrigins || []);
  let current = new URL(dependency.sourceUrl);
  if (current.protocol !== 'https:' || !allowedOrigins.has(current.origin)) {
    throw new Error('The dependency source is not in the reviewed HTTPS allowlist.');
  }
  await fs.mkdir(path.dirname(destination), { recursive: true });
  const tempPath = `${destination}.part`;
  await fs.rm(tempPath, { force: true });
  const fetchArchive = options.fetchArchive || fetch;
  const signal = AbortSignal.timeout(options.timeoutMs || 60_000);
  const headers = dependency.sourceReferrer
    ? { Referer: dependency.sourceReferrer, Accept: 'application/zip, application/octet-stream, */*' }
    : { 'User-Agent': 'GTAV-Mod-Manager/1.0' };
  let response;
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    response = await fetchArchive(current.href, {
      redirect: 'manual', headers, referrer: dependency.sourceReferrer, signal
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location) throw new Error('The official dependency release returned an invalid redirect.');
      const next = new URL(location, current);
      if (next.protocol !== 'https:' || next.username || next.password || !allowedOrigins.has(next.origin)) {
        throw new Error(`The dependency release redirected to an unapproved host: ${next.origin}`);
      }
      await response.body?.cancel();
      current = next;
      continue;
    }
    break;
  }
  if (!response || response.status < 200 || response.status >= 300 || !response.body) {
    throw new Error(`Could not download the official dependency release (HTTP ${response?.status || 'unknown'}).`);
  }
  const lengthHeader = Number(response.headers.get('content-length') || 0);
  if (lengthHeader > maxBytes) throw new Error('The official dependency archive is larger than the allowed size.');
  const hash = createHash('sha256');
  let bytes = 0;
  const meter = new Transform({
    transform(chunk, encoding, callback) {
      bytes += chunk.length;
      if (bytes > maxBytes) return callback(new Error('Dependency download exceeded its size limit.'));
      hash.update(chunk);
      options.onProgress?.(bytes, lengthHeader);
      callback(null, chunk);
    }
  });
  try {
    await pipeline(Readable.fromWeb(response.body), meter, createWriteStream(tempPath, { flags: 'wx' }));
    if (options.expectedBytes && bytes !== options.expectedBytes) {
      throw new Error('The download size did not match the published release.');
    }
    const actual = hash.digest('hex');
    if (actual.toLowerCase() !== dependency.archiveSha256.toLowerCase()) {
      throw new Error('The downloaded dependency hash did not match the reviewed release.');
    }
    await fs.rename(tempPath, destination);
    return { path: destination, sha256: actual, bytes };
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

module.exports = { downloadVerifiedDependency };
