#!/usr/bin/env node
/**
 * Layer 2 (Pages) site-wide crawl checks against a live origin.
 * Promotes the 6 LOCAL-* site-wide checks (PAGE-16..PAGE-21) from N-2026-1220-024 / N-2026-1220-037.
 * Usage: node 2-pages/check-site-crawl.mjs --url=https://example.com.au [--target=astro-fleet|directories] [--delay-ms=500] [--max-pages=0] [--timeout-ms=15000] [--json]
 */

import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

export const STANDARDS_VERSION = '0.7.2';
const VALID_TARGETS = new Set(['astro-fleet', 'directories']);
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_SITEMAP_URLS = 50000;
const MAX_SITEMAP_BYTES = 52428800; // 50 MiB (Sitemaps v0.9 limit)
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NON_DEAD_4XX = new Set([401, 403, 405, 429]);
const EXTERNAL_NON_DEAD_4XX = new Set([401, 403, 405, 406, 429]);
const EXTERNAL_HEAD_RETRY_STATUSES = new Set([400, 403, 404, 405, 501]);
const EXTERNAL_DEFINITIVE_DEAD_CODE_RE =
  /^(?:ENOTFOUND|EAI_NONAME|NXDOMAIN|ECONNREFUSED|CERT_HAS_EXPIRED|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|ERR_TLS_CERT_ALTNAME_INVALID|UNABLE_TO_VERIFY_LEAF_SIGNATURE|ERR_SSL_)/i;
const EXTERNAL_DEFINITIVE_DEAD_MSG_RE =
  /\b(?:ENOTFOUND|EAI_NONAME|NXDOMAIN|ECONNREFUSED|tlsv1 alert|ssl alert|certificate has expired|unable to verify the first certificate|self[- ]signed certificate|hostname\/IP does not match)\b/i;
const EXTERNAL_SKIP_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const ROUTE_CONTAINER_PREFIX_RE = /^\/(?:routes|corridors|locations)\//i;
const ROUTE_NON_CONTENT_PREFIX_RE =
  /^\/(?:blog|news|articles?|faq|faqs|guides?|tips|privacy|privacy-policy|terms|terms-and-conditions|legal|contact|contact-us|about|about-us|404|thank-you|thanks|agents|explore)(?:\/|$)/i;
const ROUTE_SUBINTENT_SUFFIX_RE =
  /-(?:cost|costs|price|prices|pricing|rates|quote|quotes|guide|faq|faqs|tips|time|transit-time|distance|checklist|reviews?)$/i;
const ROUTE_SERVICE_PREFIX_RE =
  /^(removalists|backloading|car-transport|vehicle-transport|interstate-car-transport|interstate-removals|furniture-removals|moving|relocations|boat-transport|caravan-transport|motorcycle-transport)[-_]+(.+)$/i;
const ROUTE_TITLE_CORRIDOR_RE =
  /\b(?:from\s+)?([A-Za-z][A-Za-z\s'-]{1,35}?)\s+to\s+([A-Za-z][A-Za-z\s'-]{1,35}?)(?:\s*(?:\||[-–—:,]|removals?|removalists?|backloading|car\s+transport|moving|transport|freight|relocations?)|$)/i;
const BREADCRUMB_SKIP_KEYS = new Set(['potentialAction']);
const SITEMAP_ENTITY_RE = /&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi;
const DEFAULT_EXTERNAL_USER_AGENT =
  'Mozilla/5.0 (compatible; Bossman-Standards-Check/0.7.2; +https://bossman.again.com.au)';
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

function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year, month) {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  if ([4, 6, 9, 11].includes(month)) return 30;
  return 31;
}

function isValidSitemapLastmod(raw) {
  const val = String(raw || '').trim();
  const m = val.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-](\d{2}):(\d{2}))?)?$/,
  );
  if (!m) return false;
  const year = Number.parseInt(m[1], 10);
  const month = Number.parseInt(m[2], 10);
  const day = Number.parseInt(m[3], 10);
  if (month < 1 || month > 12) return false;
  if (day < 1 || day > daysInMonth(year, month)) return false;
  if (m[4] !== undefined) {
    const hour = Number.parseInt(m[4], 10);
    const minute = Number.parseInt(m[5], 10);
    const second = Number.parseInt(m[6], 10);
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return false;
    if (m[8] !== undefined) {
      const tzHour = Number.parseInt(m[8], 10);
      const tzMin = Number.parseInt(m[9], 10);
      if (tzHour > 23 || tzMin > 59) return false;
    }
    if (Number.isNaN(Date.parse(val))) return false;
  }
  return true;
}

function stripHash(urlStr) {
  try {
    const u = new URL(urlStr);
    u.hash = '';
    return `${u.origin.toLowerCase()}${u.pathname}${u.search}`;
  } catch {
    return String(urlStr || '').trim().replace(/#.*$/, '');
  }
}

function parseXRobotsDirectives(headers) {
  const raw = getHeader(headers, 'x-robots-tag');
  if (!raw) return [];
  const out = [];
  for (const seg of raw.split(',')) {
    const trimmed = seg.trim();
    if (!trimmed) continue;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx !== -1) {
      const bot = trimmed.slice(0, colonIdx).trim().toLowerCase();
      const rest = trimmed.slice(colonIdx + 1).trim().toLowerCase();
      if (/^[a-z0-9_*-]+$/.test(bot) && rest) {
        const directive = rest.split(/\s+/)[0].replace(/:.*/, '');
        out.push({ bot, directive, raw: trimmed });
        continue;
      }
    }
    const directive = trimmed.toLowerCase().split(/\s+/)[0].replace(/:.*/, '');
    out.push({ bot: null, directive, raw: trimmed });
  }
  return out;
}

function hasBlockingRobotsNoindex(cleanHtml, headers = {}) {
  const xDirectives = parseXRobotsDirectives(headers);
  if (
    xDirectives.some(
      (d) =>
        (d.bot === null || d.bot === '*' || d.bot === 'googlebot') &&
        (d.directive === 'noindex' || d.directive === 'none'),
    )
  ) {
    return true;
  }
  const metas = extractStartTags(cleanHtml, 'meta').map((t) => t.attrs);
  for (const m of metas) {
    const name = (m.name || '').toLowerCase();
    if (name !== 'robots' && name !== 'googlebot') continue;
    const tokens = (m.content || '')
      .toLowerCase()
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    if (tokens.includes('noindex') || tokens.includes('none')) return true;
  }
  return false;
}

