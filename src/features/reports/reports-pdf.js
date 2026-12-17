import { fileURLToPath } from 'node:url';

// Noto Naskh Arabic Regular (SIL OFL 1.1). The licence ships next to the font in
// ./fonts/OFL.txt. It is embedded in a PDF only when a document actually draws
// Arabic text.
export const ARABIC_FONT_PATH = fileURLToPath(
  new URL('./fonts/NotoNaskhArabic-Regular.ttf', import.meta.url)
);
const ARABIC_FONT_NAME = 'NotoNaskhArabic';
const LATIN_FONT_NAME = 'Helvetica';

// Arabic, Arabic Supplement and both Arabic Presentation Forms blocks.
const ARABIC_CHAR = '\\u0600-\\u06FF\\u0750-\\u077F\\uFB50-\\uFDFF\\uFE70-\\uFEFF';
const ARABIC_RUN = new RegExp(`[${ARABIC_CHAR}]+(?:\\s+[${ARABIC_CHAR}]+)*`, 'g');

export function containsArabic(text) {
  return new RegExp(`[${ARABIC_CHAR}]`).test(String(text ?? ''));
}

// Splits text into [{ text, arabic }] segments in logical order.
export function splitScriptRuns(text) {
  const value = String(text ?? '');
  const runs = [];
  let cursor = 0;

  for (const match of value.matchAll(ARABIC_RUN)) {
    if (match.index > cursor) runs.push({ text: value.slice(cursor, match.index), arabic: false });
    runs.push({ text: match[0], arabic: true });
    cursor = match.index + match[0].length;
  }

  if (cursor < value.length) runs.push({ text: value.slice(cursor), arabic: false });
  return runs;
}

// Draws `label` followed by `value`, switching to the Arabic font for Arabic
// runs. PDFKit's font engine (fontkit) applies Arabic joining and returns each
// shaped run already in right-to-left visual order, so a whole Arabic run must
// be drawn in ONE text call without line wrapping (lineBreak: false); wrapping
// would split it into words and lay the words out left to right.
//
// Limitation: there is no full Unicode bidi algorithm. Each Arabic run renders
// correctly, but runs are placed left to right in logical order, so a name that
// mixes Arabic and Latin words can show the runs in the wrong relative order.
function drawLabelled(doc, label, value, size) {
  const runs = containsArabic(value) ? splitScriptRuns(value) : [{ text: value, arabic: false }];

  doc.font(LATIN_FONT_NAME).fontSize(size);
  if (runs.length === 1 && !runs[0].arabic) {
    doc.text(`${label}${value}`);
    return;
  }

  // Runs are positioned explicitly instead of with `continued`, which would
  // leave the cursor on this line after a lineBreak: false call.
  const startX = doc.x;
  const startY = doc.y;
  const lineHeight = doc.currentLineHeight(true);
  let x = startX;

  const draw = (text, font) => {
    doc.font(font);
    doc.text(text, x, startY, { lineBreak: false });
    x += doc.widthOfString(text);
  };

  draw(label, LATIN_FONT_NAME);
  for (const run of runs) {
    if (run.arabic) {
      doc.registerFont(ARABIC_FONT_NAME, ARABIC_FONT_PATH);
      draw(run.text, ARABIC_FONT_NAME);
    } else {
      draw(run.text, LATIN_FONT_NAME);
    }
  }

  doc.font(LATIN_FONT_NAME);
  doc.x = startX;
  doc.y = startY + lineHeight;
}

export function renderWeeklyReportPdf(doc, report) {
  // Headings and labels are English. Arabic user data (the elder's name) is
  // drawn with the bundled Arabic font; see drawLabelled for the RTL limitation.
  doc.fontSize(20).text('Weekly Health Report', { align: 'center' });
  doc.moveDown();
  drawLabelled(doc, 'Elder: ', report.elder_name, 12);
  doc.fontSize(12);
  doc.text('Period: Last 7 days');
  doc.text(
    `Generated: ${new Date().toLocaleString('en-GB', {
      timeZone: 'Africa/Cairo',
    })}`
  );
  doc.moveDown();

  doc.fontSize(16).text('Adherence');
  doc.fontSize(11);
  doc.text(`Adherence: ${report.adherence_percent}%`);
  doc.text(`Change vs last week: ${report.delta_vs_last_week_percent} points`);
  doc.moveDown();

  doc.fontSize(16).text('Daily Breakdown');
  doc.fontSize(11);
  for (const day of report.daily_adherence) {
    doc.text(
      `${day.day_en}: adherence ${Math.round(day.ratio * 100)}% | mood ${day.mood ?? 'N/A'}`
    );
  }
  doc.moveDown();

  doc.fontSize(16).text('Lifestyle');
  doc.fontSize(11);
  doc.text(`Hydration: ${report.hydration_cups_avg} / ${report.hydration_cups_goal} cups`);
  doc.text(`Active movement days: ${report.active_movement_days}`);
}
