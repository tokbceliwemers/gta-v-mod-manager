const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const test = require('node:test');
const { extractMappedFiles, extractVerifiedTool } = require('../lib/archive');

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let value = i;
    for (let bit = 0; bit < 8; bit += 1) value = (value & 1) ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[i] = value >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function makeZip(entries) {
  const localParts = [];
  const centralParts = [];
  let localOffset = 0;
  for (const item of entries) {
    const name = Buffer.from(item.name, 'utf8');
    const content = Buffer.from(item.content || '');
    const checksum = crc32(content);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(content.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);
    localParts.push(local, content);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(content.length, 20);
    central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(name.length, 28);
    const mode = item.mode ?? 0o100644;
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(localOffset, 42);
    name.copy(central, 46);
    centralParts.push(central);
    localOffset += local.length + content.length;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const localData = Buffer.concat(localParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(localData.length, 16);
  return Buffer.concat([localData, centralDirectory, end]);
}

async function fixture(t, entries) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'gtav-archive-test-'));
  t.after(async () => {
    const tempRoot = await fs.realpath(os.tmpdir());
    assert.equal(path.dirname(root), tempRoot);
    await fs.rm(root, { recursive: true, force: true });
  });
  const archive = path.join(root, 'fixture.zip');
  await fs.writeFile(archive, makeZip(entries));
  return { root, archive };
}

function hash(text) {
  return createHash('sha256').update(text).digest('hex');
}

test('extracts verified Windows tool paths and still rejects normalized traversal', async t => {
  const tool = await fixture(t, [{ name: 'engine\\mdvctl.exe', content: 'verified executable bytes' }]);
  const staging = path.join(tool.root, 'stage');
  await extractVerifiedTool(tool.archive, staging);
  assert.equal(await fs.readFile(path.join(staging, 'engine', 'mdvctl.exe'), 'utf8'), 'verified executable bytes');

  const escape = await fixture(t, [{ name: '..\\outside.exe', content: 'invalid' }]);
  await assert.rejects(extractVerifiedTool(escape.archive, path.join(escape.root, 'stage')), /relative path|unsafe archive path/i);
  await assert.rejects(fs.access(path.join(escape.root, 'outside.exe')), { code: 'ENOENT' });
});

test('extracts only exact mapped payloads and ignores reviewed documentation', async t => {
  const payload = 'verified mod bytes';
  const temp = await fixture(t, [
    { name: 'mod/Camera.asi', content: payload },
    { name: 'README.txt', content: 'instructions only' }
  ]);
  const files = await extractMappedFiles(temp.archive, [{
    archivePath: 'mod/Camera.asi', targetPath: 'Camera.asi', sha256: hash(payload)
  }], path.join(temp.root, 'stage'));
  assert.equal(files.length, 1);
  assert.equal(files[0].targetPath, 'Camera.asi');
  assert.equal(await fs.readFile(files[0].stagedPath, 'utf8'), payload);
});

test('rejects traversal before it can write outside the staging directory', async t => {
  const temp = await fixture(t, [{ name: '../escape.txt', content: 'nope' }]);
  const staging = path.join(temp.root, 'stage');
  await assert.rejects(extractMappedFiles(temp.archive, [{
    archivePath: '../escape.txt', targetPath: 'escape.txt', sha256: hash('nope')
  }], staging), /Unsafe archive path/);
  await assert.rejects(fs.access(path.join(temp.root, 'escape.txt')), { code: 'ENOENT' });
});

test('rejects symlink entries and case-insensitive duplicate members', async t => {
  const link = await fixture(t, [{ name: 'Camera.asi', content: 'link', mode: 0o120777 }]);
  await assert.rejects(extractMappedFiles(link.archive, [{
    archivePath: 'Camera.asi', targetPath: 'Camera.asi', sha256: hash('link')
  }], path.join(link.root, 'stage')), /link or special file/);

  const duplicate = await fixture(t, [
    { name: 'Camera.asi', content: 'one' },
    { name: 'camera.asi', content: 'two' }
  ]);
  await assert.rejects(extractMappedFiles(duplicate.archive, [{
    archivePath: 'Camera.asi', targetPath: 'Camera.asi', sha256: hash('one')
  }], path.join(duplicate.root, 'stage')), /ambiguous duplicate path/);
});

test('rejects payload hash mismatches and embedded executable installers', async t => {
  const mismatch = await fixture(t, [{ name: 'Camera.asi', content: 'changed' }]);
  await assert.rejects(extractMappedFiles(mismatch.archive, [{
    archivePath: 'Camera.asi', targetPath: 'Camera.asi', sha256: hash('reviewed')
  }], path.join(mismatch.root, 'stage')), /Payload hash did not match/);

  const executable = await fixture(t, [{ name: 'setup.exe', content: 'not run' }]);
  await assert.rejects(extractMappedFiles(executable.archive, [{
    archivePath: 'Camera.asi', targetPath: 'Camera.asi', sha256: hash('payload')
  }], path.join(executable.root, 'stage')), /will not run/);
});
