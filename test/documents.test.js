import assert from 'node:assert/strict';
import test from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { extractText } from '../src/documents.js';
import { findRelevant, needsSearch, quickSearch, splitIntoParts } from '../src/knowledge.js';

const zip = (files) => Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)]))));
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const RELS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

function docx(text) {
  return zip({
    '[Content_Types].xml': `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    '_rels/.rels': `${XML}<Relationships xmlns="${RELS}"><Relationship Id="r1" Type="${OFFICE}/officeDocument" Target="word/document.xml"/></Relationships>`,
    'word/document.xml': `${XML}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`,
  });
}

function xlsx(rows) {
  const cell = (v, r, c) => {
    const ref = `${String.fromCharCode(65 + c)}${r + 1}`;
    return typeof v === 'number' ? `<c r="${ref}"><v>${v}</v></c>` : `<c r="${ref}" t="inlineStr"><is><t>${v}</t></is></c>`;
  };
  const body = rows.map((row, r) => `<row r="${r + 1}">${row.map((v, c) => cell(v, r, c)).join('')}</row>`).join('');
  const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  return zip({
    '[Content_Types].xml': `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`,
    '_rels/.rels': `${XML}<Relationships xmlns="${RELS}"><Relationship Id="r1" Type="${OFFICE}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `${XML}<workbook xmlns="${main}" xmlns:r="${OFFICE}"><sheets><sheet name="Prices" sheetId="1" r:id="r1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `${XML}<Relationships xmlns="${RELS}"><Relationship Id="r1" Type="${OFFICE}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': `${XML}<worksheet xmlns="${main}"><sheetData>${body}</sheetData></worksheet>`,
  });
}

function pdf(content) {
  const stream = content ? `BT /F1 12 Tf 20 100 Td (${content}) Tj ET` : '';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets = objects.map((o, i) => { const at = out.length; out += `${i + 1} 0 obj\n${o}\nendobj\n`; return at; });
  const xref = out.length;
  out += `xref\n0 6\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  return Buffer.from(`${out}trailer << /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`);
}

test('reads text, Word, Excel, CSV and PDF files', async () => {
  assert.equal(await extractText('a.txt', Buffer.from('Warranty: 2 years ✓')), 'Warranty: 2 years ✓');
  assert.equal(await extractText('a.docx', docx('Warranty 2 years')), 'Warranty 2 years');
  assert.match(await extractText('a.pdf', pdf('Warranty 2 years')), /Warranty 2 years/);
  assert.equal(await extractText('a.xlsx', xlsx([['Product', 'Price'], ['Fan', 4999]])),
    'Sheet: Prices\nProduct | Price\nProduct: Fan | Price: 4999');
  assert.equal(await extractText('a.csv', Buffer.from('Product,Price\n"Fan, large","4,999"\n')),
    'Product | Price\nProduct: Fan, large | Price: 4,999');
});

test('explains scanned, empty, damaged and unsupported files', async () => {
  await assert.rejects(extractText('scan.pdf', pdf('')), /No text was found/);
  await assert.rejects(extractText('a.txt', Buffer.from('  ')), /No text was found/);
  await assert.rejects(extractText('a.docx', Buffer.from('nope')), /Could not read/);
  await assert.rejects(extractText('a.exe', Buffer.from('x')), /not supported/);
});

test('large document sets are narrowed to the parts that match', () => {
  const filler = Array.from({ length: 3000 }, (_, i) => `Accessory number ${i} costs little`).join('\n');
  const documents = [{ id: 1, name: 'all.txt', text: `${filler}\nTurbo X9 warranty is 5 years` }];
  assert.ok(needsSearch(documents));
  const found = findRelevant(documents, 'turbo x9 warranty');
  assert.match(found.map((f) => f.text).join('\n'), /Turbo X9 warranty is 5 years/);
  assert.ok(found.reduce((n, f) => n + f.text.length, 0) < 70_000);
  assert.equal(splitIntoParts('x'.repeat(4000)).join('').length, 4000);
});

test('search skips contents pages and keeps a detail with its product name', () => {
  const filler = (n) => Array.from({ length: 400 }, (_, i) => `General shop note ${n} ${i}`).join('\n');
  const contents = `Zephyr film warranty ${'. '.repeat(40)}12`;
  const text = `${contents}\n${filler(1)}\nZephyr film\n${'Fitted by our studio team. '.repeat(50)}\nWarranty: 7 years\n${filler(2)}`;
  const found = findRelevant([{ id: 1, name: 'a', text: text.repeat(4) }], 'Zephyr').map((f) => f.text).join('\n');
  assert.match(found, /Zephyr film\n[^]*Warranty: 7 years/);
  assert.ok(!found.includes('. . . .'));
});

test('customers\' own words are understood without an AI', () => {
  const filler = Array.from({ length: 3000 }, (_, i) => `General shop note ${i}`).join('\n');
  const documents = [{ id: 1, name: 'a', text: `Our address: Osman Nagar\n${filler}\nCeramic coating warranty: 5 years\n${filler}\nSun film blocks heat` }];
  const search = (...asked) => quickSearch(documents, asked.map((text) => ({ author: 'customer', text })))?.map((f) => f.text).join('\n');
  assert.match(search('ekkada undhi?'), /Osman Nagar/);
  assert.match(search('మీ షాప్ ఎక్కడ ఉంది?'), /Osman Nagar/);
  assert.equal(quickSearch(documents, [{ author: 'customer', text: 'మీ ఫ్యాన్ ఎక్కడ' }]), null);
  assert.match(search('ఎక్కడ?'), /Osman Nagar/);
  assert.match(search('సిరామిక్ కోటింగ్ వారంటీ ఎంత?'), /Ceramic coating warranty/);
  assert.match(search('cermic coting'), /Ceramic coating warranty/);
  assert.match(search('ceramic coating', 'how long does it last'), /Ceramic coating warranty/);
  assert.equal(search('hello'), '');
  assert.equal(quickSearch(documents, [{ author: 'customer', text: 'zzzz qqqq' }]), null);
});
