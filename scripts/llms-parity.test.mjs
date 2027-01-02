import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

const SHARED_MODULE = 'src/lib/llms.ts';
const CANONICAL_SOURCE = 'src/pages/llms.txt.ts';
const WELL_KNOWN_SOURCE = 'src/pages/.well-known/llms.txt.ts';

const EXCLUDED_AI_PLUGIN_SURFACES = [
  SHARED_MODULE,
  CANONICAL_SOURCE,
  WELL_KNOWN_SOURCE,
  'src/pages/agents.astro',
  'src/pages/index.md.ts',
  'src/pages/okf/index.md.ts',
  'src/pages/robots.txt.ts',
];

function readRepoFile(relPath) {
  return fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8');
}

function normalizeRouteSource(source) {
  return source
    .replace(/\r\n/g, '\n')
    .replace(/from\s+['"](?:\.\.\/)+lib\/llms['"]/g, 'from "<LLMS_LIB>"')
    .trim();
}

export function assertLlmsParity(canonical, wellKnown) {
  const left = Buffer.isBuffer(canonical) ? canonical : Buffer.from(canonical);
  const right = Buffer.isBuffer(wellKnown) ? wellKnown : Buffer.from(wellKnown);
  assert.ok(left.length > 0, '/llms.txt must not be empty');
  assert.equal(
    left.equals(right),
    true,
    '/llms.txt and /.well-known/llms.txt must match byte-for-byte'
  );
}

export function checkBuiltLlmsParity(distDir) {
  const canonical = fs.readFileSync(path.join(distDir, 'llms.txt'));
  const wellKnown = fs.readFileSync(path.join(distDir, '.well-known/llms.txt'));
  assertLlmsParity(canonical, wellKnown);
}

test('assertLlmsParity passes on identical bytes and fails on single-byte divergence or empty input', () => {
  assertLlmsParity('# Cartransport\nExact match.\n', '# Cartransport\nExact match.\n');
  assert.throws(
    () => assertLlmsParity('# Cartransport\nExact match.\n', '# Cartransport\nDrifted match.\n'),
    /must match byte-for-byte/
  );
  assert.throws(() => assertLlmsParity('', ''), /must not be empty/);
});

test('checkBuiltLlmsParity passes on matching dist fixture and fails on diverged fixture', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llms-parity-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tmpDir, '.well-known'), { recursive: true });

  fs.writeFileSync(path.join(tmpDir, 'llms.txt'), '# Cartransport\nSame\n', 'utf8');
  fs.writeFileSync(path.join(tmpDir, '.well-known/llms.txt'), '# Cartransport\nSame\n', 'utf8');
  checkBuiltLlmsParity(tmpDir);

  fs.writeFileSync(path.join(tmpDir, '.well-known/llms.txt'), '# Cartransport\nDiff\n', 'utf8');
  assert.throws(() => checkBuiltLlmsParity(tmpDir), /must match byte-for-byte/);
});

test('/llms.txt and /.well-known/llms.txt are single-sourced from src/lib/llms.ts', () => {
  const shared = readRepoFile(SHARED_MODULE);
  const canonical = readRepoFile(CANONICAL_SOURCE);
  const wellKnown = readRepoFile(WELL_KNOWN_SOURCE);

  assert.match(shared, /export const LLMS_TXT_BODY\s*=\s*`# Cartransport/);
  assert.match(shared, /export function createLlmsTxtResponse\s*\(/);
  assert.doesNotMatch(
    shared,
    /https:\/\/cartransport\.au\/sitemap\.xml\b/,
    'src/lib/llms.ts should link canonical /sitemap-index.xml instead of legacy /sitemap.xml'
  );
  assert.match(shared, /https:\/\/cartransport\.au\/sitemap-index\.xml\b/);

  assert.match(
    canonical,
    /import\s*\{\s*createLlmsTxtResponse\s*\}\s*from\s*['"]\.\.\/lib\/llms['"]/
  );
  assert.match(
    wellKnown,
    /import\s*\{\s*createLlmsTxtResponse\s*\}\s*from\s*['"]\.\.\/\.\.\/lib\/llms['"]/
  );
  assert.equal(
    normalizeRouteSource(canonical),
    normalizeRouteSource(wellKnown),
    'Route handlers for /llms.txt and /.well-known/llms.txt must stay identical'
  );
});

test('agent discovery surfaces exclude deprecated ai-plugin.json (D-20261222-004)', () => {
  for (const relPath of EXCLUDED_AI_PLUGIN_SURFACES) {
    const content = readRepoFile(relPath);
    assert.equal(
      /ai-plugin\.json/i.test(content),
      false,
      `${relPath} must not reference excluded /.well-known/ai-plugin.json (D-20261222-004)`
    );
  }
});

test('built /llms.txt and /.well-known/llms.txt match byte-for-byte', (t) => {
  const configured = process.env.LLMS_PARITY_DIST;
  const distDir = path.resolve(ROOT_DIR, configured || 'dist');
  if (!configured && !fs.existsSync(distDir)) {
    t.skip('dist/ not built yet; run npm run build first');
    return;
  }
  checkBuiltLlmsParity(distDir);
});
