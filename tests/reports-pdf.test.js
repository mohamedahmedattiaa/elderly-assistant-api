import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import PDFDocument from 'pdfkit';

import {
  ARABIC_FONT_PATH,
  containsArabic,
  renderWeeklyReportPdf,
  splitScriptRuns,
} from '../src/features/reports/reports-pdf.js';

const REPORT = {
  elder_name: 'Nadia',
  adherence_percent: 71,
  delta_vs_last_week_percent: 14,
  daily_adherence: [{ day_en: 'S', ratio: 1, mood: 'happy' }],
  hydration_cups_avg: 6,
  hydration_cups_goal: 8,
  active_movement_days: 3,
};

// Streams are left uncompressed so the content stream and the font's
// ToUnicode map can be inspected as text.
async function render(elderName) {
  const doc = new PDFDocument({ margin: 50, compress: false });
  const chunks = [];
  doc.on('data', (chunk) => chunks.push(chunk));
  const finished = new Promise((resolve) => doc.on('end', resolve));
  renderWeeklyReportPdf(doc, { ...REPORT, elder_name: elderName });
  doc.end();
  await finished;
  return Buffer.concat(chunks).toString('latin1');
}

const ARABIC_NAME = 'نادية سعيد';

test('an Arabic elder name embeds Noto Naskh Arabic and keeps every letter in the text map', async () => {
  const pdf = await render(ARABIC_NAME);

  assert.match(pdf, /\/FontFile2 /);
  assert.match(pdf, /\/BaseFont \/[A-Z]{6}\+NotoNaskhArabic-Regular/);

  // The ToUnicode CMap is what makes the name searchable and copyable.
  const cmap = pdf.slice(pdf.indexOf('begincmap'), pdf.indexOf('endcmap'));
  const letters = new Set([...ARABIC_NAME.replace(/\s/g, '')].map((c) => c.codePointAt(0)));
  assert.ok(letters.size >= 5);
  for (const codePoint of letters) {
    const hex = codePoint.toString(16).padStart(4, '0');
    assert.match(cmap, new RegExp(`<${hex}>`, 'i'), `ToUnicode is missing U+${hex}`);
  }
});

test('an Arabic name does not break the layout of the lines that follow it', async () => {
  const pdf = await render(ARABIC_NAME);
  // "Period: ..." must start back at the left margin on its own line.
  assert.match(pdf, /1 0 0 1 50 \d+(\.\d+)? Tm\n\/F1 12 Tf\n\[<50> 50 <6572>/);
});

test('a Latin-only name keeps the built-in font and embeds no Arabic font', async () => {
  const pdf = await render('Nadia Saeed');
  assert.doesNotMatch(pdf, /NotoNaskhArabic/);
  assert.doesNotMatch(pdf, /\/FontFile2 /);
  assert.match(pdf, /\/BaseFont \/Helvetica/);
});

test('a mixed Arabic and Latin name draws both scripts', async () => {
  const pdf = await render('Nadia نادية Saeed');
  assert.match(pdf, /NotoNaskhArabic-Regular/);
  assert.match(pdf, /\/BaseFont \/Helvetica/);
  // "Nadia" and "Saeed" stay in the Latin font as plain text.
  assert.ok(pdf.includes(Buffer.from('Nadia').toString('hex')));
  assert.ok(pdf.includes(Buffer.from('Saeed').toString('hex')));
});

test('script helpers split names into Arabic and non-Arabic runs in logical order', () => {
  assert.equal(containsArabic(ARABIC_NAME), true);
  assert.equal(containsArabic('Nadia Saeed'), false);
  assert.equal(containsArabic(null), false);

  assert.deepEqual(splitScriptRuns('Nadia نادية سعيد Saeed'), [
    { text: 'Nadia ', arabic: false },
    { text: 'نادية سعيد', arabic: true },
    { text: ' Saeed', arabic: false },
  ]);
  assert.deepEqual(splitScriptRuns(''), []);
});

test('the bundled font ships with its SIL OFL licence and matches the recorded checksum', () => {
  const dir = new URL('../src/features/reports/fonts/', import.meta.url);
  const licence = readFileSync(new URL('OFL.txt', dir), 'utf8');
  assert.match(licence, /SIL OPEN FONT LICENSE Version 1\.1/);

  const readme = readFileSync(new URL('README.md', dir), 'utf8');
  const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
  assert.ok(readme.includes(sha(readFileSync(ARABIC_FONT_PATH))), 'font checksum in README');
  assert.ok(readme.includes(sha(readFileSync(new URL('OFL.txt', dir)))), 'licence checksum');
});
