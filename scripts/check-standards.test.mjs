import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  evaluateCloudflareHeadersGuards,
  evaluateNetlifyHostingGuards,
  evaluateSecurityHeadersGuard,
  parseCloudflareHeaders,
  parseNetlifyToml,
  resolveCloudflareHeadersForPath,
  resolveNetlifyHeadersForPath,
} from './check-standards.mjs';
import { loadPinnedStandards } from './lib/standards-loader.mjs';

test('pinned standards v0.7.2 manifest and vendored SHA-256 digests load cleanly', () => {
  const loaded = loadPinnedStandards({ rootDir: process.cwd() });
  assert.equal(loaded.pin.version, '0.7.2');
  assert.equal(loaded.pin.commit, 'b1b276a6d5cfdc75575493429345a7d18405cca4');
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

test('CODE-07: public/_headers, netlify.toml, and vercel.json enforce HSTS max-age >= 63072000', () => {
  const cfBlocks = parseCloudflareHeaders(
    fs.readFileSync(path.join(process.cwd(), 'public', '_headers'), 'utf8')
  );
  const cfRoot = resolveCloudflareHeadersForPath(cfBlocks, '/');
  assert.match(cfRoot['strict-transport-security'] || '', /includeSubDomains;\s*preload/i);
  assert.deepEqual(evaluateCloudflareHeadersGuards({ cfBlocks }), []);

  for (const p of ['/.well-known/api-catalog', '/.well-known/api-catalog.json']) {
    const h = resolveCloudflareHeadersForPath(cfBlocks, p);
    assert.match(h['content-type'] || '', /application\/linkset\+json/i);
    assert.match(h.link || '', /rel="api-catalog"/i);
  }

  const netlify = parseNetlifyToml(
    fs.readFileSync(path.join(process.cwd(), 'netlify.toml'), 'utf8')
  );
  const netlifyRoot = resolveNetlifyHeadersForPath(netlify, '/');
  assert.match(netlifyRoot['strict-transport-security'] || '', /includeSubDomains;\s*preload/i);
  assert.deepEqual(
    evaluateSecurityHeadersGuard({ headers: netlifyRoot, sourceLabel: 'netlify.toml' }),
    []
  );

  const vercel = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'vercel.json'), 'utf8'));
  const rootBlock = (vercel.headers || []).find((b) => b.source === '/(.*)');
  assert.ok(rootBlock, 'expected vercel.json /(.*) headers block');
  const vercelHeaders = Object.fromEntries(
    (rootBlock.headers || []).map((item) => [String(item.key).toLowerCase(), String(item.value)])
  );
  assert.doesNotMatch(vercelHeaders['strict-transport-security'] || '', /preload/i);
  assert.deepEqual(
    evaluateSecurityHeadersGuard({ headers: vercelHeaders, sourceLabel: 'vercel.json' }),
    []
  );
});

test('negative guard: CODE-07 rejects HSTS below 63072000, missing max-age, and missing header', () => {
  const baseHeaders = {
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin',
    'content-security-policy': "default-src 'self'",
    'permissions-policy': 'camera=()',
  };

  const tooLow = evaluateSecurityHeadersGuard({
    headers: {
      ...baseHeaders,
      'strict-transport-security': 'max-age=31536000; includeSubDomains; preload',
    },
    sourceLabel: 'public/_headers',
  });
  assert.equal(tooLow.length, 1);
  assert.match(tooLow[0], /max-age=31536000 is below minimum 63072000/);

  const noMaxAge = evaluateSecurityHeadersGuard({
    headers: {
      ...baseHeaders,
      'strict-transport-security': 'includeSubDomains; preload',
    },
    sourceLabel: 'public/_headers',
  });
  assert.equal(noMaxAge.length, 1);
  assert.match(noMaxAge[0], /missing max-age/);

  const missingHeader = evaluateSecurityHeadersGuard({
    headers: baseHeaders,
    sourceLabel: 'public/_headers',
  });
  assert.equal(missingHeader.length, 1);
  assert.match(missingHeader[0], /Missing Strict-Transport-Security/);
});
