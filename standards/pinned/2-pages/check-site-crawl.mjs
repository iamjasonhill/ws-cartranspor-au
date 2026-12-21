#!/usr/bin/env node
/**
 * Layer 2 (Pages) site-wide crawl checks against a live origin.
 * Promotes the 6 LOCAL-* site-wide checks (PAGE-16..PAGE-21) from N-2026-1220-024 / N-2026-1220-037.
 * Usage: node 2-pages/check-site-crawl.mjs --url=https://example.com.au [--target=astro-fleet|directories] [--delay-ms=500] [--max-pages=0] [--timeout-ms=15000]
 */

import { pathToFileURL } from 'node:url';

const VALID_TARGETS = new Set(['astro-fleet', 'directories']);
const DEFAULT_TIMEOUT_MS = 15000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const PRICING_PATH_RE = /cost|price|pricing|rates/i;
const UTILITY_PATH_RE = /^\/(?:privacy|privacy-policy|terms|terms-and-conditions|legal|404|thank-you|thanks|contact|contact-us|sitemap)(?:\/|$)/i;
const ASSET_EXT_RE = /\.(?:xml|pdf|jpe?g|png|webp|svg|gif|ico|css|js|mjs|cjs|json|txt|md|woff2?|ttf|eot|zip)(?:[?#].*)?$/i;
const PRICE_CONTAINER_RE = /\b(?:id|class)=["'][^"']*(?:price-table|pricing-table|price-cards|\bprices\b|\bpricing\b|\brates\b)[^"']*["']/i;
const LOADING_PRICES_RE = /\b(?:loading\s+prices|calculating\s+(?:live\s+)?prices|prices?\s+(?:are\s+)?loading)\b/i;

function getHeader(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return headers.get(name) || '';
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return Array.isArray(v) ? v.join(', ') : String(v ?? '');
  }
  return '';
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

function stripHtmlToText(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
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

function normalizeLinkGraphKey(urlStr) {
  try {
    const u = new URL(urlStr);
    let pathname = u.pathname || '/';
    if (pathname.length > 1) pathname = pathname.replace(/\/+$/, '');
    return `${u.origin.toLowerCase()}${pathname}${u.search}`;
  } catch {
    return String(urlStr || '').trim().toLowerCase();
  }
}

function shortPath(urlStr, baseUrl) {
  try {
    const u = new URL(urlStr);
    const b = new URL(baseUrl);
    if (u.origin === b.origin) return u.pathname + u.search;
    return urlStr;
  } catch {
    return urlStr;
  }
}

export function extractPageCrawlSignals(html, pageUrl, originHost, { target = 'astro-fleet' } = {}) {
  if (!VALID_TARGETS.has(target)) {
    throw new Error(`Invalid target "${target}". Expected one of: ${[...VALID_TARGETS].join(', ')}`);
  }
  const source = String(html || '');
  const titleMatch = source.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, ' ').trim() : '';

  let description = '';
  for (const m of source.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = parseAttributes(m[0]);
    if ((attrs.name || '').toLowerCase() === 'description') {
      description = decodeHtmlEntities(attrs.content || '').replace(/\s+/g, ' ').trim();
      break;
    }
  }

  const bodyText = stripHtmlToText(source);
  const mainMatch = source.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
  const hasMainTag = Boolean(mainMatch);
  const mainText = hasMainTag ? stripHtmlToText(mainMatch[1]) : '';
  const mainTextLength = hasMainTag ? mainText.length : null;
  const h1Match = source.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i);
  const hasH1 = Boolean(h1Match && stripHtmlToText(h1Match[1]).length > 0);

  let pathname = '/';
  try {
    pathname = new URL(pageUrl).pathname || '/';
  } catch {
    pathname = String(pageUrl || '/');
  }
  const isPricingUrl =
    target !== 'directories' && PRICING_PATH_RE.test(pathname) && !UTILITY_PATH_RE.test(pathname);
  const currencyScopeHtml = hasMainTag ? mainMatch[1] : source;
  const currencyScopeText = hasMainTag ? mainText : bodyText;
  const hasCurrencyFigure = /\$\s*\d/.test(currencyScopeText);
  const hasEmptyPriceContainer =
    !hasCurrencyFigure &&
    (PRICE_CONTAINER_RE.test(currencyScopeHtml) || LOADING_PRICES_RE.test(currencyScopeText));

  const hostLower = String(originHost || '').toLowerCase();
  const links = new Set();
  for (const m of source.matchAll(/<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi)) {
    const rawHref = decodeHtmlEntities(m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (!rawHref || /^(?:#|mailto:|tel:|javascript:|data:)/i.test(rawHref)) continue;
    let resolved;
    try {
      resolved = new URL(rawHref, pageUrl);
    } catch {
      continue;
    }
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') continue;
    if (hostLower && resolved.hostname.toLowerCase() !== hostLower) continue;
    resolved.hash = '';
    links.add(resolved.toString());
  }

  return {
    title,
    titleNormalized: title.toLowerCase(),
    description,
    descriptionNormalized: description.toLowerCase(),
    bodyTextLength: bodyText.length,
    hasMainTag,
    mainTextLength,
    hasH1,
    isPricingUrl,
    hasCurrencyFigure,
    hasEmptyPriceContainer,
    outboundInternalLinks: [...links],
  };
}

/**
 * Pure evaluator for Layer 2 site-wide crawl checks (PAGE-16..PAGE-21).
 * Exported for unit testing without network calls.
 */
export function evaluateSiteCrawlChecks({
  baseUrl,
  homepage,
  sitemap,
  pages = [],
  extraLinks = [],
  target = 'astro-fleet',
  maxPages = 0,
} = {}) {
  if (!VALID_TARGETS.has(target)) {
    throw new Error(`Invalid target "${target}". Expected one of: ${[...VALID_TARGETS].join(', ')}`);
  }
  const allPageRecords = [homepage, ...pages].filter(Boolean);
  const allFetchedRecords = [...allPageRecords, ...extraLinks];

  const statusByUrl = new Map();
  for (const rec of allFetchedRecords) {
    if (rec.url && !statusByUrl.has(rec.url)) statusByUrl.set(rec.url, rec);
  }

  const linkSources = new Map();
  for (const rec of allPageRecords) {
    if (rec.status !== 'checked') continue;
    const srcLabel = shortPath(rec.url, baseUrl);
    for (const targetUrl of rec.outboundInternalLinks || []) {
      if (!linkSources.has(targetUrl)) linkSources.set(targetUrl, new Set());
      linkSources.get(targetUrl).add(srcLabel);
    }
  }

  // PAGE-16: no dead internal links or sitemap 4xx URLs
  const deadLinks = [];
  const seenDead = new Set();
  for (const [targetUrl, srcSet] of [...linkSources.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const rec = statusByUrl.get(targetUrl);
    if (!rec) continue;
    const st = Number(rec.httpStatus) || 0;
    if (st >= 400 && st < 500) {
      seenDead.add(targetUrl);
      deadLinks.push({
        url: targetUrl,
        path: shortPath(targetUrl, baseUrl),
        status: st,
        sourcePages: [...srcSet].sort().slice(0, 3),
      });
    }
  }
  for (const rec of pages) {
    if (!rec || !rec.url || seenDead.has(rec.url)) continue;
    const st = Number(rec.httpStatus) || 0;
    if (st >= 400 && st < 500) {
      seenDead.add(rec.url);
      deadLinks.push({
        url: rec.url,
        path: shortPath(rec.url, baseUrl),
        status: st,
        sourcePages: ['(sitemap)'],
      });
    }
  }

  // PAGE-17: no server-error or network-failed pages (5xx / network error)
  const serverErrors = [];
  const seenServerErr = new Set();
  for (const rec of allFetchedRecords) {
    const st = Number(rec.httpStatus) || 0;
    const isRedirectErr = Boolean(rec.loopDetected || rec.tooManyRedirects || rec.missingLocation);
    if ((st >= 500 || (st === 0 && !isRedirectErr)) && !seenServerErr.has(rec.url)) {
      seenServerErr.add(rec.url);
      serverErrors.push({
        url: rec.url,
        path: shortPath(rec.url, baseUrl),
        status: st,
        reason: rec.reason || `HTTP ${st}`,
      });
    }
  }

  // PAGE-18: no redirect chains (>1 hop), loops, or broken 3xx missing Location
  const redirectIssues = [];
  const seenRedirect = new Set();
  let singleHopCount = 0;
  for (const rec of allFetchedRecords) {
    const hops = Number(rec.redirectHops ?? (rec.redirectChain?.length || 0)) || 0;
    const broken = Boolean(rec.loopDetected || rec.tooManyRedirects || rec.missingLocation);
    if (hops === 1 && !broken) {
      singleHopCount += 1;
      continue;
    }
    if ((broken || hops >= 2) && !seenRedirect.has(rec.url)) {
      seenRedirect.add(rec.url);
      const kind = rec.loopDetected
        ? 'loop'
        : rec.tooManyRedirects
          ? `too_many_hops(${hops})`
          : rec.missingLocation
            ? 'missing_location'
            : `${hops}_hops`;
      redirectIssues.push({
        url: rec.url,
        path: shortPath(rec.url, baseUrl),
        kind,
        hops,
      });
    }
  }

  // PAGE-19: no orphaned sitemap pages (0 inbound internal links)
  let orphanResult;
  const selectedUrls = sitemap?.selectedUrls || [];
  const sitemapTruncated = Boolean(sitemap?.truncated) || (maxPages > 0 && selectedUrls.length > maxPages);
  if (!sitemap || sitemap.status !== 'ok') {
    orphanResult = {
      id: 'PAGE-19',
      pass: true,
      status: 'unchecked',
      detail: 'UNCHECKED (no reachable sitemap to compute orphan pages)',
      items: [],
    };
  } else if (sitemapTruncated) {
    orphanResult = {
      id: 'PAGE-19',
      pass: true,
      status: 'unchecked',
      detail: `UNCHECKED (capped at --max-pages=${maxPages || pages.length}; crawled ${pages.length}/${selectedUrls.length} non-home sitemap URL(s))`,
      items: [],
    };
  } else {
    const redirectTargetByKey = new Map();
    for (const rec of allFetchedRecords) {
      if (rec.url && rec.finalUrl && rec.url !== rec.finalUrl) {
        redirectTargetByKey.set(normalizeLinkGraphKey(rec.url), normalizeLinkGraphKey(rec.finalUrl));
      }
    }
    const inboundKeys = new Set();
    for (const rec of allPageRecords) {
      if (rec.status !== 'checked') continue;
      const srcKey = normalizeLinkGraphKey(rec.finalUrl || rec.url);
      for (const rawTarget of rec.outboundInternalLinks || []) {
        const targetKey = normalizeLinkGraphKey(rawTarget);
        const resolvedKey = redirectTargetByKey.get(targetKey) || targetKey;
        if (targetKey !== srcKey) inboundKeys.add(targetKey);
        if (resolvedKey !== srcKey) inboundKeys.add(resolvedKey);
      }
    }
    const orphans = (sitemap.selectedUrls || [])
      .filter((smUrl) => !inboundKeys.has(normalizeLinkGraphKey(smUrl)))
      .map((url) => ({ url, path: shortPath(url, baseUrl) }));
    orphanResult = {
      id: 'PAGE-19',
      pass: orphans.length === 0,
      status: orphans.length === 0 ? 'pass' : 'fail',
      detail:
        orphans.length === 0
          ? `0 orphaned sitemap pages (${(sitemap.selectedUrls || []).length} non-home URL(s) linked)`
          : `${orphans.length} orphaned sitemap page(s) (e.g. ${orphans.slice(0, 3).map((i) => i.path).join(', ')})`,
      items: orphans,
    };
  }

  // PAGE-20: unique <title> and <meta name="description"> across site
  const titleGroups = new Map();
  const descGroups = new Map();
  const checkedPages = allPageRecords.filter((r) => r.status === 'checked');
  for (const rec of checkedPages) {
    const pLabel = shortPath(rec.url, baseUrl);
    if (rec.titleNormalized) {
      if (!titleGroups.has(rec.titleNormalized)) titleGroups.set(rec.titleNormalized, []);
      titleGroups.get(rec.titleNormalized).push(pLabel);
    }
    if (rec.descriptionNormalized) {
      if (!descGroups.has(rec.descriptionNormalized)) descGroups.set(rec.descriptionNormalized, []);
      descGroups.get(rec.descriptionNormalized).push(pLabel);
    }
  }
  const dupTitles = [...titleGroups.values()].filter((paths) => paths.length >= 2);
  const dupDescs = [...descGroups.values()].filter((paths) => paths.length >= 2);
  const dupMetaPass = dupTitles.length === 0 && dupDescs.length === 0;
  const dupParts = [];
  if (dupTitles.length > 0) dupParts.push(`${dupTitles.length} dup title group(s)`);
  if (dupDescs.length > 0) dupParts.push(`${dupDescs.length} dup desc group(s)`);

  // PAGE-21: served HTML content-presence (body text, <main>, pricing $N, <h1>)
  const contentIssues = [];
  for (const rec of checkedPages) {
    const reasons = [];
    if (typeof rec.bodyTextLength === 'number' && rec.bodyTextLength <= 500) {
      reasons.push(`thin body (${rec.bodyTextLength} chars)`);
    }
    if (rec.hasMainTag && typeof rec.mainTextLength === 'number' && rec.mainTextLength < 100) {
      reasons.push(`empty <main> (${rec.mainTextLength} chars)`);
    }
    if (target !== 'directories' && rec.isPricingUrl && rec.hasCurrencyFigure === false) {
      reasons.push('pricing URL with zero $N figures');
    }
    if (rec.hasEmptyPriceContainer) {
      reasons.push('price container with zero $N figures');
    }
    if (rec.hasH1 === false) {
      reasons.push('missing <h1>');
    }
    if (reasons.length > 0) {
      contentIssues.push({ url: rec.url, path: shortPath(rec.url, baseUrl), reasons });
    }
  }

  return [
    {
      id: 'PAGE-16',
      pass: deadLinks.length === 0,
      status: deadLinks.length === 0 ? 'pass' : 'fail',
      detail:
        deadLinks.length === 0
          ? `0 dead internal links or sitemap 4xx URLs (checked ${linkSources.size} internal target(s), ${pages.length} sitemap page(s))`
          : `${deadLinks.length} dead internal link(s) or sitemap 4xx URL(s) (e.g. ${deadLinks.slice(0, 3).map((i) => `${i.path} [${i.status}${i.sourcePages[0] === '(sitemap)' ? ' sitemap' : ''}]`).join(', ')})`,
      items: deadLinks,
    },
    {
      id: 'PAGE-17',
      pass: serverErrors.length === 0,
      status: serverErrors.length === 0 ? 'pass' : 'fail',
      detail:
        serverErrors.length === 0
          ? `0 server/network errors across ${allFetchedRecords.length} fetched URL(s)`
          : `${serverErrors.length} server/network error(s) (e.g. ${serverErrors.slice(0, 3).map((i) => `${i.path} [${i.status || 'NET'}]`).join(', ')})`,
      items: serverErrors,
    },
    {
      id: 'PAGE-18',
      pass: redirectIssues.length === 0,
      status: redirectIssues.length === 0 ? 'pass' : 'fail',
      singleHopCount,
      detail:
        redirectIssues.length === 0
          ? `0 redirect chains/loops (${singleHopCount} single-hop redirect(s) OK)`
          : `${redirectIssues.length} redirect chain/loop issue(s) (e.g. ${redirectIssues.slice(0, 3).map((i) => `${i.path} [${i.kind}]`).join(', ')})`,
      items: redirectIssues,
    },
    orphanResult,
    {
      id: 'PAGE-20',
      pass: dupMetaPass,
      status: dupMetaPass ? 'pass' : 'fail',
      detail: dupMetaPass
        ? `0 duplicate titles or meta descriptions across ${checkedPages.length} page(s)`
        : dupParts.join('; '),
      duplicateTitles: dupTitles,
      duplicateDescriptions: dupDescs,
    },
    {
      id: 'PAGE-21',
      pass: contentIssues.length === 0,
      status: contentIssues.length === 0 ? 'pass' : 'fail',
      detail:
        contentIssues.length === 0
          ? `0 content-presence issues across ${checkedPages.length} page(s)`
          : `${contentIssues.length} page(s) with content issues (e.g. ${contentIssues.slice(0, 3).map((i) => `${i.path}: ${i.reasons.join('+')}`).join('; ')})`,
      items: contentIssues,
    },
  ];
}

export async function fetchFollowManual(
  url,
  { readBody = true, maxRedirects = 10, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = fetch } = {},
) {
  const redirectChain = [];
  const seen = new Set([url]);
  let current = url;
  while (true) {
    let res;
    try {
      const signal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
      res = await fetchImpl(current, signal ? { redirect: 'manual', signal } : { redirect: 'manual' });
    } catch (err) {
      const isTimeout = err?.name === 'TimeoutError' || (timeoutMs > 0 && err?.name === 'AbortError');
      return {
        ok: false,
        httpStatus: 0,
        url,
        finalUrl: current,
        text: '',
        reason: isTimeout ? `Timeout after ${timeoutMs}ms` : err?.message || String(err),
        redirectChain,
        redirectHops: redirectChain.length,
        loopDetected: false,
        tooManyRedirects: false,
        missingLocation: false,
      };
    }
    if (REDIRECT_STATUSES.has(res.status)) {
      const loc = getHeader(res.headers, 'location').trim();
      res.body?.cancel?.().catch?.(() => {});
      if (!loc) {
        return {
          ok: false,
          httpStatus: res.status,
          url,
          finalUrl: current,
          text: '',
          reason: `HTTP ${res.status} missing Location`,
          redirectChain,
          redirectHops: redirectChain.length,
          loopDetected: false,
          tooManyRedirects: false,
          missingLocation: true,
        };
      }
      const next = new URL(loc, current).toString();
      redirectChain.push({ from: current, status: res.status, to: next });
      if (seen.has(next)) {
        return {
          ok: false,
          httpStatus: res.status,
          url,
          finalUrl: next,
          text: '',
          reason: `Redirect loop at ${next}`,
          redirectChain,
          redirectHops: redirectChain.length,
          loopDetected: true,
          tooManyRedirects: false,
          missingLocation: false,
        };
      }
      if (redirectChain.length >= maxRedirects) {
        return {
          ok: false,
          httpStatus: res.status,
          url,
          finalUrl: next,
          text: '',
          reason: `Too many redirects (>=${maxRedirects})`,
          redirectChain,
          redirectHops: redirectChain.length,
          loopDetected: false,
          tooManyRedirects: true,
          missingLocation: false,
        };
      }
      seen.add(next);
      current = next;
      continue;
    }
    const text = readBody ? await res.text() : (res.body?.cancel?.().catch?.(() => {}), '');
    return {
      ok: res.ok,
      httpStatus: res.status,
      url,
      finalUrl: res.url || current,
      text,
      reason: res.ok ? null : `HTTP ${res.status}`,
      redirectChain,
      redirectHops: redirectChain.length,
      loopDetected: false,
      tooManyRedirects: false,
      missingLocation: false,
    };
  }
}

export async function discoverSitemapUrls(
  baseUrl,
  originHost,
  sleep = () => Promise.resolve(),
  { timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = fetch } = {},
) {
  const visited = new Set();
  const urls = new Set();
  let foundSitemap = false;
  async function walk(smUrl, depth) {
    if (depth > 3 || visited.has(smUrl)) return;
    visited.add(smUrl);
    await sleep();
    const res = await fetchFollowManual(smUrl, { timeoutMs, fetchImpl });
    if (!res.ok) return;
    const isIndex = /<sitemapindex\b/i.test(res.text);
    const isSet = /<urlset\b/i.test(res.text);
    if (!isIndex && !isSet) return;
    foundSitemap = true;
    const locs = (res.text.match(/<loc\b[^>]*>([\s\S]*?)<\/loc>/gi) || [])
      .map((m) => decodeHtmlEntities(m.replace(/<\/?loc\b[^>]*>/gi, '').trim()))
      .filter(Boolean);
    if (isIndex) {
      for (const child of locs.slice(0, 50)) await walk(child, depth + 1);
      return;
    }
    for (const loc of locs) {
      try {
        const u = new URL(loc);
        if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== originHost) continue;
        if (ASSET_EXT_RE.test(u.pathname) || u.pathname === '/' || u.pathname === '') continue;
        urls.add(u.toString());
      } catch {
        // ignore invalid loc
      }
    }
  }
  await walk(`${baseUrl}/sitemap-index.xml`, 0);
  if (urls.size === 0) await walk(`${baseUrl}/sitemap.xml`, 0);
  if (!foundSitemap || urls.size === 0) {
    await sleep();
    const robotsRes = await fetchFollowManual(`${baseUrl}/robots.txt`, { timeoutMs, fetchImpl });
    if (robotsRes.ok && robotsRes.text) {
      const declared = new Set();
      for (const rawLine of robotsRes.text.split(/\r?\n/)) {
        const line = rawLine.replace(/#.*$/, '').trim();
        const match = line.match(/^sitemap\s*:\s*(\S+)/i);
        if (!match) continue;
        try {
          const u = new URL(match[1]);
          if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
          if (u.hostname.toLowerCase() !== originHost) continue;
          declared.add(u.toString());
        } catch {
          // ignore invalid Sitemap URL
        }
      }
      for (const smUrl of declared) {
        await walk(smUrl, 0);
      }
    }
  }
  return { status: foundSitemap ? 'ok' : 'unchecked', selectedUrls: [...urls].sort() };
}

async function main() {
  const urlArg = process.argv.find((a) => a.startsWith('--url='));
  if (!urlArg) {
    console.error('Usage: node 2-pages/check-site-crawl.mjs --url=<https://example.com.au> [--target=astro-fleet|directories] [--delay-ms=500] [--max-pages=0] [--timeout-ms=15000]');
    process.exit(2);
  }
  const targetArg = process.argv.find((a) => a.startsWith('--target='));
  const target = targetArg ? targetArg.slice('--target='.length) : 'astro-fleet';
  if (!VALID_TARGETS.has(target)) {
    console.error(`Invalid --target="${target}". Expected one of: ${[...VALID_TARGETS].join(', ')}`);
    process.exit(2);
  }
  const delayArg = process.argv.find((a) => a.startsWith('--delay-ms='));
  const maxPagesArg = process.argv.find((a) => a.startsWith('--max-pages='));
  const timeoutArg = process.argv.find((a) => a.startsWith('--timeout-ms='));
  const delayMs = delayArg ? Number.parseInt(delayArg.slice('--delay-ms='.length), 10) : 500;
  const maxPages = maxPagesArg ? Number.parseInt(maxPagesArg.slice('--max-pages='.length), 10) : 0;
  const timeoutMs = timeoutArg ? Number.parseInt(timeoutArg.slice('--timeout-ms='.length), 10) : DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    console.error(`Invalid --timeout-ms="${timeoutArg.slice('--timeout-ms='.length)}". Expected a non-negative integer.`);
    process.exit(2);
  }
  const baseUrl = new URL(urlArg.slice('--url='.length)).origin;
  const originHost = new URL(baseUrl).hostname.toLowerCase();
  const sleep = () => (delayMs > 0 ? new Promise((r) => setTimeout(r, delayMs)) : Promise.resolve());

  const homeRaw = await fetchFollowManual(`${baseUrl}/`, { timeoutMs });
  const homepage = homeRaw.ok
    ? { ...homeRaw, status: 'checked', ...extractPageCrawlSignals(homeRaw.text, homeRaw.finalUrl, originHost, { target }) }
    : { ...homeRaw, status: 'unchecked', outboundInternalLinks: [] };

  const sitemap = homeRaw.ok
    ? await discoverSitemapUrls(baseUrl, originHost, sleep, { timeoutMs })
    : { status: 'unchecked', selectedUrls: [] };
  const targetUrls = maxPages > 0 ? sitemap.selectedUrls.slice(0, maxPages) : sitemap.selectedUrls;
  const truncated = maxPages > 0 && sitemap.selectedUrls.length > maxPages;
  const pages = [];
  for (const pageUrl of targetUrls) {
    await sleep();
    const raw = await fetchFollowManual(pageUrl, { timeoutMs });
    pages.push(
      raw.ok
        ? { ...raw, status: 'checked', ...extractPageCrawlSignals(raw.text, raw.finalUrl, originHost, { target }) }
        : { ...raw, status: 'unchecked', outboundInternalLinks: [] },
    );
  }

  const fetched = new Set([homepage.url, homepage.finalUrl, ...pages.flatMap((p) => [p.url, p.finalUrl])]);
  const extraTargets = new Set();
  for (const p of [homepage, ...pages]) {
    for (const link of p.outboundInternalLinks || []) {
      if (!fetched.has(link)) extraTargets.add(link);
    }
  }
  const extraLinks = [];
  for (const linkUrl of [...extraTargets].sort()) {
    await sleep();
    extraLinks.push(await fetchFollowManual(linkUrl, { readBody: false, timeoutMs }));
  }

  const results = evaluateSiteCrawlChecks({
    baseUrl,
    homepage,
    sitemap: { ...sitemap, truncated },
    pages,
    extraLinks,
    target,
    maxPages,
  });
  console.log(`Layer 2 site-wide crawl for ${baseUrl}/ [target=${target}${maxPages > 0 ? `, max-pages=${maxPages}` : ''}] (${1 + pages.length} page(s), ${extraLinks.length} extra link(s))`);
  for (const r of results) {
    const tag = r.status === 'unchecked' ? 'UNCHECKED' : r.pass ? 'PASS' : 'FAIL';
    console.log(`  [${tag}] ${r.id}: ${r.detail}`);
  }
  const failed = results.filter((r) => r.status !== 'unchecked' && !r.pass).length;
  console.log(`Summary: ${results.length - failed}/${results.length} passed`);
  process.exit(failed > 0 ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
