#!/usr/bin/env node
/**
 * Layer 2 (Pages) runnable check against a live URL.
 * Usage: node 2-pages/check-pages.mjs --url=https://beauy.com.au [--target=astro-fleet|directories|laravel-api] [--expect-noindex]
 */

import { pathToFileURL } from 'node:url';

const VALID_TARGETS = new Set(['astro-fleet', 'directories', 'laravel-api']);

function getHeader(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') {
    return headers.get(name) || '';
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return Array.isArray(v) ? v.join(', ') : String(v ?? '');
    }
  }
  return '';
}

function parseAttributes(tag) {
  const attrs = {};
  const attrRe = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let m;
  while ((m = attrRe.exec(tag)) !== null) {
    attrs[m[1].toLowerCase()] = (m[2] ?? m[3] ?? m[4] ?? '').trim();
  }
  return attrs;
}

function parseMetaTags(html) {
  const tags = [];
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    tags.push(parseAttributes(m[0]));
  }
  return tags;
}

function parseLinkTags(html) {
  const tags = [];
  for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
    tags.push(parseAttributes(m[0]));
  }
  return tags;
}

function extractCanonicals(links) {
  return links
    .filter((l) => l.rel && l.rel.toLowerCase().split(/\s+/).includes('canonical'))
    .map((l) => l.href || '');
}

/**
 * Pure evaluator for Layer 2 (2-pages) checks.
 * Exported for unit testing without network calls.
 */
