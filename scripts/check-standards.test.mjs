import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  evaluateCloudflareHeadersGuards,
  evaluateCloudflareHostingGuards,
  evaluateSecurityHeadersGuard,
  parseCloudflareHeaders,
  resolveCloudflareHeadersForPath,
} from './check-standards.mjs';
import { loadPinnedStandards } from './lib/standards-loader.mjs';

test('pinned standards v0.7.3 manifest and vendored SHA-256 digests load cleanly', () => {
  const loaded = loadPinnedStandards({ rootDir: process.cwd() });
  assert.equal(loaded.pin.version, '0.7.3');
  assert.equal(loaded.pin.commit, 'a4304bdf3a8911da8cb24b7b2a17ff3e21cc221d');
  assert.equal(loaded.pin.files.length, 7);
  assert.ok(loaded.buildHygieneCheckPath.endsWith('check-build-hygiene.mjs'));
  assert.equal(loaded.sourceMode, 'vendored');
});

test('vendored v0.7.3 build hygiene evaluator enforces PAGE-25 and PAGE-26', async () => {
  const { buildHygieneCheckPath } = loadPinnedStandards({ rootDir: process.cwd() });
  const { evaluateBuildHygieneChecks, parseRedirectsFile } = await import(
    pathToFileURL(buildHygieneCheckPath).href
  );

  const cfPath = path.join(process.cwd(), 'public', '_redirects');
  const cfConfig = parseRedirectsFile(fs.readFileSync(cfPath, 'utf8'), cfPath);
  const vercelPath = path.join(process.cwd(), 'vercel.json');
  const vercelConfig = parseRedirectsFile(fs.readFileSync(vercelPath, 'utf8'), vercelPath);

  const clean404 = `<!doctype html><html lang="en-AU"><head><title>Page Not Found | Vehicle Transport Australia</title><meta name="robots" content="noindex, nofollow"></head><body><main><h1>404</h1></main></body></html>`;
  const cleanHome = `<!doctype html><html lang="en-AU"><head><script>s.src="https://www.clarity.ms/tag/zqoratlmyb"</script></head><body></body></html>`;

  const passCf = evaluateBuildHygieneChecks({
    errorHtml: clean404,
    homepageHtml: cleanHome,
    clarityId: 'zqoratlmyb',
    expectedTitle: 'Page Not Found | Vehicle Transport Australia',
    redirectConfig: cfConfig,
    origin: 'https://cartransport.au',
    maxRedirects: 2100,
  });
  assert.equal(passCf.find((r) => r.id === 'PAGE-25')?.pass, true);
  assert.equal(passCf.find((r) => r.id === 'PAGE-26')?.pass, true);

  const passVercel = evaluateBuildHygieneChecks({
    redirectConfig: vercelConfig,
    origin: 'https://cartransport.au',
    maxRedirects: 1024,
  });
  assert.equal(passVercel.find((r) => r.id === 'PAGE-26')?.pass, true);

  const fail = evaluateBuildHygieneChecks({
    errorHtml: `<!doctype html><html lang="en-AU"><head><html lang="en-AU"><title>Page Not Found | Vehicle Transport Australia</title><meta name="robots" content="noindex, follow"><script src="https://www.clarity.ms/tag/zqoratlmyb"></script><script src="https://www.googletagmanager.com/gtag/js"></script></head><body></body></html>`,
    homepageHtml: '<html><body></body></html>',
    clarityId: 'zqoratlmyb',
    expectedTitle: 'Page Not Found | Vehicle Transport Australia',
    redirectConfig: {
      redirects: [
        { source: '/a/', destination: '/b/', statusCode: 301 },
        { source: '/b/', destination: '/c/', statusCode: 301 },
        { source: '/dup/', destination: '/x/', statusCode: 301 },
        { source: '/dup/', destination: '/y/', statusCode: 301 },
      ],
    },
    origin: 'https://cartransport.au',
  });
  assert.equal(fail.find((r) => r.id === 'PAGE-25')?.pass, false);
  assert.equal(fail.find((r) => r.id === 'PAGE-26')?.pass, false);
});

test('public/_headers resolves application/linkset+json and rel="api-catalog" for api-catalog endpoints', () => {
  const raw = fs.readFileSync(path.join(process.cwd(), 'public', '_headers'), 'utf8');
  const parsed = parseCloudflareHeaders(raw);

  for (const p of ['/.well-known/api-catalog', '/.well-known/api-catalog.json']) {
    const headers = resolveCloudflareHeadersForPath(parsed, p);
    assert.match(headers['content-type'] || '', /application\/linkset\+json/i);
    assert.match(headers.link || '', /rel="api-catalog"/i);
  }

  const rootHeaders = resolveCloudflareHeadersForPath(parsed, '/');
  assert.match(rootHeaders.link || '', /rel="api-catalog"/i);
});