function extractCanonicalFromCleanHtml(cleanHtml) {
  for (const tag of extractStartTags(cleanHtml, 'link')) {
    const relTokens = (tag.attrs.rel || '').toLowerCase().split(/\s+/).filter(Boolean);
    if (relTokens.includes('canonical')) {
      return decodeHtmlEntities(tag.attrs.href || '').trim();
    }
  }
  return '';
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

function collectBreadcrumbSameOriginUrls(node, hits, inBreadcrumb = false) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectBreadcrumbSameOriginUrls(item, hits, inBreadcrumb);
    return;
  }
  const types = Array.isArray(node['@type'])
    ? node['@type'].map((t) => String(t).toLowerCase())
    : typeof node['@type'] === 'string'
      ? [node['@type'].toLowerCase()]
      : [];
  const isBreadcrumbNode = types.includes('breadcrumblist');
  if (isBreadcrumbNode || inBreadcrumb) {
    for (const key of ['item', 'url', '@id', 'id']) {
      const val = node[key];
      if (typeof val === 'string' && val.trim()) hits.push(val.trim());
      else if (val && typeof val === 'object') {
        if (typeof val['@id'] === 'string' && val['@id'].trim()) hits.push(val['@id'].trim());
        if (typeof val.id === 'string' && val.id.trim()) hits.push(val.id.trim());
        if (typeof val.url === 'string' && val.url.trim()) hits.push(val.url.trim());
      }
    }
    if (Array.isArray(node.itemListElement)) {
      for (const el of node.itemListElement) collectBreadcrumbSameOriginUrls(el, hits, true);
    }
    if (isBreadcrumbNode) return;
  }
  for (const [k, v] of Object.entries(node)) {
    if (BREADCRUMB_SKIP_KEYS.has(k)) continue;
    if (v && typeof v === 'object') collectBreadcrumbSameOriginUrls(v, hits, false);
  }
}

export function normalizeSitemapXml(rawXml) {
  return String(rawXml || '')
    .replace(/^\uFEFF/, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/>\s+</g, '><')
    .replace(/\s+/g, ' ')
    .replace(/>\s+/g, '>')
    .replace(/\s+</g, '<')
    .trim();
}

function validateSitemapXmlWellFormed(rawXml) {
  const xml = String(rawXml || '');
  if (!xml.trim()) return { ok: false, error: 'empty sitemap XML body' };
  const openComments = (xml.match(/<!--/g) || []).length;
  const closeComments = (xml.match(/-->/g) || []).length;
  if (openComments !== closeComments) {
    return { ok: false, error: 'unclosed XML comment (<!-- without -->)' };
  }
  const openCdata = (xml.match(/<!\[CDATA\[/g) || []).length;
  const closeCdata = (xml.match(/\]\]>/g) || []).length;
  if (openCdata !== closeCdata) {
    return { ok: false, error: 'unclosed CDATA section (<![CDATA[ without ]]>)' };
  }
  const stripped = xml
    .replace(/<\?xml\b[\s\S]*?\?>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, ' ');
  const withoutEntities = stripped.replace(SITEMAP_ENTITY_RE, '');
  if (withoutEntities.includes('&')) {
    return { ok: false, error: 'unescaped "&" character in sitemap XML' };
  }
  const stack = [];
  let rootTag = null;
  const tagRe = /<(\/?)([a-zA-Z_][\w:.-]*)(?:\s[^<>]*)?(\/?)>/g;
  let lastIndex = 0;
  let m;
  while ((m = tagRe.exec(stripped)) !== null) {
    const between = stripped.slice(lastIndex, m.index);
    if (between.includes('<') || between.includes('>')) {
      return { ok: false, error: 'malformed angle bracket in sitemap XML' };
    }
    lastIndex = tagRe.lastIndex;
    const isClose = m[1] === '/';
    const name = m[2];
    const isSelfClose = m[3] === '/';
    if (!isClose) {
      if (!rootTag) rootTag = name;
      if (!isSelfClose) stack.push(name);
    } else {
      if (stack.length === 0) {
        return { ok: false, error: `unexpected closing tag </${name}>` };
      }
      const expected = stack.pop();
      if (expected !== name) {
        return { ok: false, error: `mismatched closing tag </${name}> (expected </${expected}>)` };
      }
    }
  }
  const trailing = stripped.slice(lastIndex);
  if (trailing.includes('<') || trailing.includes('>')) {
    return { ok: false, error: 'truncated or unclosed tag in sitemap XML' };
  }
  if (stack.length > 0) {
    return { ok: false, error: `unclosed XML tag(s): ${stack.map((t) => `<${t}>`).join(', ')}` };
  }
  const rootBase = String(rootTag || '').split(':').pop().toLowerCase();
  if (rootBase !== 'urlset' && rootBase !== 'sitemapindex') {
    return { ok: false, error: `invalid root XML element <${rootTag || '(none)'}> (expected <urlset> or <sitemapindex>)` };
  }
  return { ok: true, error: null };
}

