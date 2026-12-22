#!/usr/bin/env node
/**
 * Layer 2 (Pages) site-wide crawl checks against a live origin.
 * Promotes the 6 LOCAL-* site-wide checks (PAGE-16..PAGE-21) from N-2026-1220-024 / N-2026-1220-037.
 * Usage: node 2-pages/check-site-crawl.mjs --url=https://example.com.au [--target=astro-fleet|directories] [--delay-ms=500] [--max-pages=0] [--timeout-ms=15000] [--json]
 */

import { pathToFileURL } from 'node:url';

export const STANDARDS_VERSION = '0.5.0';
const VALID_TARGETS = new Set(['astro-fleet', 'directories']);
const DEFAULT_TIMEOUT_MS = 15000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NON_DEAD_4XX = new Set([401, 403, 405, 429]);
const PRICING_PATH_RE = /(?:^|[^a-z])(?:costs?|prices?|pricing|rates)(?=$|[^a-z])/i;
const EDITORIAL_COST_PATH_RE =
  /(?:^|\/)(?:blog|news|articles?|faq|faqs|tips|how-to|what-affects|what-determines|why-|factors-affecting|understanding-)|(?:^|[-/])factors(?:[-/]|$)/i;
const EDITORIAL_COST_TITLE_RE =
  /^\s*(?:factors\s+(?:affecting|that\s+affect|influencing)|what\s+(?:affects?|determines?|impacts?|influences?)|why\s+|understanding\s+|tips\s+(?:for|to)\s+)/i;
const PRICING_TITLE_OR_H1_RE =
  /^\s*price\s*(?:\||$)|\b(?:pricing|prices|costs?|rates|tariffs?)\b|\b(?:transport|shipping|moving|delivery|freight|carrier|backloading|removal(?:ist)?s?|vehicle|car|auto|interstate|route|corridor|average|indicative|estimated|typical|current|live|instant|quote|standard|depot|door|total|final|cheapest|lowest|starting|guide)\s+price\b(?!,\s*(?:WA|SA|NSW|VIC|QLD|NT|TAS|ACT)\b)|\bprice\s+(?:guide|list|table|matrix|index|chart|range|estimates?|calculator|estimator|comparison|breakdown|overview|options|schedule|check(?:er)?)\b|\bprice\s+(?:of|for)\s+(?:car|vehicle|auto|interstate|moving|shipping|transport|backloading|removal|freight|delivery)\b/i;
const PRICING_SECTION_HEADING_RE =
  /^\s*(?:pricing|prices|rates|costs?|price\s+(?:guide|list|table|matrix|breakdown|range|estimates?)|cost\s+(?:guide|breakdown|estimates?))\s*$|\b(?:(?:car|vehicle|auto|interstate|moving|shipping|transport|corridor|route|backloading|removal(?:ist)?s?|depot|door|indicative|estimated|typical|current|live|sample|average)\s+(?:prices|pricing|costs?|rates)|(?:price|pricing|cost|rate)\s+(?:table|list|guide|matrix|index|chart|breakdown|estimates?|schedule|card|range|calculator|estimator|comparison))\b/i;
const PRICING_BODY_PRESENTATION_RE =
  /\b(?:(?:price|pricing)\s+(?:table|list|guide|matrix|breakdown|schedule)|rate\s+(?:card|table|schedule)|indicative\s+(?:prices|rates|costs)|corridor\s+(?:prices|pricing|rates))\b/i;
const UTILITY_PATH_RE = /^\/(?:privacy|privacy-policy|terms|terms-and-conditions|legal|404|thank-you|thanks|contact|contact-us|sitemap)(?:\/|$)/i;
const SHORT_OK_PATH_RE =
  /^\/(?:privacy|privacy-policy|terms|terms-and-conditions|legal|404|thank-you|thanks|contact|contact-us|sitemap|quote|quote-page|get-a-quote|request-a-quote|book|booking|search|login|register)(?:\/|$)/i;
