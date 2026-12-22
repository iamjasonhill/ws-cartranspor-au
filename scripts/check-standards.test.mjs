import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  evaluateNetlifyHostingGuards,
  parseNetlifyToml,
  resolveNetlifyHeadersForPath,
} from './check-standards.mjs';
import { loadPinnedStandards } from './lib/standards-loader.mjs';

test('pinned standards v0.5.0 manifest and vendored SHA-256 digests load cleanly', () => {
  const loaded = loadPinnedStandards({ rootDir: process.cwd() });
  assert.equal(loaded.pin.version, '0.5.0');
  assert.equal(loaded.pin.commit, '1c93163b412d9241489d1841ba7f8679292a3c0f');
  assert.equal(loaded.sourceMode, 'vendored');
});

test('netlify.toml resolves application/linkset+json and rel="api-catalog" for api-catalog endpoints', () => {
  const raw = fs.readFileSync(path.join(process.cwd(), 'netlify.toml'), 'utf8');
  const parsed = parseNetlifyToml(raw);

  for (const p of ['/.well-known/api-catalog', '/.well-known/api-catalog.json']) {
    const headers = resolveNetlifyHeadersForPath(parsed, p);
    assert.match(headers['content-type'] || '', /application\/linkset\+json/i);
    assert.match(headers.link || '', /rel="api-catalog"/i);
  }

  const rootHeaders = resolveNetlifyHeadersForPath(parsed, '/');
  assert.match(rootHeaders.link || '', /rel="api-catalog"/i);
});

test('negative guard: Netlify hosting check fails if api-catalog Content-Type header is removed', () => {
  const tmpDist = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-standards-test-'));
  try {
    const wk = path.join(tmpDist, '.well-known');
    fs.mkdirSync(wk, { recursive: true });
    fs.writeFileSync(path.join(wk, 'api-catalog'), '{"linkset":[]}');
    fs.writeFileSync(path.join(wk, 'api-catalog.json'), '{"linkset":[]}');

    const brokenToml = parseNetlifyToml(`
[[edge_functions]]
  path = "/"
  function = "markdown-negotiation"

[[headers]]
  for = "/*"
  [headers.values]
    Link = "</agents/>; rel=\\"help\\""
`);

    const failures = evaluateNetlifyHostingGuards({
      netlifyConfig: brokenToml,
      distDir: tmpDist,
    });
    assert.ok(failures.length >= 3, `Expected multiple failures, got: ${failures.join('; ')}`);
    assert.ok(
      failures.some((f) => f.includes('application/linkset+json')),
      'Expected missing application/linkset+json failure'
    );
  } finally {
    fs.rmSync(tmpDist, { recursive: true, force: true });
  }
});
