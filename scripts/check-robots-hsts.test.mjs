import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { parseCloudflareHeaders, resolveCloudflareHeadersForPath } from './check-standards.mjs';

const ROOT_DIR = process.cwd();
const REQUIRED_SECURITY_HEADERS = {
  'strict-transport-security': 'max-age=63072000; includeSubDomains; preload',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'SAMEORIGIN',
  'x-xss-protection': '1; mode=block',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
};

async function loadMiddleware() {
  const source = fs.readFileSync(path.join(ROOT_DIR, 'functions', '_middleware.ts'), 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const encoded = Buffer.from(transpiled.outputText, 'utf8').toString('base64');
  return import(`data:text/javascript;base64,${encoded}`);
}

test('public/_headers applies HSTS 63072000 and all global security headers to required paths', () => {
  const blocks = parseCloudflareHeaders(
    fs.readFileSync(path.join(ROOT_DIR, 'public', '_headers'), 'utf8')
  );
  for (const targetPath of [
    '/robots.txt',
    '/',
    '/.well-known/security.txt',
    '/.well-known/api-catalog',
  ]) {
    const headers = resolveCloudflareHeadersForPath(blocks, targetPath);
    for (const [name, expected] of Object.entries(REQUIRED_SECURITY_HEADERS)) {
      assert.equal(headers[name], expected, `${targetPath} header ${name}`);
    }
    assert.ok(headers['content-security-policy'], `${targetPath} missing content-security-policy`);
  }
});

test('middleware serves /robots.txt without conditional validators or ETag on custom domains', async () => {
  const { onRequest } = await loadMiddleware();
  const capturedRequests = [];
  const context = {
    request: new Request('https://cartransport.au/robots.txt', {
      method: 'GET',
      headers: {
        'If-None-Match': 'W/"ea4902311116001e72ba2eebb14b9856"',
        'If-Modified-Since': 'Tue, 22 Dec 2026 08:48:06 GMT',
      },
    }),
    next: async () => {
      throw new Error('context.next should not be called for apex /robots.txt');
    },
    env: {
      ASSETS: {
        fetch: async (req) => {
          const r = req instanceof Request ? req : new Request(req);
          capturedRequests.push(r);
          return new Response('User-agent: *\nAllow: /\n', {
            status: 200,
            headers: {
              'Content-Type': 'text/plain; charset=utf-8',
              ETag: '"ea4902311116001e72ba2eebb14b9856"',
              'Last-Modified': 'Tue, 22 Dec 2026 08:48:06 GMT',
              'Content-Security-Policy': "default-src 'self'",
              'Strict-Transport-Security': 'max-age=63072000; includeSubDomains; preload',
              'X-Content-Type-Options': 'nosniff',
              'X-Frame-Options': 'SAMEORIGIN',
              'X-XSS-Protection': '1; mode=block',
              'Referrer-Policy': 'strict-origin-when-cross-origin',
              'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
            },
          });
        },
      },
    },
  };

  const response = await onRequest(context);
  assert.equal(response.status, 200);
  assert.equal(capturedRequests.length, 1);
  assert.equal(capturedRequests[0].url, 'https://cartransport.au/robots.txt');
  assert.equal(capturedRequests[0].method, 'GET');
  assert.equal(capturedRequests[0].headers.get('if-none-match'), null);
  assert.equal(capturedRequests[0].headers.get('if-modified-since'), null);
  assert.equal(response.headers.get('etag'), null);
  assert.equal(response.headers.get('last-modified'), null);
  for (const [name, expected] of Object.entries(REQUIRED_SECURITY_HEADERS)) {
    assert.equal(response.headers.get(name), expected, `response header ${name}`);
  }
  assert.equal(response.headers.get('content-security-policy'), "default-src 'self'");
  assert.equal(await response.text(), 'User-agent: *\nAllow: /\n');
});

test('middleware preserves HEAD empty body, pages.dev noindex, and www redirect for /robots.txt', async () => {
  const { onRequest } = await loadMiddleware();

  const headRes = await onRequest({
    request: new Request('https://cartransport.au/robots.txt', {
      method: 'HEAD',
      headers: { 'If-None-Match': 'W/"stale"' },
    }),
    next: async () => {
      throw new Error('context.next should not be called for HEAD apex /robots.txt');
    },
    env: {
      ASSETS: {
        fetch: async () =>
          new Response('User-agent: *\nAllow: /\n', {
            status: 200,
            headers: {
              ETag: '"ea4902311116001e72ba2eebb14b9856"',
              'Strict-Transport-Security': 'max-age=63072000; includeSubDomains; preload',
            },
          }),
      },
    },
  });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get('etag'), null);
  assert.equal(
    headRes.headers.get('strict-transport-security'),
    'max-age=63072000; includeSubDomains; preload'
  );
  assert.equal(await headRes.text(), '');

  const pagesDevRes = await onRequest({
    request: new Request('https://cartransport-au.pages.dev/robots.txt'),
    next: async () => {
      throw new Error('context.next should not be called for pages.dev /robots.txt');
    },
    env: { ASSETS: { fetch: async () => new Response('') } },
  });
  assert.equal(pagesDevRes.status, 200);
  assert.equal(pagesDevRes.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.equal(await pagesDevRes.text(), 'User-agent: *\nDisallow: /\n');

  const wwwRes = await onRequest({
    request: new Request('https://www.cartransport.au/robots.txt'),
    next: async () => {
      throw new Error('context.next should not be called for www /robots.txt');
    },
    env: { ASSETS: { fetch: async () => new Response('') } },
  });
  assert.equal(wwwRes.status, 301);
  assert.equal(wwwRes.headers.get('location'), 'https://cartransport.au/robots.txt');
});