const ASSET_EXT_RE = /\.(?:xml|pdf|jpe?g|png|webp|svg|gif|ico|css|js|mjs|cjs|json|txt|md|woff2?|ttf|eot|zip)(?:[?#].*)?$/i;
const PRICE_CONTAINER_TAGS = ['table', 'div', 'section', 'ul', 'ol', 'dl'];
const PRICE_CONTAINER_TOKEN_RE =
  /(?:^|[-_])(?:price-table|pricing-table|price-cards|pricing-cards|rate-table|rate-cards|price-list|pricing-grid|price-matrix|price-section|prices-section|price-block)(?=$|[-_])|^prices$|^pricing$|^rates$/i;
const LOADING_PRICES_RE = /\b(?:loading\s+prices|calculating\s+(?:live\s+)?prices|prices?\s+(?:are\s+)?loading)\b/i;

const NAMED_ENTITIES = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  ndash: '–',
  mdash: '—',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
};

function truncate(val, max = 160) {
  const s = String(val ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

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
  return String(str || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
    const lower = entity.toLowerCase();
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return Object.hasOwn(NAMED_ENTITIES, lower) ? NAMED_ENTITIES[lower] : match;
  });
}

function stripNonMarkupBlocks(html) {
  return String(html || '').replace(
    /<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>/gi,
    ' ',
  );
}

function stripHtmlToText(html) {
  return String(html || '')
    .replace(/<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>|<noscript\b[^>]*>[\s\S]*?<\/noscript>|<template\b[^>]*>[\s\S]*?<\/template>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripHeadAndCommentsForBody(html) {
  const source = String(html || '');
  const withoutComments = source.replace(/<!--[\s\S]*?-->/g, ' ');
  const bodyMatch = withoutComments.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  if (bodyMatch) return bodyMatch[1];
  return withoutComments.replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, ' ');
}

function findTagEnd(source, startIndex) {
  let quote = null;
  for (let i = startIndex; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i + 1;
    }
  }
  return -1;
}

function parseAttributes(tag) {
  const attrs = {};
  const inner = String(tag || '')
    .replace(/^<\s*[a-zA-Z][\w:-]*/, '')
    .replace(/\/?\s*>$/, '');
  const attrRe = /([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = attrRe.exec(inner)) !== null) {
    const key = m[1].toLowerCase();
    const rawVal = m[2] ?? m[3] ?? m[4] ?? '';
    attrs[key] = rawVal.trim();
  }
  return attrs;
}

function extractStartTags(html, tagName) {
  const source = String(html || '');
  const tags = [];
  const openRe = new RegExp(`<${tagName}(?=[\\s/>])`, 'gi');
  let m;
  while ((m = openRe.exec(source)) !== null) {
    const start = m.index;
    const end = findTagEnd(source, start + tagName.length + 1);
    if (end === -1) break;
    const raw = source.slice(start, end);
    tags.push({ raw, attrs: parseAttributes(raw), start, end });
    openRe.lastIndex = end;
  }
  return tags;
}

function extractBalancedElements(html, tagNames, predicate) {
  const source = String(html || '');
  const nameSet = new Set(tagNames.map((t) => t.toLowerCase()));
  const tokenRe = /<(\/?)([a-zA-Z][\w:-]*)(?=[\s/>])/g;
  const stack = [];
  const matched = [];
  let m;
  while ((m = tokenRe.exec(source)) !== null) {
    const isClose = m[1] === '/';
    const name = m[2].toLowerCase();
    const start = m.index;
    const end = findTagEnd(source, start + m[0].length);
    if (end === -1) break;
    tokenRe.lastIndex = end;
    if (!nameSet.has(name)) continue;

    if (!isClose) {
      const rawStart = source.slice(start, end);
      if (/\/\s*>$/.test(rawStart)) continue;
      stack.push({ name, start, rawStart, attrs: parseAttributes(rawStart) });
    } else {
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i].name === name) {
          const open = stack[i];
          stack.length = i;
          if (!predicate || predicate(open)) {
            matched.push({
              name: open.name,
              attrs: open.attrs,
              rawStart: open.rawStart,
              html: source.slice(open.start, end),
              start: open.start,
              end,
            });
          }
          break;
        }
      }
    }
  }
  return matched;
}