export function evaluatePageChecks({
  html = '',
  headers = {},
  targetUrl = '',
  target = 'astro-fleet',
  expectNoindex = false,
} = {}) {
  if (!VALID_TARGETS.has(target)) {
    throw new Error(`Invalid target "${target}". Expected one of: ${[...VALID_TARGETS].join(', ')}`);
  }

  const results = [];
  const metas = parseMetaTags(html);
  const links = parseLinkTags(html);
  const canonicals = extractCanonicals(links);
  const primaryCanonical = canonicals.length === 1 ? canonicals[0] : '';

  // PAGE-01: no internal QA/DB strings (all targets)
  const shaMatch = html.match(/sha256:[0-9a-f]{16,}/i);
  results.push({
    id: 'PAGE-01',
    pass: !shaMatch,
    detail: shaMatch ? `Found leaked hash: ${shaMatch[0]}` : 'No sha256: leaks on page',
  });

  // PAGE-02: no doubled brand suffix in <title> (all targets)
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? titleMatch[1].trim() : '';
  const segments = title.split('|').map((s) => s.trim()).filter(Boolean);
  const doubled = segments.length >= 2 && segments[segments.length - 1] === segments[segments.length - 2];
  results.push({
    id: 'PAGE-02',
    pass: Boolean(title) && !doubled,
    detail: doubled ? `Doubled brand suffix in title: "${title}"` : `Title OK: "${title}"`,
  });

  // PAGE-03: meta description present and sized (100-165 chars) (astro-fleet, directories)
  if (target === 'astro-fleet' || target === 'directories') {
    const descMeta = metas.find((m) => (m.name || '').toLowerCase() === 'description');
    const desc = descMeta ? (descMeta.content || '').trim() : '';
    const descOk = desc.length >= 100 && desc.length <= 165;
    results.push({
      id: 'PAGE-03',
      pass: descOk,
      detail: `Meta description length=${desc.length} (target 100-165)`,
    });
  }

  // PAGE-04: internal links trailing slash (all targets)
  const hrefs = [...html.matchAll(/<a[^>]+href=["'](\/[^"'#?]*)["']/gi)].map((m) => m[1]);
  const badLinks = hrefs.filter((h) => h !== '/' && !h.endsWith('/') && !/\.[a-z0-9]{2,5}$/i.test(h));
  results.push({
    id: 'PAGE-04',
    pass: badLinks.length === 0,
    detail: badLinks.length === 0
      ? `All ${hrefs.length} internal links have trailing slashes`
      : `${badLinks.length} internal links missing trailing slash (e.g. ${badLinks.slice(0, 3).join(', ')})`,
  });

  // PAGE-05: no /explore/ in BreadcrumbList JSON-LD (astro-fleet, directories)
  if (target === 'astro-fleet' || target === 'directories') {
    const ldBlocks = [...html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
    const exploreInBreadcrumb = ldBlocks.some((b) => /BreadcrumbList/i.test(b[1]) && /\/explore\//i.test(b[1]));
    results.push({
      id: 'PAGE-05',
      pass: !exploreInBreadcrumb,
      detail: exploreInBreadcrumb ? 'BreadcrumbList references /explore/' : 'No /explore/ in BreadcrumbList',
    });
  }

  // PAGE-06: images have non-empty alt (all targets)
  const imgs = [...html.matchAll(/<img\b[^>]*>/gi)].map((m) => m[0]);
  const missingAlt = imgs.filter((tag) => {
    const attrs = parseAttributes(tag);
    return !attrs.alt || attrs.alt.length === 0;
  });
  results.push({
    id: 'PAGE-06',
    pass: missingAlt.length === 0,
    detail: missingAlt.length === 0
      ? `All ${imgs.length} <img> tags have non-empty alt`
      : `${missingAlt.length}/${imgs.length} <img> tags missing non-empty alt`,
  });

  // PAGE-08: Open Graph & single twitter:card (public pages only; skip when expectNoindex || laravel-api)
  if (!expectNoindex && target !== 'laravel-api') {
    const issues = [];
    const ogValues = {};
    for (const m of metas) {
      if (m.property && m.property.toLowerCase().startsWith('og:')) {
        ogValues[m.property.toLowerCase()] = m.content || '';
      }
    }
    for (const req of ['og:title', 'og:type', 'og:image', 'og:url', 'og:locale']) {
      if (!ogValues[req]) {
        issues.push(`missing ${req}`);
      }
    }
    if (ogValues['og:locale'] && ogValues['og:locale'].toLowerCase() !== 'en_au') {
      issues.push(`og:locale="${ogValues['og:locale']}" (expected en_AU)`);
    }

    const twitterCardByProp = metas.filter((m) => (m.property || '').toLowerCase() === 'twitter:card');
    if (twitterCardByProp.length > 0) {
      issues.push('twitter:card uses property= instead of name=');
    }
    const twitterCardByName = metas.filter((m) => (m.name || '').toLowerCase() === 'twitter:card');
    if (twitterCardByName.length !== 1) {
      issues.push(`expected 1 meta[name="twitter:card"], found ${twitterCardByName.length}`);
    } else if ((twitterCardByName[0].content || '').toLowerCase() !== 'summary_large_image') {
      issues.push(`twitter:card="${twitterCardByName[0].content}" (expected summary_large_image)`);
    }

    const duplicateTwitter = metas.filter((m) => {
      const key = (m.name || m.property || '').toLowerCase();
      return key === 'twitter:title' || key === 'twitter:description' || key === 'twitter:image';
    });
    if (duplicateTwitter.length > 0) {
      const names = [...new Set(duplicateTwitter.map((m) => (m.name || m.property || '').toLowerCase()))];
      issues.push(`duplicate twitter tags present: ${names.join(', ')}`);
    }

    if (primaryCanonical && ogValues['og:url'] && ogValues['og:url'] !== primaryCanonical) {
      issues.push(`og:url (${ogValues['og:url']}) != canonical (${primaryCanonical})`);
    }

    results.push({
      id: 'PAGE-08',
      pass: issues.length === 0,
      detail: issues.length === 0
        ? 'OG tags + single name="twitter:card" OK'
        : `OG/Twitter issues: ${issues.join('; ')}`,
    });
  }

  // PAGE-09: canonical URL RFC 6596 (astro-fleet, directories)
  if (target === 'astro-fleet' || target === 'directories') {
    const valid = canonicals.length === 1 && /^https:\/\/\S+/i.test(canonicals[0]);
    let detail;
    if (canonicals.length !== 1) {
      detail = `Expected 1 rel="canonical", found ${canonicals.length}`;
    } else if (!/^https:\/\/\S+/i.test(canonicals[0])) {
      detail = `Canonical is not an absolute https:// URL: "${canonicals[0]}"`;
    } else {
      detail = `Canonical OK: ${canonicals[0]}`;
    }
    results.push({
      id: 'PAGE-09',
      pass: valid,
      detail,
    });
  }

  // PAGE-10: <html lang="en-AU"> and no legacy Content-Language meta (all targets)
  const htmlTagMatch = html.match(/<html\b[^>]*>/i);
  const htmlAttrs = htmlTagMatch ? parseAttributes(htmlTagMatch[0]) : {};
  const langVal = (htmlAttrs.lang || '').trim();
  const hasLegacyContentLang = metas.some((m) => (m['http-equiv'] || '').toLowerCase() === 'content-language');
  const langIssues = [];
  if (langVal.toLowerCase() !== 'en-au') {
    langIssues.push(`<html lang="${langVal || '(missing)'}"> (expected en-AU)`);
  }
  if (hasLegacyContentLang) {
    langIssues.push('legacy <meta http-equiv="Content-Language"> present');
  }
  results.push({
    id: 'PAGE-10',
    pass: langIssues.length === 0,
    detail: langIssues.length === 0
      ? `lang="en-AU" OK and no legacy Content-Language meta`
      : langIssues.join('; '),
  });

  // PAGE-12: syndication feed auto-discovery (directories only)
  if (target === 'directories') {
    const feedLinks = links.filter((l) => {
      const relTokens = (l.rel || '').toLowerCase().split(/\s+/);
      const typeVal = (l.type || '').toLowerCase();
      return relTokens.includes('alternate')
        && (typeVal === 'application/rss+xml' || typeVal === 'application/atom+xml')
        && Boolean(l.href);
    });
    results.push({
      id: 'PAGE-12',
      pass: feedLinks.length > 0,
      detail: feedLinks.length > 0
        ? `Syndication feed link found (${feedLinks[0].type}: ${feedLinks[0].href})`
        : 'Missing <link rel="alternate"> for application/rss+xml or application/atom+xml',
    });
  }

  // PAGE-15: page-level robots meta & X-Robots-Tag (all targets)
  const xRobots = getHeader(headers, 'x-robots-tag').toLowerCase();
  const robotsMetas = metas
    .filter((m) => (m.name || '').toLowerCase() === 'robots')
    .map((m) => (m.content || '').toLowerCase());
  const requireNoindex = expectNoindex || target === 'laravel-api';

  if (requireNoindex) {
    const ok = xRobots.includes('noindex') && xRobots.includes('nofollow');
    results.push({
      id: 'PAGE-15',
      pass: ok,
      detail: ok
        ? `X-Robots-Tag enforces noindex, nofollow ("${xRobots}")`
        : `Expected X-Robots-Tag containing noindex and nofollow, got "${xRobots || '(missing)'}"`,
    });
  } else {
    const blockedByHeader = xRobots.includes('noindex');
    const blockedByMeta = robotsMetas.some((c) => c.includes('noindex'));
    const ok = !blockedByHeader && !blockedByMeta;
    const reasons = [];
    if (blockedByHeader) reasons.push(`X-Robots-Tag="${xRobots}"`);
    if (blockedByMeta) reasons.push(`meta[name="robots"] contains noindex`);
    results.push({
      id: 'PAGE-15',
      pass: ok,
      detail: ok
        ? 'No unexpected noindex directive on public page'
        : `Unexpected noindex on public page: ${reasons.join('; ')}`,
    });
  }

  return results;
}

async function main() {
  const urlArg = process.argv.find((a) => a.startsWith('--url='));
  if (!urlArg) {
    console.error('Usage: node 2-pages/check-pages.mjs --url=<https://example.com> [--target=astro-fleet|directories|laravel-api] [--expect-noindex]');
    process.exit(2);
  }

  const targetArg = process.argv.find((a) => a.startsWith('--target='));
  const target = targetArg ? targetArg.slice('--target='.length) : 'astro-fleet';
  if (!VALID_TARGETS.has(target)) {
    console.error(`Invalid --target="${target}". Expected one of: ${[...VALID_TARGETS].join(', ')}`);
    process.exit(2);
  }
  const expectNoindex = process.argv.includes('--expect-noindex');

  const targetUrl = urlArg.slice('--url='.length).replace(/\/+$/, '') + '/';

  const res = await fetch(targetUrl, { redirect: 'follow' });
  if (!res.ok) {
    console.error(`FAIL: HTTP ${res.status} fetching ${targetUrl}`);
    process.exit(1);
  }
  const html = await res.text();
  const results = evaluatePageChecks({
    html,
    headers: res.headers,
    targetUrl,
    target,
    expectNoindex,
  });

  console.log(`Layer 2 (2-pages) check for ${targetUrl} [target=${target}${expectNoindex ? ', expect-noindex' : ''}]`);
  for (const r of results) {
    console.log(`  [${r.pass ? 'PASS' : 'FAIL'}] ${r.id}: ${r.detail}`);
  }
  const failed = results.filter((r) => !r.pass).length;
  console.log(`Summary: ${results.length - failed}/${results.length} passed`);
  process.exit(failed > 0 ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
