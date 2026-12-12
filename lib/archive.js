const fs = require('node:fs/promises');
const path = require('node:path');
const { createWriteStream } = require('node:fs');
const { createHash } = require('node:crypto');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const yauzl = require('yauzl');

const DEFAULT_LIMITS = {
  maxArchiveBytes: 512 * 1024 * 1024,
  maxEntries: 2000,
  maxEntryBytes: 128 * 1024 * 1024,
  maxTotalUncompressedBytes: 512 * 1024 * 1024,
  maxCompressionRatio: 1000
};

const BLOCKED_ARCHIVE_EXTENSIONS = new Set([
  '.exe', '.msi', '.bat', '.cmd', '.ps1', '.psm1', '.vbs', '.reg', '.lnk'
]);

function validateMemberPath(memberPath) {
  if (typeof memberPath !== 'string' || !memberPath || memberPath.includes('\0')) {
    throw new Error('The archive contains an invalid member path.');
  }
  if (memberPath.includes('\\') || memberPath.startsWith('/') || /^[a-z]:/i.test(memberPath)) {
    throw new Error(`Unsafe archive path: ${memberPath}`);
  }
  const isDirectory = memberPath.endsWith('/');
  const parts = (isDirectory ? memberPath.slice(0, -1) : memberPath).split('/');
  if (!parts.length || parts.some(part => !part || part === '.' || part === '..')) {
    throw new Error(`Unsafe archive path: ${memberPath}`);
  }
  for (const part of parts) {
    if (part.length > 255 || /[<>:"|?*\x00-\x1f]/.test(part) || /[. ]$/.test(part) ||
        /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)) {
      throw new Error(`Invalid Windows path component in archive: ${memberPath}`);
    }
  }
  return { normalized: parts.join('/'), isDirectory };
}

function entryMode(entry) {
  return (entry.externalFileAttributes >>> 16) & 0xffff;
}

function rejectSpecialEntry(entry, normalized) {
  const mode = entryMode(entry);
  const type = mode & 0o170000;
  if (type === 0o120000 || type === 0o060000 || type === 0o020000 || type === 0o010000) {
    throw new Error(`The archive contains a link or special file: ${normalized}`);
  }
  if (entry.generalPurposeBitFlag & 0x1) {
    throw new Error(`Encrypted ZIP entries are not supported: ${normalized}`);
  }
}

function openZip(archivePath, { strictFileNames = true } = {}) {
  return new Promise((resolve, reject) => {
    yauzl.open(archivePath, {
      lazyEntries: true,
      decodeStrings: true,
      strictFileNames,
      validateEntrySizes: true
    }, (error, zipFile) => error ? reject(error) : resolve(zipFile));
  });
}