function isPriceContainerTag(open) {
  const id = (open.attrs.id || '').trim();
  if (id && PRICE_CONTAINER_TOKEN_RE.test(id)) return true;
  const cls = (open.attrs.class || '').trim();
  if (cls) {
    for (const token of cls.split(/\s+/)) {
      if (PRICE_CONTAINER_TOKEN_RE.test(token)) return true;
    }
  }
  return false;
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

function extractPathname(urlStr) {
  try {
    return new URL(urlStr).pathname || '/';
  } catch {
    return String(urlStr || '/');
  }
}

/**
 * Builds the canonical machine-readable gate output envelope.
 */
export function buildGateReport({
  layer = '2-pages-crawl',
  url = null,
  target = null,
  checks = [],
  version = STANDARDS_VERSION,
  checkedAt = new Date().toISOString(),
} = {}) {
  const unchecked = checks.filter((c) => c.status === 'unchecked').length;
  const failed = checks.filter((c) => c.status !== 'unchecked' && !c.pass).length;
  const passed = checks.length - failed - unchecked;
  return {
    schema: 'iamjasonhill.standards.gate/v1',
    version,
    layer,
    url,
    target,
    checkedAt,
    summary: {
      total: checks.length,
      passed,
      failed,
      unchecked,
    },
    checks,
  };
}

export function extractPageCrawlSignals(html, pageUrl, originHost, { target = 'astro-fleet' } = {}) {
  if (!VALID_TARGETS.has(target)) {
    throw new Error(`Invalid target "${target}". Expected one of: ${[...VALID_TARGETS].join(', ')}`);
  }
  const source = String(html || '');
  const cleanHtml = stripNonMarkupBlocks(source);

  const titleMatch = cleanHtml.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, ' ').trim() : '';

  let description = '';
  for (const tag of extractStartTags(cleanHtml, 'meta')) {
    if ((tag.attrs.name || '').toLowerCase() === 'description') {
      description = decodeHtmlEntities(tag.attrs.content || '').replace(/\s+/g, ' ').trim();
      break;
    }
  }

  const bodyHtml = stripHeadAndCommentsForBody(source);
  const bodyText = stripHtmlToText(bodyHtml);
  const mainMatch = cleanHtml.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
  const hasMainTag = Boolean(mainMatch);
  const mainText = hasMainTag ? stripHtmlToText(mainMatch[1]) : '';
  const mainTextLength = hasMainTag ? mainText.length : null;
  const h1Match = cleanHtml.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i);
  const hasH1 = Boolean(h1Match && stripHtmlToText(h1Match[1]).length > 0);

  const pathname = extractPathname(pageUrl);
  const currencyScopeHtml = hasMainTag ? mainMatch[1] : bodyHtml;
  const currencyScopeText = hasMainTag ? mainText : bodyText;
  const h1Text = h1Match ? decodeHtmlEntities(stripHtmlToText(h1Match[1])) : '';
  const h2Texts = [...currencyScopeHtml.matchAll(/<h2\b[^>]*>([\s\S]*?)<\/h2>/gi)].map((m) =>
    decodeHtmlEntities(stripHtmlToText(m[1])),
  );
  const scopeWithoutAnchors = currencyScopeHtml.replace(/<a\b[^>]*>[\s\S]*?<\/a>/gi, ' ');
  const decodedProseText = decodeHtmlEntities(stripHtmlToText(scopeWithoutAnchors));

  const hasPricingPath =
    target !== 'directories' && PRICING_PATH_RE.test(pathname) && !UTILITY_PATH_RE.test(pathname);
  const isEditorialCostArticle =
    EDITORIAL_COST_PATH_RE.test(pathname) ||
    EDITORIAL_COST_TITLE_RE.test(title) ||
    EDITORIAL_COST_TITLE_RE.test(h1Text);

  let pricingMatchReason = null;
  if (hasPricingPath && !isEditorialCostArticle) {
    if (PRICING_TITLE_OR_H1_RE.test(title)) pricingMatchReason = `title="${truncate(title, 80)}"`;
    else if (PRICING_TITLE_OR_H1_RE.test(h1Text)) pricingMatchReason = `h1="${truncate(h1Text, 80)}"`;
    else {
      const hitH2 = h2Texts.find((h) => PRICING_SECTION_HEADING_RE.test(h));
      if (hitH2) pricingMatchReason = `h2="${truncate(hitH2, 80)}"`;
      else {
        const bodyHit = decodedProseText.match(PRICING_BODY_PRESENTATION_RE);
        if (bodyHit) pricingMatchReason = `body="${truncate(bodyHit[0], 80)}"`;
      }
    }
  }
  const isPricingPage = Boolean(pricingMatchReason);
  const isPricingUrl = isPricingPage;
  const hasCurrencyFigure = /\$\s*\d/.test(currencyScopeText);

  const emptyPriceContainers = [];
  const matchedContainers = extractBalancedElements(
    currencyScopeHtml,
    PRICE_CONTAINER_TAGS,
    isPriceContainerTag,
  );
  for (const container of matchedContainers) {
    const containerText = stripHtmlToText(container.html);
    if (!/\$\s*\d/.test(containerText)) {
      emptyPriceContainers.push(truncate(container.rawStart, 140));
    }
  }
  const loadingMatch = currencyScopeText.match(LOADING_PRICES_RE);
  if (loadingMatch) {
    emptyPriceContainers.push(`loading placeholder: "${truncate(loadingMatch[0], 80)}"`);
  }
  const hasEmptyPriceContainer = emptyPriceContainers.length > 0;

  const hasInteractiveForm =
    /<form\b/i.test(currencyScopeHtml) && /<(?:input|select|textarea)\b/i.test(currencyScopeHtml);
  const isShortPageExempt = SHORT_OK_PATH_RE.test(pathname) || hasInteractiveForm;

  const hostLower = String(originHost || '').toLowerCase();
  const links = new Set();
  for (const tag of extractStartTags(cleanHtml, 'a')) {
    if (!Object.hasOwn(tag.attrs, 'href')) continue;
    const rawHref = decodeHtmlEntities(tag.attrs.href).trim();
    if (!rawHref || /^(?:#|mailto:|tel:|javascript:|data:|blob:|sms:)/i.test(rawHref)) continue;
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
    isPricingPage,
    isPricingUrl,
    pricingMatchReason,
    hasCurrencyFigure,
    hasEmptyPriceContainer,
    emptyPriceContainers,
    hasInteractiveForm,
    isShortPageExempt,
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

  // PAGE-16: no dead internal links or sitemap 4xx URLs (excludes 401/403/405/429)
  const deadLinks = [];
  const seenDead = new Set();
  for (const [targetUrl, srcSet] of [...linkSources.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const rec = statusByUrl.get(targetUrl);
    if (!rec) continue;
    const st = Number(rec.httpStatus) || 0;
    if (st >= 400 && st < 500 && !NON_DEAD_4XX.has(st)) {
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
    if (st >= 400 && st < 500 && !NON_DEAD_4XX.has(st)) {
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

  // PAGE-19: no orphaned sitemap pages (0 inbound internal links; includes non-sitemap HTML hubs in extraLinks)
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
      evidence: [],
    };
  } else if (sitemapTruncated) {
    orphanResult = {
      id: 'PAGE-19',
      pass: true,
      status: 'unchecked',
      detail: `UNCHECKED (capped at --max-pages=${maxPages || pages.length}; crawled ${pages.length}/${selectedUrls.length} non-home sitemap URL(s))`,
      items: [],
      evidence: [],
    };
  } else {
    const redirectTargetByKey = new Map();
    for (const rec of allFetchedRecords) {
      if (rec.url && rec.finalUrl && rec.url !== rec.finalUrl) {
        redirectTargetByKey.set(normalizeLinkGraphKey(rec.url), normalizeLinkGraphKey(rec.finalUrl));
      }
    }
    const inboundKeys = new Set();
    const recordInbound = (rec) => {
      const srcKey = normalizeLinkGraphKey(rec.finalUrl || rec.url);
      for (const rawTarget of rec.outboundInternalLinks || []) {
        const targetKey = normalizeLinkGraphKey(rawTarget);
        const resolvedKey = redirectTargetByKey.get(targetKey) || targetKey;
        if (targetKey !== srcKey) inboundKeys.add(targetKey);
        if (resolvedKey !== srcKey) inboundKeys.add(resolvedKey);
      }
    };
    for (const rec of allPageRecords) {
      if (rec.status !== 'checked') continue;
      recordInbound(rec);
    }
    for (const rec of extraLinks) {
      if (!rec || !Array.isArray(rec.outboundInternalLinks) || rec.outboundInternalLinks.length === 0) continue;
      const st = Number(rec.httpStatus) || 0;
      const reachable = rec.ok !== false && (st === 0 || (st >= 200 && st < 300));
      if (!reachable) continue;
      recordInbound(rec);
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
      evidence: orphans.map((o) => ({ kind: 'url', value: `${o.path} (0 inbound internal links)`, url: o.url })),
    };
  }

  // PAGE-20: unique and non-empty <title> and <meta name="description"> across site
  const titleGroups = new Map();
  const descGroups = new Map();
  const missingTitles = [];
  const missingDescriptions = [];
  const checkedPages = allPageRecords.filter((r) => r.status === 'checked');
  for (const rec of checkedPages) {
    const pLabel = shortPath(rec.url, baseUrl);
    if (rec.titleNormalized) {
      if (!titleGroups.has(rec.titleNormalized)) titleGroups.set(rec.titleNormalized, []);
      titleGroups.get(rec.titleNormalized).push(pLabel);
    } else {
      missingTitles.push(pLabel);
    }
    if (rec.descriptionNormalized) {
      if (!descGroups.has(rec.descriptionNormalized)) descGroups.set(rec.descriptionNormalized, []);
      descGroups.get(rec.descriptionNormalized).push(pLabel);
    } else {
      missingDescriptions.push(pLabel);
    }
  }
  const dupTitles = [...titleGroups.values()].filter((paths) => paths.length >= 2);
  const dupDescs = [...descGroups.values()].filter((paths) => paths.length >= 2);
  const dupMetaPass =
    dupTitles.length === 0 &&
    dupDescs.length === 0 &&
    missingTitles.length === 0 &&
    missingDescriptions.length === 0;
  const dupParts = [];
  const p20Evidence = [];
  if (dupTitles.length > 0) {
    dupParts.push(`${dupTitles.length} dup title group(s)`);
    for (const grp of dupTitles) {
      p20Evidence.push({ kind: 'count', value: `duplicate <title> across ${grp.length} page(s): ${truncate(grp.slice(0, 4).join(', '))}` });
    }
  }
  if (dupDescs.length > 0) {
    dupParts.push(`${dupDescs.length} dup desc group(s)`);
    for (const grp of dupDescs) {
      p20Evidence.push({ kind: 'count', value: `duplicate meta description across ${grp.length} page(s): ${truncate(grp.slice(0, 4).join(', '))}` });
    }
  }
  if (missingTitles.length > 0) {
    dupParts.push(`${missingTitles.length} page(s) missing <title>`);
    p20Evidence.push({ kind: 'count', value: `missing <title> on ${missingTitles.length} page(s): ${truncate(missingTitles.slice(0, 4).join(', '))}` });
  }
  if (missingDescriptions.length > 0) {
    dupParts.push(`${missingDescriptions.length} page(s) missing meta description`);
    p20Evidence.push({ kind: 'count', value: `missing meta description on ${missingDescriptions.length} page(s): ${truncate(missingDescriptions.slice(0, 4).join(', '))}` });
  }

  // PAGE-21: served HTML content-presence (body text, <main>, pricing $N, <h1>)
  const contentIssues = [];
  const p21Evidence = [];
  for (const rec of checkedPages) {
    const pLabel = shortPath(rec.url, baseUrl);
    const reasons = [];
    const exemptShort = Boolean(rec.isShortPageExempt) || SHORT_OK_PATH_RE.test(extractPathname(rec.url));
    const bodyThreshold = exemptShort ? 80 : 500;
    const mainThreshold = exemptShort ? 30 : 100;

    if (
      typeof rec.bodyTextLength === 'number' &&
      (exemptShort ? rec.bodyTextLength < bodyThreshold : rec.bodyTextLength <= bodyThreshold)
    ) {
      reasons.push(`thin body (${rec.bodyTextLength} chars)`);
      p21Evidence.push({ kind: 'count', value: `${pLabel}: body text ${rec.bodyTextLength} chars` });
    }
    if (rec.hasMainTag && typeof rec.mainTextLength === 'number' && rec.mainTextLength < mainThreshold) {
      reasons.push(`empty <main> (${rec.mainTextLength} chars)`);
      p21Evidence.push({ kind: 'count', value: `${pLabel}: <main> text ${rec.mainTextLength} chars` });
    }
    if (target !== 'directories' && (rec.isPricingPage ?? rec.isPricingUrl) && rec.hasCurrencyFigure === false) {
      const matchHint = rec.pricingMatchReason ? ` [${rec.pricingMatchReason}]` : '';
      reasons.push(`pricing page with zero $N figures${matchHint}`);
      p21Evidence.push({ kind: 'pattern', value: `${pLabel}: pricing page${matchHint} with zero $N figures` });
    }
    const emptyContainers = Array.isArray(rec.emptyPriceContainers) ? rec.emptyPriceContainers : [];
    if (rec.hasEmptyPriceContainer || emptyContainers.length > 0) {
      reasons.push('price container with zero $N figures');
      if (emptyContainers.length > 0) {
        for (const snippet of emptyContainers) {
          p21Evidence.push({ kind: 'snippet', value: `${pLabel}: ${truncate(snippet, 120)}` });
        }
      } else {
        p21Evidence.push({ kind: 'snippet', value: `${pLabel}: price container with zero $N figures` });
      }
    }
    if (rec.hasH1 === false) {
      reasons.push('missing <h1>');
      p21Evidence.push({ kind: 'pattern', value: `${pLabel}: missing non-empty <h1>` });
    }
    if (reasons.length > 0) {
      contentIssues.push({ url: rec.url, path: pLabel, reasons });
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
      evidence: deadLinks.map((i) => ({
        kind: 'url',
        value: `${i.path} [${i.status}] from ${i.sourcePages.join(', ')}`,
        url: i.url,
        status: i.status,
      })),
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
      evidence: serverErrors.map((i) => ({
        kind: 'url',
        value: `${i.path} [${i.status || 'NET'}] ${truncate(i.reason, 80)}`,
        url: i.url,
        status: i.status,
      })),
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
      evidence: redirectIssues.map((i) => ({
        kind: 'url',
        value: `${i.path} [${i.kind}, hops=${i.hops}]`,
        url: i.url,
        hops: i.hops,
      })),
    },
    orphanResult,
    {
      id: 'PAGE-20',
      pass: dupMetaPass,
      status: dupMetaPass ? 'pass' : 'fail',
      detail: dupMetaPass
        ? `0 missing or duplicate titles/meta descriptions across ${checkedPages.length} page(s)`
        : dupParts.join('; '),
      duplicateTitles: dupTitles,
      duplicateDescriptions: dupDescs,
      missingTitles,
      missingDescriptions,
      evidence: p20Evidence,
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
      evidence: p21Evidence,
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
        contentType: '',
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
          contentType: '',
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
          contentType: '',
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
          contentType: '',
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
    const contentType = getHeader(res.headers, 'content-type').toLowerCase();
    const shouldRead =
      readBody === true ||
      (readBody === 'html' && (contentType.includes('text/html') || contentType.includes('application/xhtml+xml')));
    const text = shouldRead ? await res.text() : (res.body?.cancel?.().catch?.(() => {}), '');
    return {
      ok: res.ok,
      httpStatus: res.status,
      url,
      finalUrl: res.url || current,
      text,
      contentType,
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

function printHumanChecks(header, results) {
  console.log(header);
  for (const r of results) {
    const tag = r.status === 'unchecked' ? 'UNCHECKED' : r.pass ? 'PASS' : 'FAIL';
    console.log(`  [${tag}] ${r.id}: ${r.detail}`);
    if (r.status !== 'unchecked' && !r.pass && Array.isArray(r.evidence) && r.evidence.length > 0) {
      for (const ev of r.evidence.slice(0, 5)) {
        console.log(`    evidence: [${ev.kind}] ${ev.value}`);
      }
      if (r.evidence.length > 5) {
        console.log(`    evidence: (+${r.evidence.length - 5} more)`);
      }
    }
  }
  const failed = results.filter((r) => r.status !== 'unchecked' && !r.pass).length;
  console.log(`Summary: ${results.length - failed}/${results.length} passed`);
  return failed;
}

async function main() {
  const urlArg = process.argv.find((a) => a.startsWith('--url='));
  const jsonOutput = process.argv.includes('--json');
  if (!urlArg) {
    console.error('Usage: node 2-pages/check-site-crawl.mjs --url=<https://example.com.au> [--target=astro-fleet|directories] [--delay-ms=500] [--max-pages=0] [--timeout-ms=15000] [--json]');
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
    const isAsset = ASSET_EXT_RE.test(extractPathname(linkUrl));
    const raw = await fetchFollowManual(linkUrl, { readBody: isAsset ? false : 'html', timeoutMs });
    const outboundInternalLinks =
      raw.ok && raw.text
        ? extractPageCrawlSignals(raw.text, raw.finalUrl, originHost, { target }).outboundInternalLinks
        : [];
    extraLinks.push({ ...raw, text: '', outboundInternalLinks });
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
  const failed = results.filter((r) => r.status !== 'unchecked' && !r.pass).length;
  if (jsonOutput) {
    console.log(
      JSON.stringify(
        buildGateReport({
          layer: '2-pages-crawl',
          url: `${baseUrl}/`,
          target,
          checks: results,
        }),
        null,
        2,
      ),
    );
  } else {
    printHumanChecks(
      `Layer 2 site-wide crawl for ${baseUrl}/ [target=${target}${maxPages > 0 ? `, max-pages=${maxPages}` : ''}] (${1 + pages.length} page(s), ${extraLinks.length} extra link(s))`,
      results,
    );
  }
  process.exit(failed > 0 ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