function slugifyPlace(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function normalizeCorridorToken(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/_/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function parseRouteIntent(rec) {
  let pathname = '/';
  try {
    pathname = new URL(rec.url).pathname || '/';
  } catch {
    return null;
  }
  pathname = pathname.toLowerCase();
  if (pathname === '/' || pathname === '') return null;
  if (ROUTE_NON_CONTENT_PREFIX_RE.test(pathname)) return null;

  const trimmed = pathname.replace(/\/+$/, '');
  const slugKey = `slug:${trimmed.replace(/_/g, '-')}`;

  let stripped = trimmed;
  if (ROUTE_CONTAINER_PREFIX_RE.test(`${stripped}/`)) {
    stripped = stripped.replace(ROUTE_CONTAINER_PREFIX_RE, '/');
  }
  const segs = stripped.replace(/^\//, '').split('/').filter(Boolean);
  if (segs.length !== 1) return { slugKey, corridor: null, servicePrefix: null };

  let rawSeg = segs[0];
  if (ROUTE_SUBINTENT_SUFFIX_RE.test(rawSeg)) {
    return { slugKey, corridor: null, servicePrefix: null };
  }

  let servicePrefix = null;
  const svcMatch = rawSeg.match(ROUTE_SERVICE_PREFIX_RE);
  if (svcMatch) {
    servicePrefix = normalizeCorridorToken(svcMatch[1]);
    rawSeg = svcMatch[2];
  }

  let from = null;
  let to = null;
  const mFromTo = rawSeg.match(/^from[-_]+(.+?)[-_]+to[-_]+(.+)$/i);
  const mTo = !mFromTo ? rawSeg.match(/^(.+?)[-_]+to[-_]+(.+)$/i) : null;
  const mUnderscore = !mFromTo && !mTo ? rawSeg.match(/^([^_]+)_([^_]+)$/i) : null;

  if (mFromTo) {
    from = normalizeCorridorToken(mFromTo[1]);
    to = normalizeCorridorToken(mFromTo[2]);
  } else if (mTo) {
    from = normalizeCorridorToken(mTo[1]);
    to = normalizeCorridorToken(mTo[2]);
  } else if (mUnderscore) {
    from = normalizeCorridorToken(mUnderscore[1]);
    to = normalizeCorridorToken(mUnderscore[2]);
  } else {
    // Signal B4: Title/H1 corroboration for hyphen-only slugs (e.g. /perth-cairns/, /gold-coast-newcastle/)
    const normBody = normalizeCorridorToken(rawSeg);
    for (const label of [rec.h1Text, rec.title]) {
      if (!label || typeof label !== 'string') continue;
      const tm = label.match(ROUTE_TITLE_CORRIDOR_RE);
      if (!tm) continue;
      const slugA = slugifyPlace(tm[1]);
      const slugB = slugifyPlace(tm[2]);
      if (slugA && slugB && slugA !== slugB && normBody === `${slugA}-${slugB}`) {
        from = slugA;
        to = slugB;
        break;
      }
    }
  }

  if (!from || !to || from === to) {
    return { slugKey, corridor: null, servicePrefix };
  }
  return {
    slugKey,
    corridor: `${from}->${to}`,
    servicePrefix,
  };
}

function lookupTraffic(trafficByUrl, url, pathname) {
  if (!trafficByUrl) return null;
  const get = (k) => {
    if (trafficByUrl instanceof Map) return trafficByUrl.get(k);
    if (typeof trafficByUrl === 'object' && Object.hasOwn(trafficByUrl, k)) return trafficByUrl[k];
    return undefined;
  };
  const noSlash = pathname !== '/' && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  const withSlash = pathname !== '/' && !pathname.endsWith('/') ? `${pathname}/` : pathname;
  const raw =
    get(url) ??
    get(stripHash(url)) ??
    get(pathname) ??
    get(withSlash) ??
    get(noSlash) ??
    null;
  if (!raw || typeof raw !== 'object') return null;
  const toNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    impressions: toNum(raw.impressions),
    clicks: toNum(raw.clicks),
    sessions: toNum(raw.sessions),
  };
}

export function detectDuplicateIntentRoutes(pages = [], { baseUrl = '', trafficByUrl = null } = {}) {
  const deduped = [];
  const seenUrls = new Set();
  for (const rec of Array.isArray(pages) ? pages : []) {
    if (!rec || !rec.url || rec.status !== 'checked') continue;
    const st = Number(rec.httpStatus) || 200;
    const hops = Number(rec.redirectHops ?? (rec.redirectChain?.length || 0)) || 0;
    if (st !== 200 || hops > 0 || rec.noindex === true) continue;
    const normUrl = stripHash(rec.url);
    if (rec.canonical && stripHash(rec.canonical) !== normUrl) continue;
    if (seenUrls.has(normUrl)) continue;
    seenUrls.add(normUrl);
    const intent = parseRouteIntent(rec);
    if (!intent) continue;
    deduped.push({ rec, normUrl, intent });
  }

  const n = deduped.length;
  if (n < 2) return [];
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x) => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  // Signal A: merge pages sharing normalized slug (underscore vs hyphen)
  const bySlug = new Map();
  for (let i = 0; i < n; i += 1) {
    const k = deduped[i].intent.slugKey;
    if (!bySlug.has(k)) bySlug.set(k, []);
    bySlug.get(k).push(i);
  }
  for (const idxs of bySlug.values()) {
    for (let j = 1; j < idxs.length; j += 1) union(idxs[0], idxs[j]);
  }

  // Signal B: merge pages sharing directional corridor (protecting distinct explicit service prefixes)
  const byCorridor = new Map();
  for (let i = 0; i < n; i += 1) {
    const cor = deduped[i].intent.corridor;
    if (!cor) continue;
    if (!byCorridor.has(cor)) byCorridor.set(cor, []);
    byCorridor.get(cor).push(i);
  }
  for (const idxs of byCorridor.values()) {
    const distinctPrefixes = new Set(
      idxs.map((i) => deduped[i].intent.servicePrefix).filter(Boolean),
    );
    if (distinctPrefixes.size <= 1) {
      for (let j = 1; j < idxs.length; j += 1) union(idxs[0], idxs[j]);
    } else {
      const byPrefix = new Map();
      for (const i of idxs) {
        const pk = deduped[i].intent.servicePrefix || '(none)';
        if (!byPrefix.has(pk)) byPrefix.set(pk, []);
        byPrefix.get(pk).push(i);
      }
      for (const group of byPrefix.values()) {
        for (let j = 1; j < group.length; j += 1) union(group[0], group[j]);
      }
    }
  }

  const clusters = new Map();
  for (let i = 0; i < n; i += 1) {
    const r = find(i);
    if (!clusters.has(r)) clusters.set(r, []);
    clusters.get(r).push(deduped[i]);
  }

  const groups = [];
  for (const members of clusters.values()) {
    if (members.length < 2) continue;
    const corridorLabel =
      members.find((m) => m.intent.corridor)?.intent.corridor ||
      members[0].intent.slugKey.replace(/^slug:/, '');
    const variants = members.map((m) => {
      const p = shortPath(m.rec.url, baseUrl);
      const t = lookupTraffic(trafficByUrl, m.rec.url, extractPathname(m.rec.url));
      return {
        url: m.rec.url,
        path: p,
        impressions: t?.impressions ?? null,
        clicks: t?.clicks ?? null,
        sessions: t?.sessions ?? null,
      };
    });
    const hasTrafficData = variants.some(
      (v) => v.impressions !== null || v.clicks !== null || v.sessions !== null,
    );
    variants.sort(
      (a, b) =>
        (b.impressions ?? -1) - (a.impressions ?? -1) ||
        (b.clicks ?? -1) - (a.clicks ?? -1) ||
        (b.sessions ?? -1) - (a.sessions ?? -1) ||
        a.path.localeCompare(b.path),
    );
    const topScore =
      (variants[0].impressions ?? 0) + (variants[0].clicks ?? 0) + (variants[0].sessions ?? 0);
    const recommendedKeeper = hasTrafficData && topScore > 0 ? variants[0].url : null;
    groups.push({
      corridor: corridorLabel,
      variantCount: variants.length,
      hasTrafficData,
      recommendedKeeper,
      variants,
    });
  }

  groups.sort((a, b) => b.variantCount - a.variantCount || a.corridor.localeCompare(b.corridor));
  return groups;
}

function classifyExternalProbe(rec) {
  const st = Number(rec?.httpStatus) || 0;
  if (st === 404 || st === 410) return 'dead';
  if (st >= 200 && st < 400) return 'ok';
  if (EXTERNAL_NON_DEAD_4XX.has(st)) return 'exempt';
  if (st >= 500) return 'inconclusive';
  if (st === 0) {
    const code = String(rec?.errorCode || '');
    const msg = String(rec?.reason || '');
    if (
      EXTERNAL_DEFINITIVE_DEAD_CODE_RE.test(code) ||
      EXTERNAL_DEFINITIVE_DEAD_MSG_RE.test(msg)
    ) {
      return 'dead';
    }
    return 'inconclusive';
  }
  return 'inconclusive';
}

export async function probeExternalLink(
  url,
  { fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {},
) {
  const doReq = async (method) => {
    const signal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
    const init = {
      method,
      redirect: 'follow',
      headers: { 'User-Agent': DEFAULT_EXTERNAL_USER_AGENT },
      ...(signal ? { signal } : {}),
    };
    return fetchImpl(url, init);
  };
  try {
    let res = await doReq('HEAD');
    if (EXTERNAL_HEAD_RETRY_STATUSES.has(res.status)) {
      res.body?.cancel?.().catch?.(() => {});
      res = await doReq('GET');
    }
    res.body?.cancel?.().catch?.(() => {});
    return {
      url,
      finalUrl: res.url || url,
      httpStatus: Number(res.status) || 0,
      ok: Boolean(res.ok),
      errorCode: '',
      reason: res.ok ? null : `HTTP ${res.status}`,
    };
  } catch (err) {
    const errorCode = String(err?.cause?.code || err?.cause?.cause?.code || err?.code || '');
    const msg = err?.cause?.cause?.message || err?.cause?.message || err?.message || String(err);
    return {
      url,
      finalUrl: url,
      httpStatus: 0,
      ok: false,
      errorCode,
      reason: errorCode && !String(msg).includes(errorCode) ? `${errorCode}: ${msg}` : String(msg),
    };
  }
}

export function extractPageCrawlSignals(html, pageUrl, originHost, { target = 'astro-fleet', headers = {} } = {}) {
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
  const internalLinkCounts = new Map();
  const externalLinkCounts = new Map();
  const recordCount = (map, key) => map.set(key, (map.get(key) || 0) + 1);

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
    resolved.hash = '';
    const resolvedStr = resolved.toString();
    const resolvedHost = resolved.hostname.toLowerCase();
    if (!hostLower || resolvedHost === hostLower) {
      recordCount(internalLinkCounts, resolvedStr);
    } else if (!EXTERNAL_SKIP_HOSTS.has(resolvedHost)) {
      recordCount(externalLinkCounts, resolvedStr);
    }
  }

  // Also include same-origin BreadcrumbList JSON-LD URLs not already linked via <a>
  const ldRe = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  const uncommentedRaw = source.replace(/<!--[\s\S]*?-->/g, ' ');
  let lm;
  while ((lm = ldRe.exec(uncommentedRaw)) !== null) {
    const attrs = parseAttributes(`<script ${lm[1]}>`);
    const baseType = String(attrs.type || '').split(';', 1)[0].trim().toLowerCase();
    if (baseType !== 'application/ld+json') continue;
    try {
      const parsed = JSON.parse(lm[2]);
      const bcUrls = [];
      collectBreadcrumbSameOriginUrls(parsed, bcUrls, false);
      for (const bcUrl of bcUrls) {
        let resolved;
        try {
          resolved = new URL(bcUrl, pageUrl);
        } catch {
          continue;
        }
        if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') continue;
        if (hostLower && resolved.hostname.toLowerCase() !== hostLower) continue;
        resolved.hash = '';
        const resolvedStr = resolved.toString();
        if (!internalLinkCounts.has(resolvedStr)) {
          internalLinkCounts.set(resolvedStr, 1);
        }
      }
    } catch {
      // invalid JSON-LD is checked by AGENT-02
    }
  }

  return {
    title,
    titleNormalized: title.toLowerCase(),
    description,
    descriptionNormalized: description.toLowerCase(),
    canonical: extractCanonicalFromCleanHtml(cleanHtml),
    noindex: hasBlockingRobotsNoindex(cleanHtml, headers),
    bodyTextLength: bodyText.length,
    hasMainTag,
    mainTextLength,
    hasH1,
    h1Text,
    isPricingPage,
    isPricingUrl,
    pricingMatchReason,
    hasCurrencyFigure,
    hasEmptyPriceContainer,
    emptyPriceContainers,
    hasInteractiveForm,
    isShortPageExempt,
    outboundInternalLinks: [...internalLinkCounts.keys()],
    outboundInternalLinkCounts: Object.fromEntries(internalLinkCounts),
    outboundExternalLinks: [...externalLinkCounts.keys()],
    outboundExternalLinkCounts: Object.fromEntries(externalLinkCounts),
  };
}

/**
 * Pure evaluator for Layer 2 site-wide crawl checks (PAGE-14, PAGE-16..PAGE-24).
 * Exported for unit testing without network calls.
 */
export function evaluateSiteCrawlChecks({
  baseUrl,
  homepage,
  sitemap,
  pages = [],
  extraLinks = [],
  externalLinks = undefined,
  trafficByUrl = null,
  target = 'astro-fleet',
  maxPages = 0,
} = {}) {
  if (!VALID_TARGETS.has(target)) {
    throw new Error(`Invalid target "${target}". Expected one of: ${[...VALID_TARGETS].join(', ')}`);
  }
  const allPageRecords = [homepage, ...pages].filter(Boolean);
  const allFetchedRecords = [...allPageRecords, ...extraLinks];

  const statusByUrl = new Map();
  const statusByNormalizedUrl = new Map();
  for (const rec of allFetchedRecords) {
    if (rec.url && !statusByUrl.has(rec.url)) statusByUrl.set(rec.url, rec);
    if (rec.url) {
      const normKey = normalizeLinkGraphKey(rec.url);
      if (!statusByNormalizedUrl.has(normKey)) statusByNormalizedUrl.set(normKey, rec);
    }
  }

  const linkSources = new Map();
  const internalInstanceCounts = new Map();
  const externalSources = new Map();
  const externalInstanceCounts = new Map();
  for (const rec of allPageRecords) {
    if (rec.status !== 'checked') continue;
    const srcLabel = shortPath(rec.url, baseUrl);
    const intCounts = rec.outboundInternalLinkCounts && typeof rec.outboundInternalLinkCounts === 'object'
      ? rec.outboundInternalLinkCounts
      : null;
    for (const targetUrl of rec.outboundInternalLinks || []) {
      if (!linkSources.has(targetUrl)) linkSources.set(targetUrl, new Set());
      linkSources.get(targetUrl).add(srcLabel);
      const count = intCounts && Number(intCounts[targetUrl]) > 0 ? Number(intCounts[targetUrl]) : 1;
      internalInstanceCounts.set(targetUrl, (internalInstanceCounts.get(targetUrl) || 0) + count);
    }
    const extCounts = rec.outboundExternalLinkCounts && typeof rec.outboundExternalLinkCounts === 'object'
      ? rec.outboundExternalLinkCounts
      : null;
    for (const extUrl of rec.outboundExternalLinks || []) {
      if (!externalSources.has(extUrl)) externalSources.set(extUrl, new Set());
      externalSources.get(extUrl).add(srcLabel);
      const count = extCounts && Number(extCounts[extUrl]) > 0 ? Number(extCounts[extUrl]) : 1;
      externalInstanceCounts.set(extUrl, (externalInstanceCounts.get(extUrl) || 0) + count);
    }
  }

  // PAGE-14: sitemap XML hygiene (well-formed, <=50k URLs/50MB, dual-sitemap conflict, HTTPS <loc> incl. sitemapindex, valid lastmod, canonical 200 indexable URLs)
  const sitemapUnchecked = sitemap?.status === 'unchecked';
  const page14Issues = [];
  if (!sitemapUnchecked) {
    const topLevelSitemaps = Array.isArray(sitemap?.topLevelSitemaps) ? sitemap.topLevelSitemaps : [];
    if (topLevelSitemaps.length >= 2) {
      const byFinal = new Map();
      for (const sm of topLevelSitemaps) {
        if (!sm) continue;
        const key = sm.finalUrl || sm.requestedUrl || '';
        if (!key || byFinal.has(key)) continue;
        byFinal.set(key, sm);
      }
      const distinct = [...byFinal.values()];
      if (distinct.length >= 2) {
        const baseline = distinct[0];
        const baseSig = `${baseline.isIndex ? 'idx' : 'set'}|${normalizeSitemapXml(baseline.normalizedXml || baseline.xml || '')}`;
        const conflicting = distinct.slice(1).filter((other) => {
          const otherSig = `${other.isIndex ? 'idx' : 'set'}|${normalizeSitemapXml(other.normalizedXml || other.xml || '')}`;
          return otherSig !== baseSig;
        });
        if (conflicting.length > 0) {
          const names = distinct.map((d) => `${shortPath(d.finalUrl || d.requestedUrl, baseUrl)} (${d.isIndex ? 'sitemapindex' : 'urlset'})`).join(' vs ');
          page14Issues.push({
            kind: 'pattern',
            value: `Dual conflicting sitemaps declared: ${names}`,
          });
        }
      }
    }

    const sitemapXmls = Array.isArray(sitemap?.xmls) ? sitemap.xmls : [];
    const urlsetLastmods = [];
    for (const xmlEntry of sitemapXmls) {
      const rawXml = typeof xmlEntry === 'string' ? xmlEntry : xmlEntry?.xml || '';
      const xmlLabel = typeof xmlEntry === 'object' && xmlEntry?.url ? shortPath(xmlEntry.url, baseUrl) : 'sitemap XML';
      const wellFormed = validateSitemapXmlWellFormed(rawXml);
      if (!wellFormed.ok) {
        page14Issues.push({ kind: 'snippet', value: `${xmlLabel}: malformed XML (${wellFormed.error})` });
      }
      const byteLength =
        typeof xmlEntry === 'object' && typeof xmlEntry?.byteLength === 'number'
          ? xmlEntry.byteLength
          : Buffer.byteLength(rawXml, 'utf8');
      if (byteLength > MAX_SITEMAP_BYTES) {
        page14Issues.push({
          kind: 'count',
          value: `${xmlLabel}: size ${byteLength} bytes exceeds Sitemaps v0.9 50 MB (${MAX_SITEMAP_BYTES} byte) limit`,
        });
      }
      const xmlNoComments = rawXml.replace(/<!--[\s\S]*?-->/g, ' ');
      const isIndexDoc =
        typeof xmlEntry === 'object' && typeof xmlEntry?.isIndex === 'boolean'
          ? xmlEntry.isIndex
          : /<sitemapindex\b/i.test(xmlNoComments);
      const entryCount =
        typeof xmlEntry === 'object' && typeof xmlEntry?.entryCount === 'number'
          ? xmlEntry.entryCount
          : ((xmlNoComments.match(isIndexDoc ? /<sitemap\b/gi : /<url\b/gi) || []).length);
      if (entryCount > MAX_SITEMAP_URLS) {
        page14Issues.push({
          kind: 'count',
          value: `${xmlLabel}: ${entryCount} entries exceeds Sitemaps v0.9 ${MAX_SITEMAP_URLS} URL limit`,
        });
      }
      if (/<priority\b/i.test(xmlNoComments)) {
        page14Issues.push({ kind: 'pattern', value: `${xmlLabel}: <priority> element present in sitemap XML` });
      }
      if (/<changefreq\b/i.test(xmlNoComments)) {
        page14Issues.push({ kind: 'pattern', value: `${xmlLabel}: <changefreq> element present in sitemap XML` });
      }
      // Validate <loc> URLs for BOTH <urlset> AND <sitemapindex>
      const locRe = /<loc\b[^>]*>([\s\S]*?)<\/loc>/gi;
      let locMatch;
      while ((locMatch = locRe.exec(xmlNoComments)) !== null) {
        const locVal = decodeHtmlEntities(locMatch[1].trim());
        if (!locVal) continue;
        let parsedLoc;
        try {
          parsedLoc = new URL(locVal);
        } catch {
          page14Issues.push({ kind: 'url', value: `${xmlLabel}: invalid <loc> URL "${truncate(locVal, 100)}"` });
          continue;
        }
        if (parsedLoc.protocol !== 'https:') {
          page14Issues.push({ kind: 'url', value: `${xmlLabel}: non-HTTPS <loc> "${truncate(locVal, 100)}"` });
        }
      }
      const lastmodRe = /<lastmod\b[^>]*>([\s\S]*?)<\/lastmod>/gi;
      let lm;
      while ((lm = lastmodRe.exec(xmlNoComments)) !== null) {
        const val = decodeHtmlEntities(lm[1].trim());
        if (!isIndexDoc) urlsetLastmods.push(val);
        if (!isValidSitemapLastmod(val)) {
          page14Issues.push({ kind: 'snippet', value: `${xmlLabel}: invalid <lastmod> date "${truncate(val, 60)}"` });
        }
      }
    }
    if (urlsetLastmods.length >= 3) {
      const counts = new Map();
      for (const val of urlsetLastmods) {
        counts.set(val, (counts.get(val) || 0) + 1);
      }
      const [topVal, topCount] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
      const isFullTs = /T\d{2}:\d{2}:\d{2}/.test(topVal);
      if (topCount === urlsetLastmods.length) {
        page14Issues.push({
          kind: 'pattern',
          value: `All ${topCount}/${urlsetLastmods.length} <lastmod> entries share identical value: ${topVal} (zero per-page modification signal)`,
        });
      } else if (isFullTs && topCount / urlsetLastmods.length >= 0.9) {
        page14Issues.push({
          kind: 'pattern',
          value: `${topCount}/${urlsetLastmods.length} <lastmod> entries share identical deploy timestamp: ${topVal}`,
        });
      }
    }

    const smUrlSet = new Set();
    for (const u of sitemap?.urls || []) if (u) smUrlSet.add(u);
    for (const u of sitemap?.selectedUrls || []) if (u) smUrlSet.add(u);
    if (sitemap?.homepageInSitemap && homepage?.url) smUrlSet.add(homepage.url);

    for (const smUrl of smUrlSet) {
      const rec = statusByUrl.get(smUrl) || statusByNormalizedUrl.get(normalizeLinkGraphKey(smUrl));
      if (!rec) continue;
      const st = Number(rec.httpStatus) || 0;
      const hops = Number(rec.redirectHops ?? (rec.redirectChain?.length || 0)) || 0;
      if (st !== 200) {
        page14Issues.push({ kind: 'url', value: `${shortPath(smUrl, baseUrl)} returned HTTP ${st || 'err'} (expected 200)` });
      } else if (hops > 0) {
        page14Issues.push({
          kind: 'url',
          value: `${shortPath(smUrl, baseUrl)} redirected (${hops} hop(s) -> ${shortPath(rec.finalUrl || smUrl, baseUrl)})`,
        });
      }
      const hasPage15Fail = Array.isArray(rec.checks) && rec.checks.some((c) => c.id === 'PAGE-15' && !c.pass);
      if (rec.noindex === true || hasPage15Fail) {
        page14Issues.push({ kind: 'url', value: `${shortPath(smUrl, baseUrl)} is noindex` });
      }
      if (rec.canonical && stripHash(rec.canonical) !== stripHash(smUrl)) {
        page14Issues.push({
          kind: 'url',
          value: `${shortPath(smUrl, baseUrl)} canonicalises to ${shortPath(rec.canonical, baseUrl)}`,
        });
      }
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

  // PAGE-22: internal links pointing to redirecting same-origin target URLs
  // Counting unit: UNIQUE redirecting target URLs (instance count reported separately).
  let baseOriginLower = '';
  try {
    baseOriginLower = new URL(baseUrl).origin.toLowerCase();
  } catch {
    baseOriginLower = '';
  }
  const redirectingTargets = [];
  let totalRedirectInstances = 0;
  for (const [targetUrl, srcSet] of [...linkSources.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const rec = statusByUrl.get(targetUrl);
    if (!rec) continue;
    const hops = Number(rec.redirectHops ?? (rec.redirectChain?.length || 0)) || 0;
    if (hops === 0 || rec.loopDetected || rec.missingLocation) continue;
    const destUrl = rec.finalUrl || targetUrl;
    if (baseOriginLower) {
      try {
        if (new URL(destUrl).origin.toLowerCase() !== baseOriginLower) continue;
      } catch {
        continue;
      }
    }
    const instanceCount = internalInstanceCounts.get(targetUrl) || srcSet.size;
    const firstStatus = Number(rec.redirectChain?.[0]?.status || rec.httpStatus || 301);
    totalRedirectInstances += instanceCount;
    redirectingTargets.push({
      url: targetUrl,
      path: shortPath(targetUrl, baseUrl),
      finalUrl: destUrl,
      finalPath: shortPath(destUrl, baseUrl),
      status: firstStatus,
      hops,
      instanceCount,
      sourcePageCount: srcSet.size,
      sourcePages: [...srcSet].sort().slice(0, 3),
    });
  }

  // PAGE-23: duplicate intent routes (N-way clusters with per-variant traffic)
  // Counting unit: duplicate route groups (N-way clusters); live variant URLs reported separately.
  const duplicateRouteGroups = detectDuplicateIntentRoutes(checkedPages, { baseUrl, trafficByUrl });
  const duplicateVariantCount = duplicateRouteGroups.reduce((acc, g) => acc + g.variantCount, 0);

  // PAGE-24: dead external links (404/410, DNS NXDOMAIN, TLS failure; 401/403/405/406/429 & transient 5xx/timeouts excluded)
  // Counting unit: UNIQUE dead external target URLs (instance count and affected source pages reported separately).
  let page24Result;
  if (!Array.isArray(externalLinks)) {
    page24Result = {
      id: 'PAGE-24',
      pass: true,
      status: 'unchecked',
      uniqueTargetCount: 0,
      instanceCount: 0,
      affectedSourcePages: 0,
      detail: 'UNCHECKED (external links were not probed)',
      items: [],
      inconclusive: [],
      evidence: [],
    };
  } else {
    const deadExternal = [];
    const inconclusiveExternal = [];
    const seenDeadExt = new Set();
    const affectedExtPages = new Set();
    let totalDeadExtInstances = 0;

    for (const extRec of externalLinks) {
      if (!extRec || !extRec.url) continue;
      const cls = classifyExternalProbe(extRec);
      if (cls === 'inconclusive') {
        inconclusiveExternal.push({
          url: extRec.url,
          status: Number(extRec.httpStatus) || 0,
          reason: extRec.reason || extRec.errorCode || 'inconclusive',
        });
        continue;
      }
      if (cls !== 'dead' || seenDeadExt.has(extRec.url)) continue;
      seenDeadExt.add(extRec.url);
      const srcSet = externalSources.get(extRec.url);
      const fallbackSources = Array.isArray(extRec.sources) ? extRec.sources : [];
      const allSources = srcSet ? [...srcSet].sort() : fallbackSources;
      for (const sp of allSources) affectedExtPages.add(sp);
      const instanceCount = externalInstanceCounts.get(extRec.url) || allSources.length || 1;
      totalDeadExtInstances += instanceCount;
      deadExternal.push({
        url: extRec.url,
        status: Number(extRec.httpStatus) || 0,
        errorCode: extRec.errorCode || '',
        reason: extRec.reason || `HTTP ${extRec.httpStatus || 0}`,
        instanceCount,
        sourcePageCount: allSources.length,
        sourcePages: allSources.slice(0, 3),
      });
    }

    page24Result = {
      id: 'PAGE-24',
      pass: deadExternal.length === 0,
      status: deadExternal.length === 0 ? 'pass' : 'fail',
      uniqueTargetCount: deadExternal.length,
      instanceCount: totalDeadExtInstances,
      affectedSourcePages: affectedExtPages.size,
      items: deadExternal,
      inconclusive: inconclusiveExternal,
      detail:
        deadExternal.length === 0
          ? `0 unique dead external target URL(s) (probed ${externalLinks.length} unique URL(s)${inconclusiveExternal.length > 0 ? `, ${inconclusiveExternal.length} inconclusive` : ''})`
          : `${deadExternal.length} unique dead external target URL(s) (${totalDeadExtInstances} link instance(s) across ${affectedExtPages.size} page(s); e.g. ${deadExternal.slice(0, 3).map((d) => `${d.url} [${d.status || d.errorCode || 'ERR'}]`).join(', ')})`,
      evidence:
        deadExternal.length === 0
          ? []
          : [
              {
                kind: 'count',
                value: `${deadExternal.length} unique dead external target URL(s) (${totalDeadExtInstances} link instance(s) across ${affectedExtPages.size} page(s))`,
              },
              ...deadExternal.map((d) => ({
                kind: 'url',
                value: `${d.url} [${d.status || d.errorCode || 'ERR'}: ${truncate(d.reason, 60)}] (${d.instanceCount} instance(s) on ${d.sourcePageCount} page(s))`,
                url: d.url,
                status: d.status,
                instanceCount: d.instanceCount,
              })),
            ],
    };
  }

  return [
    sitemapUnchecked
      ? {
          id: 'PAGE-14',
          pass: true,
          status: 'unchecked',
          detail: 'Sitemap XML hygiene unchecked (no reachable XML sitemap discovered)',
          items: [],
          evidence: [],
        }
      : {
          id: 'PAGE-14',
          pass: page14Issues.length === 0,
          status: page14Issues.length === 0 ? 'pass' : 'fail',
          detail:
            page14Issues.length === 0
              ? 'Sitemap XML hygiene passed (no priority/changefreq, well-formed, <=50k URLs/50MB, valid lastmod, canonical 200 indexable URLs)'
              : `${page14Issues.length} sitemap hygiene issue(s): ${page14Issues.slice(0, 2).map((i) => i.value).join('; ')}`,
          items: page14Issues,
          evidence:
            page14Issues.length === 0
              ? []
              : [
                  { kind: 'count', value: `${page14Issues.length} sitemap hygiene issue(s)` },
                  ...page14Issues.map((i) => ({ kind: i.kind, value: i.value })),
                ],
        },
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
    {
      id: 'PAGE-22',
      pass: redirectingTargets.length === 0,
      status: redirectingTargets.length === 0 ? 'pass' : 'fail',
      uniqueTargetCount: redirectingTargets.length,
      instanceCount: totalRedirectInstances,
      items: redirectingTargets,
      detail:
        redirectingTargets.length === 0
          ? `0 unique redirecting internal target URLs (checked ${linkSources.size} internal target(s))`
          : `${redirectingTargets.length} unique redirecting internal target URL(s) (${totalRedirectInstances} link instance(s); e.g. ${redirectingTargets.slice(0, 3).map((t) => `${t.path} [${t.status}] -> ${t.finalPath} (${t.instanceCount} inst)`).join(', ')})`,
      evidence:
        redirectingTargets.length === 0
          ? []
          : [
              {
                kind: 'count',
                value: `${redirectingTargets.length} unique redirecting internal target URL(s) (${totalRedirectInstances} link instance(s))`,
              },
              ...redirectingTargets.map((t) => ({
                kind: 'url',
                value: `${t.path} [${t.status}] -> ${t.finalPath} (${t.instanceCount} instance(s) on ${t.sourcePageCount} page(s))`,
                url: t.url,
                finalUrl: t.finalUrl,
                instanceCount: t.instanceCount,
              })),
            ],
    },
    {
      id: 'PAGE-23',
      pass: duplicateRouteGroups.length === 0,
      status: duplicateRouteGroups.length === 0 ? 'pass' : 'fail',
      groupCount: duplicateRouteGroups.length,
      variantUrlCount: duplicateVariantCount,
      items: duplicateRouteGroups,
      detail:
        duplicateRouteGroups.length === 0
          ? `0 duplicate route groups across ${checkedPages.length} page(s)`
          : `${duplicateRouteGroups.length} duplicate route group(s) (${duplicateVariantCount} live variant URL(s); e.g. ${duplicateRouteGroups.slice(0, 2).map((g) => `${g.corridor} (${g.variantCount})`).join(', ')})`,
      evidence:
        duplicateRouteGroups.length === 0
          ? []
          : [
              {
                kind: 'count',
                value: `${duplicateRouteGroups.length} duplicate route group(s) (${duplicateVariantCount} live variant URL(s))`,
              },
              ...duplicateRouteGroups.map((g) => {
                const vars = g.variants
                  .map((v) => `${v.path} [${v.impressions !== null ? `${v.impressions} impr` : 'impressions: n/a'}]`)
                  .join(', ');
                const keeperNote = g.recommendedKeeper
                  ? ` -> keeper: ${shortPath(g.recommendedKeeper, baseUrl)}`
                  : '';
                return {
                  kind: 'pattern',
                  value: `${g.corridor} (${g.variantCount} variants): ${vars}${keeperNote}`,
                  corridor: g.corridor,
                  variants: g.variants,
                  recommendedKeeper: g.recommendedKeeper,
                };
              }),
            ],
    },
    page24Result,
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
        headers: {},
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
      headers: {
        'x-robots-tag': getHeader(res.headers, 'x-robots-tag'),
      },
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
  const allLocsSet = new Set();
  const xmls = [];
  const declaredSitemaps = [];
  const topLevelSitemaps = [];
  let homepageInSitemap = false;
  let foundSitemap = false;

  async function walk(smUrl, depth, isTopLevel = false) {
    if (depth > 3 || visited.has(smUrl)) return false;
    visited.add(smUrl);
    await sleep();
    const res = await fetchFollowManual(smUrl, { timeoutMs, fetchImpl });
    if (!res.ok) return false;
    const isIndex = /<sitemapindex\b/i.test(res.text);
    const isSet = /<urlset\b/i.test(res.text);
    if (!isIndex && !isSet) return false;
    foundSitemap = true;
    const finalUrl = res.finalUrl || smUrl;
    xmls.push({ url: finalUrl, requestedUrl: smUrl, xml: res.text, isIndex });
    const locs = (res.text.match(/<loc\b[^>]*>([\s\S]*?)<\/loc>/gi) || [])
      .map((m) => decodeHtmlEntities(m.replace(/<\/?loc\b[^>]*>/gi, '').trim()))
      .filter(Boolean);
    if (isTopLevel) {
      topLevelSitemaps.push({
        requestedUrl: smUrl,
        finalUrl,
        isIndex,
        childLocs: isIndex ? [...locs].sort() : [],
        urlCount: locs.length,
        normalizedXml: normalizeSitemapXml(res.text),
      });
    }
    if (isIndex) {
      for (const child of locs.slice(0, 50)) await walk(child, depth + 1, false);
      return true;
    }
    for (const loc of locs) {
      allLocsSet.add(loc);
      try {
        const u = new URL(loc);
        if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== originHost) continue;
        if (u.pathname === '/' || u.pathname === '') {
          homepageInSitemap = true;
          continue;
        }
        if (ASSET_EXT_RE.test(u.pathname)) continue;
        urls.add(u.toString());
      } catch {
        // ignore invalid loc
      }
    }
    return true;
  }

  // Aligned with bossman-v3 standards-sweep.mjs: robots.txt FIRST (walk ALL declared sitemaps)
  await sleep();
  const robotsRes = await fetchFollowManual(`${baseUrl}/robots.txt`, { timeoutMs, fetchImpl });
  if (robotsRes.ok && robotsRes.text) {
    const declaredSet = new Set();
    for (const rawLine of robotsRes.text.split(/\r?\n/)) {
      const line = rawLine.replace(/#.*$/, '').trim();
      const match = line.match(/^sitemap\s*:\s*(\S+)/i);
      if (!match) continue;
      try {
        const u = new URL(match[1]);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
        if (u.hostname.toLowerCase() !== originHost) continue;
        declaredSet.add(u.toString());
      } catch {
        // ignore invalid Sitemap URL
      }
    }
    declaredSitemaps.push(...declaredSet);
    for (const smUrl of declaredSitemaps) {
      await walk(smUrl, 0, true);
    }
  }

  // Fallback to standard paths only when robots.txt declared no reachable valid sitemaps
  if (!foundSitemap) {
    await walk(`${baseUrl}/sitemap-index.xml`, 0, true);
    if (urls.size === 0) await walk(`${baseUrl}/sitemap.xml`, 0, true);
  }

  return {
    status: foundSitemap ? 'ok' : 'unchecked',
    selectedUrls: [...urls].sort(),
    allLocs: [...allLocsSet],
    homepageInSitemap,
    xmls,
    declaredSitemaps,
    topLevelSitemaps,
  };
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
  const skipExternalLinks = process.argv.includes('--skip-external-links');
  const trafficArg = process.argv.find((a) => a.startsWith('--traffic-json='));
  if (!urlArg) {
    console.error('Usage: node 2-pages/check-site-crawl.mjs --url=<https://example.com.au> [--target=astro-fleet|directories] [--delay-ms=500] [--max-pages=0] [--timeout-ms=15000] [--traffic-json=<path>] [--skip-external-links] [--json]');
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
  let trafficByUrl = null;
  if (trafficArg) {
    const trafficPath = trafficArg.slice('--traffic-json='.length);
    trafficByUrl = JSON.parse(fs.readFileSync(trafficPath, 'utf8'));
  }
  const baseUrl = new URL(urlArg.slice('--url='.length)).origin;
  const originHost = new URL(baseUrl).hostname.toLowerCase();
  const sleep = () => (delayMs > 0 ? new Promise((r) => setTimeout(r, delayMs)) : Promise.resolve());

  const homeRaw = await fetchFollowManual(`${baseUrl}/`, { timeoutMs });
  const homepage = homeRaw.ok
    ? { ...homeRaw, status: 'checked', ...extractPageCrawlSignals(homeRaw.text, homeRaw.finalUrl, originHost, { target, headers: homeRaw.headers }) }
    : { ...homeRaw, status: 'unchecked', outboundInternalLinks: [], outboundExternalLinks: [] };

  const sitemap = homeRaw.ok
    ? await discoverSitemapUrls(baseUrl, originHost, sleep, { timeoutMs })
    : { status: 'unchecked', selectedUrls: [], allLocs: [], homepageInSitemap: false, xmls: [], declaredSitemaps: [], topLevelSitemaps: [] };
  const targetUrls = maxPages > 0 ? sitemap.selectedUrls.slice(0, maxPages) : sitemap.selectedUrls;
  const truncated = maxPages > 0 && sitemap.selectedUrls.length > maxPages;
  const pages = [];
  for (const pageUrl of targetUrls) {
    await sleep();
    const raw = await fetchFollowManual(pageUrl, { timeoutMs });
    pages.push(
      raw.ok
        ? { ...raw, status: 'checked', ...extractPageCrawlSignals(raw.text, raw.finalUrl, originHost, { target, headers: raw.headers }) }
        : { ...raw, status: 'unchecked', outboundInternalLinks: [], outboundExternalLinks: [] },
    );
  }

  const fetched = new Set([homepage.url, homepage.finalUrl, ...pages.flatMap((p) => [p.url, p.finalUrl])]);
  const extraTargets = new Set();
  const externalTargets = new Set();
  for (const p of [homepage, ...pages]) {
    for (const link of p.outboundInternalLinks || []) {
      if (!fetched.has(link)) extraTargets.add(link);
    }
    for (const ext of p.outboundExternalLinks || []) {
      externalTargets.add(ext);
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

  let externalLinks = undefined;
  if (!skipExternalLinks) {
    externalLinks = [];
    for (const extUrl of [...externalTargets].sort()) {
      await sleep();
      externalLinks.push(await probeExternalLink(extUrl, { timeoutMs }));
    }
  }

  const results = evaluateSiteCrawlChecks({
    baseUrl,
    homepage,
    sitemap: { ...sitemap, truncated },
    pages,
    extraLinks,
    externalLinks,
    trafficByUrl,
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