test('negative guard: Cloudflare Pages hosting check fails if api-catalog Content-Type or markdown negotiation is removed', () => {
  const tmpDist = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-standards-test-'));
  try {
    const wk = path.join(tmpDist, '.well-known');
    fs.mkdirSync(wk, { recursive: true });
    fs.writeFileSync(path.join(wk, 'api-catalog'), '{"linkset":[]}');
    fs.writeFileSync(path.join(wk, 'api-catalog.json'), '{"linkset":[]}');

    const brokenBlocks = parseCloudflareHeaders(`
/*
  Link: </agents/>; rel="help"
`);

    const failures = evaluateCloudflareHostingGuards({
      cfBlocks: brokenBlocks,
      middlewareSource: 'export async function onRequest() {}',
      distDir: tmpDist,
    });
    assert.ok(failures.length >= 4, `Expected multiple failures, got: ${failures.join('; ')}`);
    assert.ok(
      failures.some((f) => f.includes('application/linkset+json')),
      'Expected missing application/linkset+json failure'
    );
    assert.ok(
      failures.some((f) => f.includes('text/markdown')),
      'Expected missing text/markdown negotiation failure'
    );
  } finally {
    fs.rmSync(tmpDist, { recursive: true, force: true });
  }
});

test('public/_redirects and functions/_middleware.ts keep /contact/ on-domain and 301 legacy aliases to it', () => {
  const cfRedirects = fs.readFileSync(path.join(process.cwd(), 'public', '_redirects'), 'utf8');
  const mw = fs.readFileSync(path.join(process.cwd(), 'functions/_middleware.ts'), 'utf8');

  assert.equal(
    /^\/contact\/\s+/m.test(cfRedirects),
    false,
    'public/_redirects must not redirect /contact/'
  );
  assert.equal(
    cfRedirects.includes('https://quoting.cartransport.au/contact'),
    false,
    'public/_redirects must not redirect contact routes off-domain'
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
    const cfRule = new RegExp(
      `^${alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+/contact/\\s+301$`,
      'm'
    );
    assert.match(cfRedirects, cfRule, `public/_redirects ${alias} -> /contact/ 301`);
    const mwRule = new RegExp(`'${alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}':\\s*'/contact/'`);
    assert.match(mw, mwRule, `functions/_middleware.ts ${alias} -> /contact/`);
  }
});

test('WS3 cleanup: no ai-plugin.json, no netlify.toml, and no household-quote agent skill', () => {
  assert.equal(
    fs.existsSync(path.join(process.cwd(), 'netlify.toml')),
    false,
    'stale netlify.toml must remain deleted'
  );
  for (const rel of [
    'public/_headers',
    'public/_redirects',
    'functions/_middleware.ts',
    'vercel.json',
    'src/pages/robots.txt.ts',
    'src/pages/llms.txt.ts',
    'src/pages/.well-known/llms.txt.ts',
    'src/pages/agents.astro',
    'src/pages/index.md.ts',
  ]) {
    const content = fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
    assert.doesNotMatch(content, /ai-plugin\.json/i, `${rel} must not reference ai-plugin.json`);
  }
  assert.equal(
    fs.existsSync(
      path.join(process.cwd(), 'src/pages/.well-known/agent-skills/household-quote/SKILL.md.ts')
    ),
    false,
    'household-quote/SKILL.md.ts must remain deleted'
  );
  assert.equal(
    fs.existsSync(
      path.join(process.cwd(), 'src/pages/.well-known/agent-skills/vehicle-quote/SKILL.md.ts')
    ),
    true,
    'vehicle-quote/SKILL.md.ts must remain intact'
  );
  const skillsIndex = fs.readFileSync(
    path.join(process.cwd(), 'src/pages/.well-known/agent-skills/index.json.ts'),
    'utf8'
  );
  assert.doesNotMatch(skillsIndex, /household[_-]quote/i);
  assert.match(skillsIndex, /cartransport-au\.vehicle_quote/);
});

test('CODE-07: public/_headers and vercel.json enforce HSTS max-age >= 63072000', () => {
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

test('negative guard: deploy workflow standards:verify step has no stale version label', () => {
  const { pin } = loadPinnedStandards({ rootDir: process.cwd() });
  const workflowPath = path.join(
    process.cwd(),
    '.github',
    'workflows',
    'deploy-cloudflare-pages.yml'
  );
  const workflow = fs.readFileSync(workflowPath, 'utf8');
  const match = workflow.match(/^\s*-\s*name:\s*(.+)\r?\n\s*run:\s*npm run standards:verify\s*$/m);
  assert.ok(match, 'expected deploy workflow step running npm run standards:verify');
  const versionTags = [...match[1].matchAll(/\bv\d+\.\d+\.\d+\b/g)].map((m) => m[0]);
  for (const tag of versionTags) {
    assert.equal(
      tag,
      pin.tag,
      `deploy-cloudflare-pages.yml standards:verify step label "${match[1]}" has stale version ${tag} (pinned ${pin.tag})`
    );
  }
});
