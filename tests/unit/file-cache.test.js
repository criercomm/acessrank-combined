import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.FILE_CACHE_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'ar-cache-test-'));
const { cachedFile, readBytes, sendFile, notChanged } = await import('../../server/lib/file-cache.js');

test('a file is read from the database once, even when asked for twice at the same moment', async () => {
  let reads = 0; const load = async () => { reads++; return Buffer.from([0, 255, 16, 10]); };
  const [a, b] = await Promise.all([cachedFile('k1', load), cachedFile('k1', load)]);
  const c = await cachedFile('k1', load);
  assert.equal(reads, 1); for (const x of [a, b, c]) assert.deepEqual([...x], [0, 255, 16, 10]);
});
test('a new key is a new file, a missing file is not remembered, and a failure is passed on', async () => {
  assert.equal((await cachedFile('k2:1', async () => Buffer.from('old'))).toString(), 'old');
  assert.equal((await cachedFile('k2:2', async () => Buffer.from('new'))).toString(), 'new');
  assert.equal(await cachedFile('k3', async () => null), null);
  assert.equal((await cachedFile('k3', async () => Buffer.from('later'))).toString(), 'later');
  await assert.rejects(cachedFile('k4', async () => { throw new Error('down'); }), /down/);
  assert.equal((await cachedFile('k4', async () => Buffer.from('back'))).toString(), 'back');
});
test('bytes come back exactly, line breaks in base64 included', async () => {
  const data = Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 7) % 256));
  const q = async () => ({ rows: [{ b: data.toString('base64').replace(/(.{76})/g, '$1\n') }] });
  assert.ok((await readBytes(q, 't', 'c', 'id = $1', ['x'])).equals(data));
  assert.equal(await readBytes(async () => ({ rows: [] }), 't', 'c', 'id = $1', ['x']), null);
});
const fake = (headers = {}) => {
  const out = { headers: {}, code: 200, body: null };
  const res = { setHeader: (k, v) => { out.headers[k] = v; }, status(c) { out.code = c; return this; }, send(b) { out.body = b; return this; }, end(b) { out.body = b ?? null; return this; } };
  const req = { headers, range: (size) => { const m = /bytes=(\d+)-(\d*)/.exec(headers.range); if (+m[1] >= size) return -1; const r = [{ start: +m[1], end: m[2] ? Math.min(+m[2], size - 1) : size - 1 }]; r.type = 'bytes'; return r; } };
  return { req, res, out };
};
test('a browser that has the file gets "not changed"; a video player gets the part it asked for', () => {
  let f = fake({ 'if-none-match': 'W/"abc"' }); assert.equal(notChanged(f.req, f.res, '"abc"'), true); assert.equal(f.out.code, 304);
  f = fake({ 'if-none-match': '"old"' }); assert.equal(notChanged(f.req, f.res, '"abc"'), false); assert.match(f.out.headers['Cache-Control'], /private, no-cache/);
  f = fake({ range: 'bytes=2-3' }); sendFile(f.req, f.res, { data: Buffer.from('abcdef'), type: 'video/mp4', tag: '"v"' });
  assert.equal(f.out.code, 206); assert.equal(f.out.body.toString(), 'cd'); assert.equal(f.out.headers['Content-Range'], 'bytes 2-3/6');
  f = fake({ range: 'bytes=9-' }); sendFile(f.req, f.res, { data: Buffer.from('abcdef'), tag: '"v"' }); assert.equal(f.out.code, 416);
});