async function extractMappedFiles(archivePath, mappings, outputDirectory, limits = {}) {
  const config = { ...DEFAULT_LIMITS, ...limits };
  const archiveStat = await fs.stat(archivePath);
  if (!archiveStat.isFile() || archiveStat.size > config.maxArchiveBytes) {
    throw new Error('The release archive is missing or larger than the allowed size.');
  }
  if (!Array.isArray(mappings) || mappings.length === 0) {
    throw new Error('The verified release has no declared payload files.');
  }

  const expected = new Map();
  for (const mapping of mappings) {
    const parsed = validateMemberPath(mapping.archivePath);
    if (parsed.isDirectory || parsed.normalized !== mapping.archivePath) {
      throw new Error(`Invalid catalog archive member: ${mapping.archivePath}`);
    }
    if (!/^[a-f0-9]{64}$/i.test(mapping.sha256 || '')) {
      throw new Error(`The catalog is missing a payload hash for ${mapping.archivePath}.`);
    }
    const key = parsed.normalized.toLowerCase();
    if (expected.has(key)) throw new Error(`Duplicate catalog member: ${mapping.archivePath}`);
    expected.set(key, { ...mapping, normalized: parsed.normalized });
  }

  await fs.mkdir(outputDirectory, { recursive: true });
  const zip = await openZip(archivePath);
  return new Promise((resolve, reject) => {
    const seen = new Map();
    const found = new Set();
    const extracted = [];
    let entryCount = 0;
    let totalSize = 0;
    let failed = false;

    const fail = error => {
      if (failed) return;
      failed = true;
      try { zip.close(); } catch { /* already closed */ }
      reject(error);
    };

    zip.on('error', fail);
    zip.on('entry', entry => {
      if (failed) return;
      (async () => {
        entryCount += 1;
        if (entryCount > config.maxEntries) throw new Error('The archive contains too many entries.');
        const { normalized, isDirectory } = validateMemberPath(entry.fileName);
        rejectSpecialEntry(entry, normalized);

        const key = normalized.toLowerCase();
        const previous = seen.get(key);
        if (previous) {
          if (previous.name !== normalized || !previous.isDirectory || !isDirectory) {
            throw new Error(`The archive contains an ambiguous duplicate path: ${normalized}`);
          }
        } else {
          seen.set(key, { name: normalized, isDirectory });
        }

        if (!Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize < 0 ||
            !Number.isSafeInteger(entry.compressedSize) || entry.compressedSize < 0) {
          throw new Error(`Invalid ZIP entry size: ${normalized}`);
        }
        if (entry.uncompressedSize > config.maxEntryBytes) {
          throw new Error(`ZIP entry is larger than the allowed size: ${normalized}`);
        }
        totalSize += entry.uncompressedSize;
        if (totalSize > config.maxTotalUncompressedBytes) {
          throw new Error('The archive expands beyond the allowed size.');
        }
        if (entry.uncompressedSize > 1024 * 1024 &&
            entry.uncompressedSize / Math.max(1, entry.compressedSize) > config.maxCompressionRatio) {
          throw new Error(`Suspicious compression ratio in archive entry: ${normalized}`);
        }
        if (!isDirectory && BLOCKED_ARCHIVE_EXTENSIONS.has(path.posix.extname(normalized).toLowerCase())) {
          throw new Error(`The archive includes a program or script that the manager will not run: ${normalized}`);
        }

        const mapping = expected.get(key);
        if (!mapping) {
          zip.readEntry();
          return;
        }
        if (isDirectory || normalized !== mapping.normalized) {
          throw new Error(`Archive member spelling does not match the reviewed recipe: ${normalized}`);
        }
        if (found.has(key)) throw new Error(`The archive repeats a required payload: ${normalized}`);

        const outputPath = path.join(outputDirectory, `payload-${String(extracted.length).padStart(3, '0')}.bin`);
        const input = await new Promise((res, rej) => {
          zip.openReadStream(entry, (error, stream) => error ? rej(error) : res(stream));
        });
        const hash = createHash('sha256');
        let bytes = 0;
        const meter = new Transform({
          transform(chunk, encoding, callback) {
            bytes += chunk.length;
            if (bytes > config.maxEntryBytes) return callback(new Error('Expanded entry exceeded its size limit.'));
            hash.update(chunk);
            callback(null, chunk);
          }
        });
        await pipeline(input, meter, createWriteStream(outputPath, { flags: 'wx' }));
        if (bytes !== entry.uncompressedSize) throw new Error(`ZIP size mismatch: ${normalized}`);
        const digest = hash.digest('hex');
        if (digest.toLowerCase() !== mapping.sha256.toLowerCase()) {
          throw new Error(`Payload hash did not match the catalog: ${normalized}`);
        }
        found.add(key);
        extracted.push({
          archivePath: normalized,
          targetPath: mapping.targetPath,
          stagedPath: outputPath,
          sha256: digest
        });
        zip.readEntry();
      })().catch(fail);
    });
    zip.on('end', () => {
      if (failed) return;
      const missing = [...expected.keys()].filter(key => !found.has(key));
      if (missing.length) {
        fail(new Error(`The release is missing a required payload: ${expected.get(missing[0]).archivePath}`));
        return;
      }
      resolve(extracted);
    });
    zip.readEntry();
  });
}

// The caller must verify the whole publisher archive before extracting any executable.
async function extractVerifiedTool(archivePath, emptyDirectory) {
  // The official Windows ZIP uses backslashes. yauzl normalizes them before path validation.
  const zip = await openZip(archivePath, { strictFileNames: false });
  const seen = new Set();
  let total = 0;
  try {
    if (zip.entryCount > DEFAULT_LIMITS.maxEntries) throw new Error('The tool archive contains too many entries.');
    for await (const entry of zip.eachEntry()) {
      const { normalized, isDirectory } = validateMemberPath(entry.fileName);
      rejectSpecialEntry(entry, normalized);
      const key = normalized.toLowerCase();
      if (seen.has(key)) throw new Error('The tool archive repeats a path.');
      seen.add(key);
      const destination = path.join(emptyDirectory, normalized);
      if (isDirectory) {
        await fs.mkdir(destination, { recursive: true });
        continue;
      }
      total += entry.uncompressedSize;
      if (total > DEFAULT_LIMITS.maxTotalUncompressedBytes || entry.uncompressedSize > DEFAULT_LIMITS.maxEntryBytes) {
        throw new Error('The tool archive exceeds its size limit.');
      }
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await pipeline(await zip.openReadStreamPromise(entry), createWriteStream(destination, { flags: 'wx' }));
    }
  } finally {
    zip.close();
  }
}

module.exports = { DEFAULT_LIMITS, extractMappedFiles, extractVerifiedTool, validateMemberPath };
