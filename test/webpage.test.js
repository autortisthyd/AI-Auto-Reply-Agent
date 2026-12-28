import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { htmlToText, isPublicAddress, readPage } from '../src/webpage.js';

test('only public addresses may be opened', () => {
  for (const address of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::ffff:127.0.0.1', 'fe80::1', 'fd00::1', '64:ff9b::7f00:1', '2002:7f00:1::', '2001::1', '2001:0:1::', 'not-an-address']) {
    assert.equal(isPublicAddress(address), false, address);
  }
  for (const address of ['8.8.8.8', '104.198.14.52', '2606:4700::1111', '2001:4860:4860::8888', '2400:cb00::1']) assert.equal(isPublicAddress(address), true, address);
});

test('a page becomes plain text', () => {
  const { title, text } = htmlToText('<title>Price &amp; list</title><script>var a = "<p>no</p>";</script><style>p{}</style><h1>PPF</h1><table><tr><td>Swift</td><td>&#8377;50,000</td></tr></table><p>5&nbsp;years<br>warranty</p>');
  assert.equal(title, 'Price & list');
  assert.equal(text, 'PPF\nSwift | ₹50,000\n5 years\nwarranty');
});

test('links are followed, and private ones are refused', async (t) => {
  const words = 'Ceramic coating comes with a five year warranty. '.repeat(4);
  const server = http.createServer((req, res) => {
    if (req.url === '/old') { res.writeHead(302, { location: '/page' }).end(); return; }
    if (req.url === '/loop') { res.writeHead(302, { location: '/loop' }).end(); return; }
    if (req.url === '/file') { res.writeHead(302, { location: 'file:///etc/passwd' }).end(); return; }
    if (req.url === '/empty') { res.setHeader('content-type', 'text/html'); res.end('<div id="app"></div>'); return; }
    if (req.url === '/image') { res.setHeader('content-type', 'image/png'); res.end('x'); return; }
    if (req.url === '/huge') { res.setHeader('content-type', 'text/plain'); res.end('x'.repeat(11 * 1024 * 1024)); return; }
    if (req.url === '/missing') { res.writeHead(404).end(); return; }
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(`<title>Warranty</title><p>${words}</p>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const at = (path) => `http://127.0.0.1:${server.address().port}${path}`;
  const local = { allowAddress: () => true };
  const page = await readPage(at('/old'), local);
  assert.equal(page.name, 'Warranty');
  assert.match(page.text, /\/page\nCeramic coating/);
  for (const [path, message] of [['/loop', /could not be opened/], ['/file', /could not be opened/], ['/huge', /could not be opened/], ['/empty', /No readable text/], ['/image', /not a page/], ['/missing', /error 404/]]) {
    await assert.rejects(readPage(at(path), local), message, path);
  }
  await assert.rejects(readPage(at('/page')), /could not be opened/);
  await assert.rejects(readPage(`http://localhost:${server.address().port}/page`), /could not be opened/, 'a name that leads to a private address');
});
