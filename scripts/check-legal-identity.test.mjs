import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const EXPECTED_OPERATOR_TEXT =
  'Vehicle Transport Australia (CarTransport.au, operated by Moving Home Australia, ABN 55 431 968 282)';
const EXPECTED_ABN_LINE = 'Moving Home Australia, ABN 55 431 968 282';
const LEGACY_MOVEROO_CONTACT = /tel:\+61721432557|removals@moveroo\.com\.au/i;

function normalizeWhitespace(html) {
  return html.replace(/\s+/g, ' ').trim();
}

function extractMain(html) {
  const match = html.match(/<main\b[^>]*>([\s\S]*)<\/main>/i);
  assert.ok(match, 'HTML document must contain a <main> element');
  return normalizeWhitespace(match[1]);
}

function extractFooter(html) {
  const match = html.match(/<footer\b[^>]*>([\s\S]*?)<\/footer>/i);
  assert.ok(match, 'HTML document must contain a <footer> element');
  return normalizeWhitespace(match[1]);
}

const bodyRequiredPages = [
  'dist/about/index.html',
  'dist/privacy/index.html',
  'dist/terms/index.html',
  'dist/contact/index.html',
];

const footerRequiredPages = ['dist/index.html', ...bodyRequiredPages];

test('built legal and about pages include operator line and ABN in <main> body', (t) => {
  const missing = bodyRequiredPages.filter((rel) => !existsSync(path.resolve(process.cwd(), rel)));
  if (missing.length === bodyRequiredPages.length) {
    t.skip('dist/ not built yet; run npm run build first');
    return;
  }
  assert.deepEqual(missing, [], `Missing built pages: ${missing.join(', ')}`);

  for (const rel of bodyRequiredPages) {
    const html = readFileSync(path.resolve(process.cwd(), rel), 'utf8');
    const main = extractMain(html);
    assert.ok(
      main.includes(EXPECTED_ABN_LINE),
      `${rel} must include "${EXPECTED_ABN_LINE}" in <main> body`
    );
    assert.ok(
      main.includes(EXPECTED_OPERATOR_TEXT),
      `${rel} must include "${EXPECTED_OPERATOR_TEXT}" in <main> body`
    );
  }
});

test('built site pages carry operator line and ABN in global <footer>', (t) => {
  const missing = footerRequiredPages.filter(
    (rel) => !existsSync(path.resolve(process.cwd(), rel))
  );
  if (missing.length === footerRequiredPages.length) {
    t.skip('dist/ not built yet; run npm run build first');
    return;
  }
  assert.deepEqual(missing, [], `Missing built pages: ${missing.join(', ')}`);

  for (const rel of footerRequiredPages) {
    const html = readFileSync(path.resolve(process.cwd(), rel), 'utf8');
    const footer = extractFooter(html);
    assert.ok(
      footer.includes(EXPECTED_OPERATOR_TEXT),
      `${rel} must include "${EXPECTED_OPERATOR_TEXT}" in <footer>`
    );
  }
});

test('built /contact/ stays free of legacy Moveroo direct contact details', (t) => {
  const contactPath = path.resolve(process.cwd(), 'dist/contact/index.html');
  if (!existsSync(contactPath)) {
    t.skip('dist/contact/index.html not built yet; run npm run build first');
    return;
  }
  const html = readFileSync(contactPath, 'utf8');
  assert.doesNotMatch(
    html,
    LEGACY_MOVEROO_CONTACT,
    'dist/contact/index.html must not contain legacy Moveroo direct contact details'
  );
});
