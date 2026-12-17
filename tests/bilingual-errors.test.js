// Static guard for the bilingual error envelope: every place that builds an
// AppError must supply a status, a code, an Arabic message and an English
// message, and a literal Arabic message must actually contain Arabic letters.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('../src', import.meta.url));
const ARABIC = /[؀-ۿ]/;
const CALL = /(?:new AppError|(?<![\w.])appError|createAppError)\(/g;

function sourceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith('.js') ? [path] : [];
  });
}

function splitArguments(source, start) {
  const args = [];
  let depth = 1;
  let quote = null;
  let current = '';

  for (let i = start; i < source.length && depth > 0; i += 1) {
    const char = source[i];
    if (quote) {
      current += char;
      if (char === '\\') {
        current += source[(i += 1)];
      } else if (char === quote) {
        quote = null;
      }
    } else if (char === "'" || char === '"' || char === '`') {
      quote = char;
      current += char;
    } else if ('([{'.includes(char)) {
      depth += 1;
      current += char;
    } else if (')]}'.includes(char)) {
      depth -= 1;
      if (depth > 0) current += char;
    } else if (char === ',' && depth === 1) {
      args.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }

  if (current.trim()) args.push(current.trim());
  return args;
}

test('every AppError is built with status, code, Arabic and English messages', () => {
  const problems = [];
  let calls = 0;

  for (const file of sourceFiles(SRC)) {
    if (file.endsWith('error-handler.js')) continue;
    const source = readFileSync(file, 'utf8');

    for (const match of source.matchAll(CALL)) {
      calls += 1;
      const args = splitArguments(source, match.index + match[0].length);
      const line = source.slice(0, match.index).split('\n').length;
      const where = `${relative(SRC, file)}:${line}`;

      if (args.length < 4) {
        problems.push(`${where} has ${args.length} arguments, expected 4`);
        continue;
      }

      const arabic = args[2];
      if (/^['"`]/.test(arabic) && !ARABIC.test(arabic)) {
        problems.push(`${where} Arabic message has no Arabic text: ${arabic}`);
      }
    }
  }

  assert.ok(calls > 50, `expected to inspect many calls, found ${calls}`);
  assert.deepEqual(problems, []);
});

test('feature error factories always fall back to an Arabic message', () => {
  const factories = [
    'appointments/appointments-schemas.js',
    'checkins/checkins-schemas.js',
    'locations/locations-schemas.js',
    'notifications/notifications-schemas.js',
    'way-home/way-home-schemas.js',
  ];

  for (const factory of factories) {
    const source = readFileSync(join(SRC, 'features', factory), 'utf8');
    assert.match(source, /\|\| '[^']*[؀-ۿ][^']*'/, `${factory} lacks an Arabic fallback`);
  }
});
