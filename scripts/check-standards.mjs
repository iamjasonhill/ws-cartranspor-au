#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadPinnedStandards } from './lib/standards-loader.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultRootDir = path.resolve(__dirname, '..');
const ORIGIN = 'https://cartransport.au';

/**
 * Lightweight TOML parser for netlify.toml [[headers]], [[redirects]], and [[edge_functions]].
 */
export function parseNetlifyToml(tomlText) {
  const headers = [];
  const redirects = [];
  const edgeFunctions = [];

  let section = null;
  let current = null;

  for (const rawLine of String(tomlText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    if (line === '[[headers]]') {
      current = { for: '', values: {} };
      headers.push(current);
      section = 'headers';
      continue;
    }
    if (line === '[headers.values]') {
      section = 'headers.values';
      continue;
    }
    if (line === '[[redirects]]') {
      current = {};
      redirects.push(current);
      section = 'redirects';
      continue;
    }
    if (line === '[[edge_functions]]') {
      current = {};
      edgeFunctions.push(current);
      section = 'edge_functions';
      continue;
    }
    if (line.startsWith('[')) {
      section = null;
      current = null;
      continue;
    }

    const eqIdx = line.indexOf('=');
    if (eqIdx === -1 || !current) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();

    if (val.startsWith('"') && val.endsWith('"')) {
      try {
        val = JSON.parse(val);
      } catch {
        val = val.slice(1, -1);
      }
    } else if (val === 'true') {
      val = true;
    } else if (val === 'false') {
      val = false;
    } else if (/^\d+$/.test(val)) {
      val = Number(val);
    }

    if (section === 'headers.values') {
      current.values[key] = val;
    } else {
      current[key] = val;
    }
  }

  return { headers, redirects, edgeFunctions };
}

export function resolveNetlifyHeadersForPath(netlifyConfig, requestPath) {
  const resolved = {};
  for (const block of netlifyConfig.headers || []) {
    const pattern = String(block.for || '');
    const matches =
      pattern === '/*' ||
      pattern === requestPath ||
      (pattern.endsWith('/*') && requestPath.startsWith(pattern.slice(0, -1)));
    if (!matches) continue;
    for (const [k, v] of Object.entries(block.values || {})) {
      resolved[k.toLowerCase()] = String(v);
    }
  }
  return resolved;
}

export function evaluateNetlifyHostingGuards({ netlifyConfig, distDir }) {
  const failures = [];

  for (const catalogPath of ['/.well-known/api-catalog', '/.well-known/api-catalog.json']) {
    const builtFile = path.join(distDir, catalogPath.replace(/^\//, ''));
    if (!fs.existsSync(builtFile) || !fs.statSync(builtFile).isFile()) {
      failures.push(`Missing built static file for ${catalogPath} at ${builtFile}`);
      continue;
    }

    const headers = resolveNetlifyHeadersForPath(netlifyConfig, catalogPath);
    const ct = (headers['content-type'] || '').toLowerCase();
    if (!ct.includes('application/linkset+json')) {
      failures.push(
        `netlify.toml missing Content-Type application/linkset+json for ${catalogPath} (got "${headers['content-type'] || '(missing)'}")`
      );
    }
    const link = headers.link || '';
    if (!/rel="api-catalog"/i.test(link)) {
      failures.push(`netlify.toml missing RFC 9727 Link rel="api-catalog" on ${catalogPath}`);
    }
  }

  const rootHeaders = resolveNetlifyHeadersForPath(netlifyConfig, '/');
  if (!/rel="api-catalog"/i.test(rootHeaders.link || '')) {
    failures.push('netlify.toml missing RFC 9727 Link rel="api-catalog" in /* headers');
  }

  const hasMdEdge = (netlifyConfig.edgeFunctions || []).some(
    (fn) => fn.path === '/' && fn.function === 'markdown-negotiation'
  );
  if (!hasMdEdge) {
    failures.push('netlify.toml missing markdown-negotiation edge function on path="/"');
  }

  return failures;
}

function readSitemapUrls(distDir) {
  const indexPath = path.join(distDir, 'sitemap-index.xml');
  if (!fs.existsSync(indexPath)) {
    throw new Error(`Missing sitemap-index.xml at ${indexPath}`);
  }
  const indexXml = fs.readFileSync(indexPath, 'utf8');
  const shardLocs = [...indexXml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/gi)].map((m) => m[1].trim());
  const urls = [];
  for (const loc of shardLocs) {
    const shardName = new URL(loc).pathname.split('/').at(-1);
    if (!/^sitemap-\d+\.xml$/.test(shardName || '')) {
      throw new Error(`Unexpected sitemap shard: ${loc}`);
    }
    const shardXml = fs.readFileSync(path.join(distDir, shardName), 'utf8');
    const locs = [...shardXml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/gi)].map((m) => m[1].trim());
    urls.push(...locs);
  }
  return [...new Set(urls)];
}

function resolveStaticFile(distDir, pathname) {
  if (pathname === '/') {
    const idx = path.join(distDir, 'index.html');
    return fs.existsSync(idx) ? idx : null;
  }
  const trimmed = pathname.replace(/^\//, '');
  const direct = path.join(distDir, trimmed);
  if (fs.existsSync(direct) && fs.statSync(direct).isFile()) {
    return direct;
  }
  const asIndex = path.join(distDir, trimmed.replace(/\/$/, ''), 'index.html');
  if (fs.existsSync(asIndex) && fs.statSync(asIndex).isFile()) {
    return asIndex;
  }
  return null;
}

export async function runStandardsGate({ rootDir = defaultRootDir } = {}) {
  const distDir = path.join(rootDir, 'dist');
  const netlifyTomlPath = path.join(rootDir, 'netlify.toml');

  if (!fs.existsSync(distDir)) {
    throw new Error(`Missing build output at ${distDir}. Run astro build first.`);
  }
  if (!fs.existsSync(netlifyTomlPath)) {
    throw new Error(`Missing netlify.toml at ${netlifyTomlPath}`);
  }

  const { pin, pageCheckPath, siteCrawlCheckPath, agentCheckPath } = loadPinnedStandards({
    rootDir,
  });

  const { evaluatePageChecks } = await import(pathToFileURL(pageCheckPath).href);
  const { extractPageCrawlSignals, evaluateSiteCrawlChecks } = await import(
    pathToFileURL(siteCrawlCheckPath).href
  );
  const { evaluateAgentChecks } = await import(pathToFileURL(agentCheckPath).href);

  const netlifyConfig = parseNetlifyToml(fs.readFileSync(netlifyTomlPath, 'utf8'));
  const target = pin.target || 'astro-fleet';
  const originHost = new URL(ORIGIN).hostname;

  const sitemapUrls = readSitemapUrls(distDir);
  const homeUrl = `${ORIGIN}/`;
  const allUrls = [homeUrl, ...sitemapUrls.filter((u) => u !== homeUrl)];
  const nonHomeSitemapUrls = sitemapUrls.filter((u) => u !== homeUrl);

  const pageFailures = [];
  const pageRecords = [];

  for (const urlStr of allUrls) {
    const pathname = new URL(urlStr).pathname;
    const filePath = resolveStaticFile(distDir, pathname);
    if (!filePath) {
      pageFailures.push({
        url: pathname,
        id: 'BUILD',
        detail: `Missing static HTML for ${urlStr}`,
      });
      pageRecords.push({ url: urlStr, finalUrl: urlStr, status: 'http_error', httpStatus: 404 });
      continue;
    }

    const html = fs.readFileSync(filePath, 'utf8');
    const headers = resolveNetlifyHeadersForPath(netlifyConfig, pathname);
    const checks = evaluatePageChecks({ html, headers, targetUrl: urlStr, target });
    for (const c of checks) {
      if (!c.pass) {
        pageFailures.push({ url: pathname, id: c.id, detail: c.detail });
      }
    }

    const signals = extractPageCrawlSignals(html, urlStr, originHost, { target });
    pageRecords.push({
      url: urlStr,
      finalUrl: urlStr,
      status: 'checked',
      httpStatus: 200,
      redirectHops: 0,
      redirectChain: [],
      ...signals,
    });
  }

  // Probe any internal links outside the sitemap against dist/ and netlify.toml redirects
  const checkedSet = new Set(allUrls);
  const redirectMap = new Map(
    (netlifyConfig.redirects || []).map((r) => [String(r.from || ''), r])
  );
  const extraLinks = [];
  const probedExtra = new Set();

  for (const rec of pageRecords) {
    for (const linkUrl of rec.outboundInternalLinks || []) {
      if (checkedSet.has(linkUrl) || probedExtra.has(linkUrl)) continue;
      probedExtra.add(linkUrl);
      const pathname = new URL(linkUrl).pathname;
      const staticFile = resolveStaticFile(distDir, pathname);
      if (staticFile) {
        extraLinks.push({
          url: linkUrl,
          finalUrl: linkUrl,
          status: 'checked',
          httpStatus: 200,
          redirectHops: 0,
          redirectChain: [],
        });
      } else if (redirectMap.has(pathname)) {
        const rule = redirectMap.get(pathname);
        extraLinks.push({
          url: linkUrl,
          finalUrl: String(rule.to || linkUrl),
          status: 'checked',
          httpStatus: 200,
          redirectHops: 1,
          redirectChain: [{ status: rule.status || 301, location: rule.to }],
        });
      } else {
        extraLinks.push({
          url: linkUrl,
          finalUrl: linkUrl,
          status: 'http_error',
          httpStatus: 404,
          redirectHops: 0,
          redirectChain: [],
        });
      }
    }
  }

  const crawlResults = evaluateSiteCrawlChecks({
    baseUrl: ORIGIN,
    homepage: pageRecords[0],
    pages: pageRecords.slice(1),
    extraLinks,
    sitemap: {
      status: 'ok',
      selectedUrls: nonHomeSitemapUrls,
      truncated: false,
    },
    target,
  });

  // Layer 3 (3-agent-first) against built dist/ + netlify.toml headers
  const readBuiltResponse = (pathname, fallbackContentType = '') => {
    const filePath = resolveStaticFile(distDir, pathname);
    if (!filePath) {
      return { status: 404, ok: false, headers: { 'content-type': 'text/html' }, text: '' };
    }
    const headers = resolveNetlifyHeadersForPath(netlifyConfig, pathname);
    if (!headers['content-type'] && fallbackContentType) {
      headers['content-type'] = fallbackContentType;
    }
    return {
      status: 200,
      ok: true,
      headers,
      text: fs.readFileSync(filePath, 'utf8'),
    };
  };

  const markdownResp = readBuiltResponse('/index.md', 'text/markdown; charset=utf-8');
  const rootHeaders = resolveNetlifyHeadersForPath(netlifyConfig, '/');
  markdownResp.headers = {
    ...rootHeaders,
    ...markdownResp.headers,
    'content-type': 'text/markdown; charset=utf-8',
    vary: rootHeaders.vary || 'Accept',
  };

  const agentResults = evaluateAgentChecks({
    llms: readBuiltResponse('/llms.txt', 'text/plain; charset=utf-8'),
    homepage: readBuiltResponse('/', 'text/html; charset=utf-8'),
    robots: readBuiltResponse('/robots.txt', 'text/plain; charset=utf-8'),
    markdown: markdownResp,
    apiCatalog: readBuiltResponse('/.well-known/api-catalog'),
    target,
  });

  const hostingFailures = evaluateNetlifyHostingGuards({ netlifyConfig, distDir });

  const crawlFailures = crawlResults.filter((r) => !r.pass);
  const agentFailures = agentResults.filter((r) => !r.pass);

  return {
    pin,
    totalPages: allUrls.length,
    pageFailures,
    crawlResults,
    crawlFailures,
    agentResults,
    agentFailures,
    hostingFailures,
    passed:
      pageFailures.length === 0 &&
      crawlFailures.length === 0 &&
      agentFailures.length === 0 &&
      hostingFailures.length === 0,
  };
}

async function main() {
  const result = await runStandardsGate();

  console.log(
    `[standards:check] ${result.pin.repoSlug} v${result.pin.version} (${result.pin.commit.slice(0, 7)}) [target=${result.pin.target}]`
  );
  console.log(
    `  Layer 2 (2-pages): ${result.totalPages - new Set(result.pageFailures.map((f) => f.url)).size}/${result.totalPages} pages clean`
  );
  for (const f of result.pageFailures) {
    console.error(`    [FAIL] ${f.url} ${f.id}: ${f.detail}`);
  }

  console.log(
    `  Layer 2 (site-crawl): ${result.crawlResults.length - result.crawlFailures.length}/${result.crawlResults.length} passed`
  );
  for (const r of result.crawlResults) {
    console.log(`    [${r.pass ? 'PASS' : 'FAIL'}] ${r.id}: ${r.detail}`);
  }

  console.log(
    `  Layer 3 (3-agent-first): ${result.agentResults.length - result.agentFailures.length}/${result.agentResults.length} passed`
  );
  for (const r of result.agentResults) {
    console.log(`    [${r.pass ? 'PASS' : 'FAIL'}] ${r.id}: ${r.detail}`);
  }

  if (result.hostingFailures.length > 0) {
    console.error(`  Netlify hosting guards: ${result.hostingFailures.length} failure(s)`);
    for (const msg of result.hostingFailures) {
      console.error(`    [FAIL] NETLIFY: ${msg}`);
    }
  } else {
    console.log('  Netlify hosting guards: PASS');
  }

  if (!result.passed) {
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`[standards:check] ERROR: ${err.message}`);
    process.exit(1);
  });
}
