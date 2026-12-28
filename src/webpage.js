import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
import { extractText } from './documents.js';

const MAX_BYTES = 10 * 1024 * 1024;
const TIMEOUT = 15_000;
const problem = (message) => Object.assign(new Error(message), { status: 400 });

// Addresses inside a private network. A link must never make the server read from there.
const hidden = new net.BlockList();
for (const [range, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]]) hidden.addSubnet(range, bits, 'ipv4');
export function isPublicAddress(address) {
  if (net.isIPv4(address)) return !hidden.check(address, 'ipv4');
  // Ordinary public IPv6 addresses all start with 2 or 3. 2001::/23 and 2002::/16 can wrap private ones.
  return net.isIPv6(address) && /^[23]/.test(address) && !/^(2001:0?0?[01]?[0-9a-f]{0,2}:|2001::|2002:)/i.test(address);
}

// The address is checked at the moment of connecting, so it cannot change after the check.
function publicLookup(host, options, done) {
  dns.lookup(host, { ...options, all: true }, (error, found) => {
    if (error) return done(error);
    if (!found.length || !found.every(({ address }) => isPublicAddress(address))) return done(new Error('private address'));
    return options.all ? done(null, found) : done(null, found[0].address, found[0].family);
  });
}

function download(url, lookup) {
  return new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? https : http).get(url, {
      lookup, signal: AbortSignal.timeout(TIMEOUT),
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; ReplyDesk)', accept: 'text/html,application/pdf,text/plain', 'accept-encoding': 'gzip, br' },
    }, (response) => {
      const { statusCode: status, headers } = response;
      if (status >= 300 && status < 400 && headers.location) {
        response.destroy();
        return resolve({ next: headers.location });
      }
      const unzip = { gzip: zlib.createGunzip, br: zlib.createBrotliDecompress }[headers['content-encoding']]?.();
      const body = unzip ? response.pipe(unzip) : response;
      const chunks = [];
      let size = 0;
      body.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BYTES) { response.destroy(); reject(new Error('too large')); } else chunks.push(chunk);
      });
      body.on('end', () => resolve({ status, type: headers['content-type'] ?? '', body: Buffer.concat(chunks) }));
      body.on('error', reject);
      return response.on('error', reject);
    });
    request.on('error', reject);
  });
}

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', hellip: '…', bull: '•', copy: '©', reg: '®', trade: '™', deg: '°', times: '×' };
const decode = (text) => text.replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi, (whole, number, hex, name) => {
  const code = number ? Number(number) : hex ? parseInt(hex, 16) : null;
  if (code !== null) return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  return NAMED[name.toLowerCase()] ?? whole;
});

export function htmlToText(html) {
  const title = decode(/<title[^>]*>([^<]*)/i.exec(html)?.[1] ?? '').replace(/\s+/g, ' ').trim();
  const text = decode(html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|head|title|iframe)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/\s+/g, ' ')
    .replace(/<\/t[dh]\s*>/gi, ' | ')
    .replace(/<(?:br|\/?(?:p|div|h[1-6]|li|ul|ol|tr|table|section|article|header|footer|main|nav|details|summary|dt|dd|blockquote))\b[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, ''))
    .split('\n').map((line) => line.replace(/\s+/g, ' ').replace(/^[\s|]+|[\s|]+$/g, '')).filter(Boolean).join('\n');
  return { title, text };
}

// Reads the words on a public web page, or in a PDF or text file behind a link.
export async function readPage(link, { lookup = publicLookup, allowAddress = isPublicAddress } = {}) {
  let url = new URL(link);
  let page;
  try {
    for (let hops = 0; ; hops++) {
      const host = url.hostname.replace(/^\[|\]$/g, '');
      if (!['http:', 'https:'].includes(url.protocol) || (net.isIP(host) && !allowAddress(host))) throw new Error('not allowed');
      page = await download(url, lookup);
      if (!page.next) break;
      if (hops >= 5) throw new Error('too many redirects');
      url = new URL(page.next, url);
    }
  } catch {
    throw problem(`This link could not be opened: ${link}`);
  }
  if (page.status !== 200) throw problem(`This link did not open (error ${page.status}): ${link}`);
  const name = `${url.hostname.replace(/^www\./, '')}${url.pathname}`.replace(/\/$/, '').slice(0, 200);
  if (/application\/pdf/i.test(page.type)) return { name, text: await extractText('page.pdf', page.body) };
  if (!/^text\/|html/i.test(page.type)) throw problem(`This link is not a page with text: ${link}`);
  const charset = /charset=["']?([\w-]+)/i.exec(page.type)?.[1] ?? 'utf-8';
  let words;
  try { words = new TextDecoder(charset).decode(page.body); } catch { words = page.body.toString('utf8'); }
  const { title, text } = /html/i.test(page.type) ? htmlToText(words) : { title: '', text: words.trim() };
  if (text.length < 80) throw problem(`No readable text was found at ${link}. Open it, copy the text and paste it here instead.`);
  return { name: (title || name).slice(0, 200), text: `Web page: ${url.href}\n${text}` };
}
