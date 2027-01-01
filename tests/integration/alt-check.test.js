import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.NODE_ENV = 'test';
process.env.SCAN_ALLOW_PRIVATE = '1';
const { runAltCheck } = await import('../../server/lib/scanner.js');
const { closeBrowser } = await import('../../server/lib/browser.js');

test('the image checker skips media fallback but still checks real gallery thumbnails', async (t) => {
  const shop = http.createServer((req, res) => {
    if (req.url !== '/') { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<!doctype html><title>Crackers</title>
      <div class="gallery">
        <video controls poster="/cumin.jpg"><img src="/cumin.jpg"></video>
        <img src="/cumin.jpg" alt="Cumin crackers, six pack">
        <audio controls><a href="/listen"><img src="/fallback.jpg"></a></audio>
        <picture><img src="/front.jpg"></picture>
        <button><img src="/play.jpg" alt=""></button>
      </div>`);
  });
  await new Promise((resolve) => shop.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await closeBrowser(); shop.close(); });

  const result = await runAltCheck(`http://127.0.0.1:${shop.address().port}/`, { maxPages: 1 });
  assert.deepEqual(result.problems.map(({ file, kind }) => [file, kind]), [
    ['front.jpg', 'missing'],
    ['play.jpg', 'empty-link'],
  ]);
  assert.equal(result.counts.total, 3);
  assert.equal(result.counts.described, 1);
  assert.equal(result.needsWork, 2);
});
