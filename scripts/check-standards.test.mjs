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

test('pinned standards v0.7.0 manifest and vendored SHA-256 digests load cleanly', () => {
  const loaded = loadPinnedStandards({ rootDir: process.cwd() });
  assert.equal(loaded.pin.version, '0.7.0');
  assert.equal(loaded.pin.commit, '100375acc8a4bdd9b64d018eaf194258532cd3a5');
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

test('netlify.toml and functions/_middleware.ts keep /contact/ on-domain and 301 legacy aliases to it', () => {
  const netlify = parseNetlifyToml(
    fs.readFileSync(path.join(process.cwd(), 'netlify.toml'), 'utf8')
  );
  const mw = fs.readFileSync(path.join(process.cwd(), 'functions/_middleware.ts'), 'utf8');

  assert.equal(
    netlify.redirects.some((r) => r.from === '/contact/'),
    false,
    'netlify.toml must not redirect /contact/'
  );
  assert.equal(
    netlify.redirects.some(
      (r) =>
        String(r.from || '').startsWith('/contact') &&
        String(r.to || '').includes('quoting.cartransport.au/contact')
    ),
    false,
    'netlify.toml must not redirect contact routes off-domain'
  );
  assert.equal(
    /['"]\/contact\/['"]\s*:/.test(mw),
    false,
    'functions/_middleware.ts must not redirect /contact/'
  );
  assert.equal(
    mw.includes('https://quoting.cartransport.au/contact'),
    false,
    'functions/_middleware.ts must not redirect contact routes off-domain'
  );
  for (const alias of [
    '/contact',
    '/contact-us',
    '/contact-us/',
    '/contact-page',
    '/contact-page/',
    '/contact-au',
    '/contact-au/',
  ]) {
    const rule = netlify.redirects.find((r) => r.from === alias);
    assert.equal(rule?.to, '/contact/', `netlify.toml ${alias} -> /contact/`);
    assert.equal(rule?.status, 301, `netlify.toml ${alias} status 301`);
  }
});
