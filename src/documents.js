import path from 'node:path';
import mammoth from 'mammoth';
import readXlsx from 'read-excel-file/node';
import { extractText as extractPdf, getDocumentProxy } from 'unpdf';

const userError = (message) => Object.assign(new Error(message), { status: 400 });

export async function extractText(filename, buffer) {
  const type = path.extname(filename).toLowerCase();
  let text;
  try {
    if (type === '.pdf') text = await pdfText(buffer);
    else if (type === '.docx') text = (await mammoth.extractRawText({ buffer })).value;
    else if (type === '.xlsx') text = await xlsxText(buffer);
    else if (type === '.csv') text = rowsToText(parseCsv(decodeText(buffer)));
    else if (type === '.txt' || type === '.md') text = decodeText(buffer);
  } catch (error) {
    throw userError(`Could not read ${filename}. The file may be damaged or password-protected.`);
  }
  if (text === undefined) {
    throw userError('This file type is not supported. Use PDF, Word (.docx), Excel (.xlsx), CSV or text files.');
  }
  text = text.replace(/\r\n?/g, '\n').replace(/\0/g, '').replace(/\n{3,}/g, '\n\n').trim();
  if (!text) {
    throw userError(`No text was found in ${filename}. If it is a scan or photo, upload a version with selectable text.`);
  }
  return text;
}

async function pdfText(buffer) {
  const pdf = await getDocumentProxy(new Uint8Array(buffer));
  const { text } = await extractPdf(pdf, { mergePages: false });
  return text.join('\n\n');
}

async function xlsxText(buffer) {
  const sheets = await readXlsx(buffer);
  return sheets
    .map(({ sheet, data }) => ({ sheet, body: rowsToText(data) }))
    .filter(({ body }) => body)
    .map(({ sheet, body }) => `Sheet: ${sheet}\n${body}`)
    .join('\n\n');
}

function decodeText(buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return new TextDecoder('utf-16le').decode(buffer);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    return new TextDecoder('windows-1252').decode(buffer);
  }
}

const cellText = (value) => {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).replace(/\s+/g, ' ').trim();
};

// Repeats the column titles on every row, so a price keeps its meaning when a row is read alone.
function rowsToText(rows) {
  const lines = [];
  let titles = null;
  for (const row of rows) {
    const cells = row.map(cellText);
    const filled = cells.filter(Boolean);
    if (!filled.length) continue;
    if (!titles) {
      if (filled.length > 1 && filled.every((cell) => !/^[\d.,₹$€£%\s-]+$/.test(cell))) titles = cells;
      lines.push(filled.join(' | '));
      continue;
    }
    lines.push(cells.map((cell, i) => cell && (titles[i] ? `${titles[i]}: ${cell}` : cell)).filter(Boolean).join(' | '));
  }
  return lines.join('\n');
}

function parseCsv(text) {
  const firstLine = text.split('\n', 1)[0];
  const separator = [',', ';', '\t'].reduce((a, b) => (firstLine.split(b).length > firstLine.split(a).length ? b : a));
  const rows = [[]];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') { cell += '"'; i++; }
      else quoted = false;
    } else if (c === '"' && !cell) quoted = true;
    else if (c === separator) { rows.at(-1).push(cell); cell = ''; }
    else if (c === '\n') { rows.at(-1).push(cell); cell = ''; rows.push([]); }
    else if (c !== '\r') cell += c;
  }
  rows.at(-1).push(cell);
  return rows;
}
