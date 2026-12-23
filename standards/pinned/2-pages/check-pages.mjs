#!/usr/bin/env node
/**
 * Layer 2 (Pages) runnable check against a live URL.
 * Usage: node 2-pages/check-pages.mjs --url=https://beauy.com.au [--target=astro-fleet|directories|laravel-api] [--expect-noindex] [--json]
 */

import { pathToFileURL } from 'node:url';

export const STANDARDS_VERSION = '0.7.2';
const VALID_TARGETS = new Set(['astro-fleet', 'directories', 'laravel-api']);
const NON_CAR_VERTICALS = new Set([
  'household',
  'removals',
  'removals-backloading',
  'insurance',
  'none',
  'non-car',
]);
const PAGE07_CARRIER_PATTERNS = [
  { label: 'Prixcar', regex: /\bprixcar\b/gi },
  { label: 'CEVA', regex: /\bceva(?:\s+logistics)?\b/gi },
  { label: 'Autocare', regex: /\bautocare\b/gi },
  { label: 'La Car Carriers', regex: /\bla\s+car\s+carriers\b/gi },
  { label: 'Patrick Auto', regex: /\bpatrick\s+auto(?:care|motive)?\b/gi },
  { label: 'Carways', regex: /\bcarways\b/gi },
  { label: 'Finemores', regex: /\bfinemores?\b/gi },
  {
    label: 'Toll',
    regex:
      /\btoll\s+(?:car\s+carrying|group|logistics|transport|freight|automotive|priority|ipec|global|holdings|carriers?)\b/gi,
  },
  {
    label: 'Toll',
    regex:
      /(?:via|with|by|from|through|using|carrier|partner(?:ed)?\s+with|booked\s+with|shipped\s+(?:with|by|via))\s+(Toll)\b/g,
    captureGroup: 1,
  },
  { label: 'TNT', regex: /\btnt\b/gi, isTntGuarded: true },
  { label: 'Car Carrying Corp', regex: /\bcar\s+carrying\s+corp\b/gi },
  { label: 'Seaway Auto', regex: /\bseaway\s+auto(?:motive)?\b/gi },
];
const PAGE07_TNT_NON_CARRIER_RE =
  /\b(?:explosives?|dynamite|blast(?:ing)?|bomb|fireworks?|minecraft|trinitrotoluene|tv|television|channel|network|drama|series)\b/i;
const PAGE07_TNT_CARRIER_CONTEXT_RE =
  /\b(?:express|freight|logistics|transport|carrier|depot|dispatch(?:ed)?|deliver(?:y|ed)?|ship(?:ped|ping)?|fedex|book(?:ed)?|auto|vehicle|car|haul)\b/i;
const PAGE07_TECHNICAL_MARKUP_PREFIX_RE =
  /(?:html|xml|svg|json-?ld|schema(?:\.org)?|semantic|page|microdata|rdfa|markdown|structured|valid|clean|wordpress|template|rich|heading)\s+$/i;
const PAGE07_MARGIN_PATTERNS = [
  { label: 'mark-up', regex: /\bmark[\s-]+up\b/gi },
  { label: 'markup', regex: /\bmarkup\b/gi, skipIfPrecededByTechnical: true },
  { label: 'wholesale pricing', regex: /\bwholesale\s+(?:rate|rates|price|prices|pricing|cost|costs)\b/gi },
];
const PAGE07_MARGIN_SAFE_AFTER_RE =
  /^\s+of\s+(?:error|safety|time|tolerance|comfort|flexibility)\b/i;
const PAGE07_MARGIN_SAFE_BEFORE_RE =
  /\b(?:safety|buffer|time|schedule|css|page|print|top|bottom|left|right|outer|inner|vertical|horizontal|clearance|passing|road|lane|kerb|curb|winning|victory)\s+$/i;
const PAGE07_MARGIN_SAFE_SCHEDULE_AFTER_RE =
  /^\s+on\s+(?:booking\s+dates?|dates?|schedule|lead\s+times?|transit|delivery|pick-?up|drop-?off|timings?)\b/i;
const PAGE07_MARGIN_COMMERCIAL_BEFORE_RE =
  /\b(?:profit|our|my|company'?s|carrier|dealer|broker|trade|agency|commission|pricing|price|quote|wholesale|retail|added|extra|hidden|small|modest|built-?in|booking|service|admin(?:istration)?|handling|management|operator|platform|moving\s+cars|car\s+transport|company|business|gross|net|operating|sales|mark-?up|fee)\s+$/i;
const PAGE07_MARGIN_VERB_BEFORE_RE =
  /\b(?:include(?:s|d|ing)?|add(?:s|ed|ing)?|charge(?:s|d|ing)?|apply(?:ing)?|with|plus|covers?|contains?)\s+(?:a\s+|an\s+|our\s+|the\s+)?(?:[a-z0-9'&-]+\s+){0,3}$/i;
const PAGE07_MARGIN_COMMERCIAL_AFTER_RE =
  /^\s+(?:(?:and|&|\+)\s+(?:gst|tax|fees?|charges?|commission|mark-?up)\b|(?:(?:is|are|was|were)\s+)?(?:built[\s-]?in|included|added|applied|charged|baked[\s-]?in)\b|on\s+(?!error\b|booking\s+dates?\b|dates?\b|schedule\b|lead\s+times?\b|transit\b|delivery\b|pick-?up\b|drop-?off\b|timings?\b)|above\b|over\b|of\s+(?:\$\s*\d|\d+\s*%))/i;
const PAGE07_JSONLD_SKIP_KEYS = new Set(['@context', '@type', '@id', 'url', 'sameAs', 'image', 'logo']);

function findCommercialMarginMatches(text) {
  const hits = [];
  const re = /\bmargins?\b/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const idx = m.index;
    const before = text.slice(Math.max(0, idx - 60), idx);
    const after = text.slice(idx + m[0].length, Math.min(text.length, idx + m[0].length + 60));

    if (PAGE07_MARGIN_SAFE_AFTER_RE.test(after)) continue;
    if (PAGE07_MARGIN_SAFE_BEFORE_RE.test(before)) continue;
    if (
      PAGE07_MARGIN_SAFE_SCHEDULE_AFTER_RE.test(after) &&
      !PAGE07_MARGIN_COMMERCIAL_BEFORE_RE.test(before)
    ) {
      continue;
    }

    const isCommercial =
      PAGE07_MARGIN_COMMERCIAL_BEFORE_RE.test(before) ||
      PAGE07_MARGIN_VERB_BEFORE_RE.test(before) ||
      PAGE07_MARGIN_COMMERCIAL_AFTER_RE.test(after);
    if (!isCommercial) continue;

    hits.push({ index: idx, term: m[0] });
  }
  return hits;
}

function collectJsonLdStrings(node, out) {
  if (node === null || node === undefined) return;
  if (typeof node === 'string') {
    const trimmed = node.trim();
    if (trimmed && !/^https?:\/\/\S+$/i.test(trimmed)) out.push(trimmed);
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectJsonLdStrings(item, out);
    return;
  }
  if (typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (PAGE07_JSONLD_SKIP_KEYS.has(k)) continue;
      collectJsonLdStrings(v, out);
    }
  }
}

function isCarVertical(vertical) {
  const norm = String(vertical || 'car').trim().toLowerCase();
  return !NON_CAR_VERTICALS.has(norm);
}
const SINGLE_VALUED_OG_KEYS = ['og:title', 'og:type', 'og:url', 'og:locale', 'og:description'];
const REDUNDANT_TWITTER_KEYS = new Set([
  'twitter:title',
  'twitter:description',
  'twitter:image',
  'twitter:image:alt',
]);
const PARAM_ROBOTS_DIRECTIVES = new Set([
  'max-snippet',
  'max-image-preview',
  'max-video-preview',
  'unavailable_after',
]);
const TRACKING_QUERY_PARAMS = new Set(['gclid', 'fbclid', 'msclkid']);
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

function getHeaderValues(headers, name) {
  if (!headers) return [];
  if (typeof headers.get === 'function') {
    const val = headers.get(name);
    return val ? [val] : [];
  }
  const lower = name.toLowerCase();
  const out = [];
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== lower) continue;
    if (Array.isArray(v)) {
      for (const item of v) {
        if (item !== null && item !== undefined && String(item).trim()) out.push(String(item));
      }
    } else if (v !== null && v !== undefined && String(v).trim()) {
      out.push(String(v));
    }
  }
  return out;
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

function stripHtmlComments(html) {
  return String(html || '').replace(
    /<!--[\s\S]*?-->|(<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>)/gi,
    (_m, keep) => (keep ? keep : ''),
  );
}

function stripNonMarkupBlocks(html) {
  return String(html || '').replace(
    /<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>/gi,
    ' ',
  );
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
      const isSelfClosing = /\/\s*>$/.test(rawStart);
      if (isSelfClosing) continue;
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

function extractScriptBlocks(html) {
  const source = stripHtmlComments(html);
  const blocks = [];
  const openTags = extractStartTags(source, 'script');
  for (const open of openTags) {
    const rest = source.slice(open.end);
    const closeMatch = rest.match(/<\/script\s*>/i);
    if (!closeMatch) continue;
    blocks.push({
      attrs: open.attrs,
      rawStart: open.raw,
      content: rest.slice(0, closeMatch.index),
    });
  }
  return blocks;
}

function baseMimeType(val) {
  return String(val || '').split(';', 1)[0].trim().toLowerCase();
}

function extractCanonicals(links) {
  return links
    .filter((l) => l.attrs.rel && l.attrs.rel.toLowerCase().split(/\s+/).includes('canonical'))
    .map((l) => ({ raw: l.raw, href: decodeHtmlEntities(l.attrs.href || '').trim() }));
}

function parseXRobotsDirectives(headers) {
  const lines = getHeaderValues(headers, 'x-robots-tag');
  const directives = [];
  for (const line of lines) {
    let activeBot = null;
    for (const part of line.split(',')) {
      const token = part.trim();
      if (!token) continue;
      const colonIdx = token.indexOf(':');
      if (colonIdx !== -1) {
        const prefix = token.slice(0, colonIdx).trim().toLowerCase();
        const rest = token.slice(colonIdx + 1).trim();
        if (!PARAM_ROBOTS_DIRECTIVES.has(prefix) && /^[a-z0-9_*-]+$/.test(prefix)) {
          activeBot = prefix;
          if (rest) {
            directives.push({ bot: activeBot, directive: rest.toLowerCase(), raw: token });
          }
          continue;
        }
      }
      directives.push({ bot: activeBot, directive: token.toLowerCase(), raw: token });
    }
  }
  return directives;
}

function collectBreadcrumbExploreHits(node, hits, inBreadcrumb = false) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectBreadcrumbExploreHits(item, hits, inBreadcrumb);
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
      if (typeof val === 'string' && /\/explore(?:\/|$|\?|#)/i.test(val)) {
        hits.push(val);
      } else if (val && typeof val === 'object') {
        if (typeof val['@id'] === 'string' && /\/explore(?:\/|$|\?|#)/i.test(val['@id'])) hits.push(val['@id']);
        if (typeof val.id === 'string' && /\/explore(?:\/|$|\?|#)/i.test(val.id)) hits.push(val.id);
        if (typeof val.url === 'string' && /\/explore(?:\/|$|\?|#)/i.test(val.url)) hits.push(val.url);
      }
    }
    if (Array.isArray(node.itemListElement)) {
      for (const el of node.itemListElement) {
        collectBreadcrumbExploreHits(el, hits, true);
      }
    }
    if (isBreadcrumbNode) return;
  }

  for (const [k, v] of Object.entries(node)) {
    if (k === 'potentialAction') continue;
    if (v && typeof v === 'object') collectBreadcrumbExploreHits(v, hits, false);
  }
}

function isTrackingParam(name) {
  const lower = String(name || '').toLowerCase();
  return lower.startsWith('utm_') || TRACKING_QUERY_PARAMS.has(lower);
}

function normalizedNonTrackingQuery(urlObj) {
  const entries = [];
  for (const [k, v] of urlObj.searchParams.entries()) {
    if (isTrackingParam(k)) continue;
    entries.push([k, v]);
  }
  entries.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
  return new URLSearchParams(entries).toString();
}

/**
 * Probes an og:image URL via HEAD (falling back to GET with body cancel on 405/501).
 */
export async function probeOgImage(ogImageUrl, { fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  try {
    const signal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
    let res = await fetchImpl(ogImageUrl, signal ? { method: 'HEAD', redirect: 'follow', signal } : { method: 'HEAD', redirect: 'follow' });
    if (res.status === 405 || res.status === 501) {
      res.body?.cancel?.().catch?.(() => {});
      const getSignal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
      res = await fetchImpl(ogImageUrl, getSignal ? { method: 'GET', redirect: 'follow', signal: getSignal } : { method: 'GET', redirect: 'follow' });
    }
    res.body?.cancel?.().catch?.(() => {});
    return {
      url: ogImageUrl,
      ok: Boolean(res.ok),
      status: Number(res.status) || 0,
      contentType: getHeader(res.headers, 'content-type').trim(),
      error: null,
    };
  } catch (err) {
    return {
      url: ogImageUrl,
      ok: false,
      status: 0,
      contentType: '',
      error: err?.message || String(err),
    };
  }
}

/**
 * Builds the canonical machine-readable gate output envelope.
 */
export function buildGateReport({
  layer = '2-pages',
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
  ogImageCheck = null,
  allowCrossDomainCanonical = false,
  vertical = 'car',
} = {}) {
  if (!VALID_TARGETS.has(target)) {
    throw new Error(`Invalid target "${target}". Expected one of: ${[...VALID_TARGETS].join(', ')}`);
  }

  const results = [];
  const rawHtml = String(html || '');
  const cleanHtml = stripNonMarkupBlocks(rawHtml);
  const metas = extractStartTags(cleanHtml, 'meta').map((t) => ({ ...t.attrs, raw: t.raw }));
  const links = extractStartTags(cleanHtml, 'link');
  const canonicals = extractCanonicals(links);
  const primaryCanonical = canonicals.length === 1 ? canonicals[0].href : '';

  let parsedTargetUrl = null;
  if (targetUrl) {
    try {
      parsedTargetUrl = new URL(targetUrl);
    } catch {
      parsedTargetUrl = null;
    }
  }

  // PAGE-01: no internal QA/DB strings (all targets; raw HTML scan)
  const shaMatch = rawHtml.match(/sha256:[0-9a-f]{16,}/i);
  results.push({
    id: 'PAGE-01',
    pass: !shaMatch,
    detail: shaMatch ? `Found leaked hash: ${shaMatch[0]}` : 'No sha256: leaks on page',
    evidence: shaMatch ? [{ kind: 'snippet', value: truncate(shaMatch[0]) }] : [],
  });

  // PAGE-02: no doubled brand suffix in <title> (all targets; entity/dash/case aware)
  const titleMatch = cleanHtml.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, ' ').trim() : '';
  const segments = title
    .split(/\s*\|\s*|\s+[-–—]\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const lastSeg = segments.length >= 2 ? segments[segments.length - 1].toLowerCase().replace(/\s+/g, ' ') : '';
  const prevSeg = segments.length >= 2 ? segments[segments.length - 2].toLowerCase().replace(/\s+/g, ' ') : '';
  const doubled = segments.length >= 2 && lastSeg === prevSeg;
  const titleEvidence = [];
  if (!title) {
    titleEvidence.push({ kind: 'snippet', value: 'Missing or empty <title>' });
  } else if (doubled) {
    titleEvidence.push({ kind: 'snippet', value: truncate(title) });
    titleEvidence.push({ kind: 'pattern', value: `repeated trailing segment: "${segments[segments.length - 1]}"` });
  }
  results.push({
    id: 'PAGE-02',
    pass: Boolean(title) && !doubled,
    detail: !title
      ? 'Missing or empty <title>'
      : doubled
        ? `Doubled brand suffix in title: "${truncate(title)}"`
        : `Title OK: "${truncate(title)}"`,
    evidence: titleEvidence,
  });

  // PAGE-03: meta description present and sized (100-165 chars decoded) (astro-fleet, directories)
  if (target === 'astro-fleet' || target === 'directories') {
    const descMeta = metas.find((m) => (m.name || '').toLowerCase() === 'description');
    const desc = descMeta ? decodeHtmlEntities(descMeta.content || '').replace(/\s+/g, ' ').trim() : '';
    const descOk = desc.length >= 100 && desc.length <= 165;
    results.push({
      id: 'PAGE-03',
      pass: descOk,
      detail: `Meta description length=${desc.length} (target 100-165)`,
      evidence: descOk
        ? []
        : [
            { kind: 'count', value: `length=${desc.length} (target 100-165)` },
            { kind: 'snippet', value: desc ? truncate(desc) : '(missing <meta name="description">)' },
          ],
    });
  }

  // PAGE-04: internal links trailing slash (all targets; quote-aware, comment/script stripped, query/hash/same-origin)
  const anchorTags = extractStartTags(cleanHtml, 'a');
  const checkedInternalLinks = [];
  const badLinks = [];
  for (const tag of anchorTags) {
    if (!Object.hasOwn(tag.attrs, 'href')) continue;
    const rawHref = decodeHtmlEntities(tag.attrs.href).trim();
    if (!rawHref || /^(?:#|mailto:|tel:|javascript:|data:|blob:|sms:)/i.test(rawHref)) continue;

    let pathname = null;
    if (rawHref.startsWith('//')) {
      if (!parsedTargetUrl) continue;
      try {
        const u = new URL(`${parsedTargetUrl.protocol}${rawHref}`);
        if (u.hostname.toLowerCase() !== parsedTargetUrl.hostname.toLowerCase()) continue;
        pathname = u.pathname;
      } catch {
        continue;
      }
    } else if (/^https?:\/\//i.test(rawHref)) {
      if (!parsedTargetUrl) continue;
      try {
        const u = new URL(rawHref);
        if (u.origin.toLowerCase() !== parsedTargetUrl.origin.toLowerCase()) continue;
        pathname = u.pathname;
      } catch {
        continue;
      }
    } else if (rawHref.startsWith('/')) {
      pathname = rawHref.split(/[?#]/, 1)[0] || '/';
    } else {
      continue;
    }

    checkedInternalLinks.push(rawHref);
    const isExempt =
      pathname === '/' ||
      pathname.endsWith('/') ||
      pathname.startsWith('/.well-known/') ||
      /\/[^/]+\.[a-z][a-z0-9]{1,15}$/i.test(pathname);
    if (!isExempt) {
      badLinks.push({ rawHref, pathname });
    }
  }
  results.push({
    id: 'PAGE-04',
    pass: badLinks.length === 0,
    detail:
      badLinks.length === 0
        ? `All ${checkedInternalLinks.length} internal links have trailing slashes`
        : `${badLinks.length} internal link(s) missing trailing slash (e.g. ${badLinks.slice(0, 3).map((b) => b.rawHref).join(', ')})`,
    evidence: badLinks.map((b) => ({
      kind: 'snippet',
      value: truncate(b.rawHref),
      pathname: b.pathname,
    })),
  });

  // PAGE-05: no /explore/ in BreadcrumbList JSON-LD or HTML breadcrumb containers (astro-fleet, directories)
  if (target === 'astro-fleet' || target === 'directories') {
    const p5Evidence = [];
    const scriptBlocks = extractScriptBlocks(rawHtml).filter(
      (b) => baseMimeType(b.attrs.type) === 'application/ld+json',
    );
    for (const block of scriptBlocks) {
      try {
        const parsed = JSON.parse(block.content);
        const hits = [];
        collectBreadcrumbExploreHits(parsed, hits, false);
        for (const h of hits) {
          p5Evidence.push({ kind: 'snippet', value: `BreadcrumbList JSON-LD: ${truncate(h)}` });
        }
      } catch {
        // invalid JSON-LD is checked by AGENT-02
      }
    }

    const breadcrumbContainers = extractBalancedElements(
      cleanHtml,
      ['nav', 'ol', 'ul', 'div'],
      (open) => {
        const label = open.attrs['aria-label'] || '';
        const cls = open.attrs.class || '';
        const id = open.attrs.id || '';
        const itemtype = open.attrs.itemtype || '';
        return (
          /breadcrumb/i.test(label) ||
          /breadcrumb/i.test(cls) ||
          /breadcrumb/i.test(id) ||
          /breadcrumblist/i.test(itemtype)
        );
      },
    );
    for (const container of breadcrumbContainers) {
      for (const aTag of extractStartTags(container.html, 'a')) {
        const href = decodeHtmlEntities(aTag.attrs.href || '').trim();
        if (/\/explore(?:\/|$|\?|#)/i.test(href)) {
          p5Evidence.push({ kind: 'snippet', value: `HTML breadcrumb: ${truncate(href)}` });
        }
      }
    }

    results.push({
      id: 'PAGE-05',
      pass: p5Evidence.length === 0,
      detail:
        p5Evidence.length === 0
          ? 'No /explore/ in BreadcrumbList JSON-LD or HTML breadcrumbs'
          : `Breadcrumbs reference /explore/: ${p5Evidence.slice(0, 3).map((e) => e.value).join('; ')}`,
      evidence: p5Evidence,
    });
  }

  // PAGE-06: non-decorative images have non-empty alt (all targets; quote-aware, comment/script stripped)
  const imgs = extractStartTags(cleanHtml, 'img');
  const missingAlt = imgs.filter((tag) => {
    const hasAltAttr = Object.hasOwn(tag.attrs, 'alt');
    const altVal = hasAltAttr ? tag.attrs.alt : '';
    if (altVal.length > 0) return false;
    const roleVal = (tag.attrs.role || '').toLowerCase();
    const isDecorative =
      hasAltAttr &&
      altVal === '' &&
      ((tag.attrs['aria-hidden'] || '').toLowerCase() === 'true' ||
        roleVal === 'presentation' ||
        roleVal === 'none');
    return !isDecorative;
  });
  results.push({
    id: 'PAGE-06',
    pass: missingAlt.length === 0,
    detail:
      missingAlt.length === 0
        ? `All ${imgs.length} <img> tags have valid alt text (or decorative alt="" with aria-hidden/role)`
        : `${missingAlt.length}/${imgs.length} <img> tag(s) missing non-empty alt (e.g. ${missingAlt.slice(0, 2).map((t) => truncate(t.attrs.src || t.raw, 60)).join(', ')})`,
    evidence: missingAlt.length === 0
      ? []
      : [
          { kind: 'count', value: `${missingAlt.length}/${imgs.length} <img> missing valid alt` },
          ...missingAlt.map((t) => ({ kind: 'snippet', value: truncate(t.raw) })),
        ],
  });

  // PAGE-07: no carrier names or margin/mark-up copy on public car-site pages (D-20261219-048)
  if (target === 'astro-fleet' && !expectNoindex && isCarVertical(vertical)) {
    const visibleHtml = cleanHtml.replace(/<template\b[^>]*>[\s\S]*?<\/template>/gi, ' ');
    const visibleText = decodeHtmlEntities(visibleHtml.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    const scanScopes = [{ scope: 'body', text: visibleText }];
    const metaDescTexts = metas
      .filter((m) => (m.name || '').toLowerCase() === 'description')
      .map((m) => decodeHtmlEntities(m.content || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    const seenDesc = new Set();
    for (const text of metaDescTexts) {
      seenDesc.add(text);
      scanScopes.push({ scope: 'meta description', text });
    }
    const ogDescTexts = metas
      .filter((m) => (m.property || '').toLowerCase() === 'og:description')
      .map((m) => decodeHtmlEntities(m.content || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    for (const text of ogDescTexts) {
      if (!seenDesc.has(text)) scanScopes.push({ scope: 'og:description', text });
    }

    // Scan img alt attributes
    for (const imgTag of extractStartTags(visibleHtml, 'img')) {
      const altText = decodeHtmlEntities(imgTag.attrs.alt || '').replace(/\s+/g, ' ').trim();
      if (altText) scanScopes.push({ scope: 'img alt', text: altText });
    }

    // Scan aria-label and title attributes on visible elements
    const allTagRe = /<[a-zA-Z][\w:-]*(?=[\s/>])/g;
    let tm;
    while ((tm = allTagRe.exec(visibleHtml)) !== null) {
      const end = findTagEnd(visibleHtml, tm.index + tm[0].length);
      if (end === -1) break;
      const attrs = parseAttributes(visibleHtml.slice(tm.index, end));
      const ariaLabel = decodeHtmlEntities(attrs['aria-label'] || '').replace(/\s+/g, ' ').trim();
      if (ariaLabel) scanScopes.push({ scope: 'aria-label', text: ariaLabel });
      const titleAttr = decodeHtmlEntities(attrs.title || '').replace(/\s+/g, ' ').trim();
      if (titleAttr) scanScopes.push({ scope: 'title attr', text: titleAttr });
      allTagRe.lastIndex = end;
    }

    // Scan human-readable string values in application/ld+json blocks
    const ldBlocks = extractScriptBlocks(rawHtml).filter(
      (b) => baseMimeType(b.attrs.type) === 'application/ld+json',
    );
    for (const block of ldBlocks) {
      try {
        const parsed = JSON.parse(block.content);
        const ldStrings = [];
        collectJsonLdStrings(parsed, ldStrings);
        for (const str of ldStrings) {
          scanScopes.push({ scope: 'json-ld', text: decodeHtmlEntities(str).replace(/\s+/g, ' ').trim() });
        }
      } catch {
        // invalid JSON-LD is checked by AGENT-02
      }
    }

    const matches = [];
    const seenMatches = new Set();
    const recordMatch = (scope, text, label, term, index) => {
      const dedupeKey = `${scope}|${label}|${index}|${term.toLowerCase()}`;
      if (seenMatches.has(dedupeKey)) return;
      seenMatches.add(dedupeKey);
      const start = Math.max(0, index - 25);
      const end = Math.min(text.length, index + term.length + 25);
      matches.push({
        scope,
        label,
        term,
        snippet: text.slice(start, end).trim(),
      });
    };

    const allPatterns = [...PAGE07_CARRIER_PATTERNS, ...PAGE07_MARGIN_PATTERNS];
    for (const { scope, text } of scanScopes) {
      if (!text) continue;
      for (const rule of allPatterns) {
        rule.regex.lastIndex = 0;
        let m;
        while ((m = rule.regex.exec(text)) !== null) {
          if (rule.skipIfPrecededByTechnical) {
            const prefix = text.slice(Math.max(0, m.index - 35), m.index);
            if (PAGE07_TECHNICAL_MARKUP_PREFIX_RE.test(prefix)) continue;
          }
          const matchedTerm = rule.captureGroup ? m[rule.captureGroup] : m[0];
          const matchIndex = rule.captureGroup ? m.index + m[0].lastIndexOf(matchedTerm) : m.index;
          if (rule.isTntGuarded) {
            const windowText = text.slice(
              Math.max(0, matchIndex - 45),
              Math.min(text.length, matchIndex + matchedTerm.length + 45),
            );
            if (PAGE07_TNT_NON_CARRIER_RE.test(windowText)) continue;
            const isAllCaps = matchedTerm === 'TNT';
            if (!isAllCaps && !PAGE07_TNT_CARRIER_CONTEXT_RE.test(windowText)) continue;
          }
          recordMatch(scope, text, rule.label, matchedTerm, matchIndex);
        }
      }
      for (const cm of findCommercialMarginMatches(text)) {
        recordMatch(scope, text, 'commercial margin', cm.term, cm.index);
      }
    }

    results.push({
      id: 'PAGE-07',
      pass: matches.length === 0,
      detail:
        matches.length === 0
          ? '0 banned carrier names or commercial margin matches found'
          : `Found ${matches.length} banned carrier/margin match(es): ${[...new Set(matches.map((x) => `${x.label} (${x.scope})`))].slice(0, 3).join(', ')}`,
      evidence:
        matches.length === 0
          ? []
          : [
              { kind: 'count', value: `${matches.length} banned carrier/margin match(es)` },
              ...matches.map((x) => ({
                kind: 'snippet',
                value: `[${x.scope}] ${x.label} ("${x.term}"): "...${truncate(x.snippet, 80)}..."`,
              })),
            ],
    });
  }

  // PAGE-08: Open Graph & single twitter:card (public pages only; skip when expectNoindex || laravel-api)
  if (!expectNoindex && target !== 'laravel-api') {
    const issues = [];
    const p8Evidence = [];
    const ogMap = new Map();
    for (const m of metas) {
      const prop = (m.property || '').toLowerCase();
      if (!prop.startsWith('og:')) continue;
      if (!ogMap.has(prop)) ogMap.set(prop, []);
      ogMap.get(prop).push({ content: decodeHtmlEntities(m.content || '').trim(), raw: m.raw });
    }

    for (const req of ['og:title', 'og:type', 'og:image', 'og:url', 'og:locale']) {
      const entries = ogMap.get(req) || [];
      if (entries.length === 0 || !entries.some((e) => e.content.length > 0)) {
        issues.push(`missing ${req}`);
        p8Evidence.push({ kind: 'pattern', value: `missing ${req}` });
      }
    }

    for (const key of SINGLE_VALUED_OG_KEYS) {
      const entries = ogMap.get(key) || [];
      if (entries.length > 1) {
        const vals = entries.map((e) => `"${truncate(e.content, 60)}"`).join(', ');
        issues.push(`duplicate ${key} tags (${entries.length}: ${vals})`);
        p8Evidence.push({ kind: 'count', value: `${key} count=${entries.length}: ${vals}` });
      }
    }

    const ogLocale = ogMap.get('og:locale')?.[0]?.content || '';
    if (ogLocale && ogLocale.toLowerCase() !== 'en_au') {
      issues.push(`og:locale="${ogLocale}" (expected en_AU)`);
      p8Evidence.push({ kind: 'snippet', value: `og:locale="${truncate(ogLocale)}" (expected en_AU)` });
    }

    const ogImages = ogMap.get('og:image') || [];
    for (const imgEntry of ogImages) {
      if (imgEntry.content && !/^https:\/\/\S+/i.test(imgEntry.content)) {
        issues.push(`og:image must be an absolute https:// URL (got "${truncate(imgEntry.content, 80)}")`);
        p8Evidence.push({ kind: 'url', value: `og:image="${truncate(imgEntry.content)}"` });
      }
    }
    if (ogImageCheck && typeof ogImageCheck === 'object') {
      const imgCt = baseMimeType(ogImageCheck.contentType);
      if (!ogImageCheck.ok) {
        const reason = ogImageCheck.error ? ogImageCheck.error : `HTTP ${ogImageCheck.status}`;
        issues.push(`og:image unreachable (${reason})`);
        p8Evidence.push({ kind: 'url', value: `og:image ${truncate(ogImageCheck.url)} -> ${reason}` });
      } else if (imgCt && !imgCt.startsWith('image/')) {
        issues.push(`og:image returned non-image content-type "${imgCt}"`);
        p8Evidence.push({ kind: 'header', value: `og:image content-type="${truncate(ogImageCheck.contentType)}"` });
      }
    }

    const twitterCardByProp = metas.filter((m) => (m.property || '').toLowerCase() === 'twitter:card');
    if (twitterCardByProp.length > 0) {
      issues.push('twitter:card uses property= instead of name=');
      p8Evidence.push({ kind: 'snippet', value: truncate(twitterCardByProp[0].raw) });
    }
    const twitterCardByName = metas.filter((m) => (m.name || '').toLowerCase() === 'twitter:card');
    if (twitterCardByName.length !== 1) {
      issues.push(`expected 1 meta[name="twitter:card"], found ${twitterCardByName.length}`);
      p8Evidence.push({ kind: 'count', value: `meta[name="twitter:card"] count=${twitterCardByName.length}` });
    } else {
      const tcVal = (twitterCardByName[0].content || '').trim();
      if (tcVal.toLowerCase() !== 'summary_large_image') {
        issues.push(`twitter:card="${tcVal}" (expected summary_large_image)`);
        p8Evidence.push({ kind: 'snippet', value: truncate(twitterCardByName[0].raw) });
      }
    }

    const redundantTwitter = metas.filter((m) => {
      const key = (m.name || m.property || '').toLowerCase();
      return REDUNDANT_TWITTER_KEYS.has(key);
    });
    if (redundantTwitter.length > 0) {
      const names = [...new Set(redundantTwitter.map((m) => (m.name || m.property || '').toLowerCase()))];
      issues.push(`redundant twitter:* tags duplicating og:* present: ${names.join(', ')}`);
      for (const m of redundantTwitter) {
        p8Evidence.push({ kind: 'snippet', value: truncate(m.raw) });
      }
    }

    const ogUrl = ogMap.get('og:url')?.[0]?.content || '';
    if (primaryCanonical && ogUrl && ogUrl !== primaryCanonical) {
      issues.push(`og:url (${ogUrl}) != canonical (${primaryCanonical})`);
      p8Evidence.push({ kind: 'url', value: `og:url=${truncate(ogUrl)} != canonical=${truncate(primaryCanonical)}` });
    }

    results.push({
      id: 'PAGE-08',
      pass: issues.length === 0,
      detail:
        issues.length === 0
          ? 'OG tags + single name="twitter:card" OK (no redundant twitter:* tags duplicating og:*)'
          : `OG/Twitter issues: ${issues.join('; ')}`,
      evidence: p8Evidence,
    });
  }

  // PAGE-09: canonical URL RFC 6596 (astro-fleet, directories)
  if (target === 'astro-fleet' || target === 'directories') {
    const p9Evidence = [];
    let detail;
    if (canonicals.length !== 1) {
      detail = `Expected 1 rel="canonical", found ${canonicals.length}`;
      p9Evidence.push({ kind: 'count', value: `rel="canonical" count=${canonicals.length}` });
      for (const c of canonicals) p9Evidence.push({ kind: 'snippet', value: truncate(c.raw) });
    } else if (!/^https:\/\/\S+/i.test(canonicals[0].href)) {
      detail = `Canonical is not an absolute https:// URL: "${canonicals[0].href}"`;
      p9Evidence.push({ kind: 'url', value: truncate(canonicals[0].href || '(empty)') });
    } else if (parsedTargetUrl) {
      let canonUrl = null;
      try {
        canonUrl = new URL(canonicals[0].href);
      } catch {
        canonUrl = null;
      }
      if (!canonUrl) {
        detail = `Canonical URL could not be parsed: "${canonicals[0].href}"`;
        p9Evidence.push({ kind: 'url', value: truncate(canonicals[0].href) });
      } else {
        const mismatches = [];
        if (!allowCrossDomainCanonical && canonUrl.origin.toLowerCase() !== parsedTargetUrl.origin.toLowerCase()) {
          mismatches.push(`origin ${canonUrl.origin} != ${parsedTargetUrl.origin}`);
        }
        if (canonUrl.pathname !== parsedTargetUrl.pathname) {
          mismatches.push(`path ${canonUrl.pathname} != ${parsedTargetUrl.pathname}`);
        }
        const canonQuery = normalizedNonTrackingQuery(canonUrl);
        const pageQuery = normalizedNonTrackingQuery(parsedTargetUrl);
        if (canonQuery !== pageQuery) {
          mismatches.push(`query "?${canonQuery}" != "?${pageQuery}"`);
        }
        if (mismatches.length > 0) {
          detail = `Canonical mismatch (${mismatches.join('; ')}): ${canonicals[0].href}`;
          p9Evidence.push({ kind: 'url', value: `canonical=${truncate(canonicals[0].href)} vs page=${truncate(targetUrl)}` });
          for (const mm of mismatches) p9Evidence.push({ kind: 'pattern', value: mm });
        } else {
          detail = `Canonical OK: ${canonicals[0].href}`;
        }
      }
    } else {
      detail = `Canonical OK: ${canonicals[0].href}`;
    }

    results.push({
      id: 'PAGE-09',
      pass: p9Evidence.length === 0,
      detail,
      evidence: p9Evidence,
    });
  }

  // PAGE-10: <html lang="en-AU"> and no legacy Content-Language meta (all targets)
  const htmlTags = extractStartTags(cleanHtml, 'html');
  const htmlAttrs = htmlTags.length > 0 ? htmlTags[0].attrs : {};
  const langVal = (htmlAttrs.lang || '').trim();
  const legacyContentLangs = metas.filter((m) => (m['http-equiv'] || '').toLowerCase() === 'content-language');
  const langIssues = [];
  const p10Evidence = [];
  if (langVal.toLowerCase() !== 'en-au') {
    langIssues.push(`<html lang="${langVal || '(missing)'}"> (expected en-AU)`);
    p10Evidence.push({
      kind: 'snippet',
      value: htmlTags.length > 0 ? truncate(htmlTags[0].raw) : '(missing <html> tag)',
    });
  }
  if (legacyContentLangs.length > 0) {
    langIssues.push('legacy <meta http-equiv="Content-Language"> present');
    for (const m of legacyContentLangs) p10Evidence.push({ kind: 'snippet', value: truncate(m.raw) });
  }
  results.push({
    id: 'PAGE-10',
    pass: langIssues.length === 0,
    detail:
      langIssues.length === 0
        ? 'lang="en-AU" OK and no legacy Content-Language meta'
        : langIssues.join('; '),
    evidence: p10Evidence,
  });

  // PAGE-12: syndication feed auto-discovery (directories only; accepts media type parameters)
  if (target === 'directories') {
    const feedLinks = links.filter((l) => {
      const relTokens = (l.attrs.rel || '').toLowerCase().split(/\s+/);
      const typeBase = baseMimeType(l.attrs.type);
      return (
        relTokens.includes('alternate') &&
        (typeBase === 'application/rss+xml' || typeBase === 'application/atom+xml') &&
        Boolean(l.attrs.href)
      );
    });
    results.push({
      id: 'PAGE-12',
      pass: feedLinks.length > 0,
      detail:
        feedLinks.length > 0
          ? `Syndication feed link found (${feedLinks[0].attrs.type}: ${feedLinks[0].attrs.href})`
          : 'Missing <link rel="alternate"> for application/rss+xml or application/atom+xml',
      evidence:
        feedLinks.length > 0
          ? []
          : [
              {
                kind: 'pattern',
                value: 'no <link rel="alternate" type="application/rss+xml|application/atom+xml" href="..."> found',
              },
            ],
    });
  }

  // PAGE-15: page-level robots meta & X-Robots-Tag (all targets; bot-scope aware)
  const xRobotsRaw = getHeader(headers, 'x-robots-tag');
  const xRobotsDirectives = parseXRobotsDirectives(headers);
  const robotsMetas = metas.filter((m) => {
    const n = (m.name || '').toLowerCase();
    return n === 'robots' || n === 'googlebot';
  });
  const requireNoindex = expectNoindex || target === 'laravel-api';

  if (requireNoindex) {
    const globalDirectives = xRobotsDirectives.filter((d) => d.bot === null || d.bot === '*');
    const hasGlobalNoindex = globalDirectives.some(
      (d) => d.directive === 'noindex' || d.directive === 'none',
    );
    const hasGlobalNofollow = globalDirectives.some(
      (d) => d.directive === 'nofollow' || d.directive === 'none',
    );
    const ok = hasGlobalNoindex && hasGlobalNofollow;
    results.push({
      id: 'PAGE-15',
      pass: ok,
      detail: ok
        ? `X-Robots-Tag enforces global noindex, nofollow ("${xRobotsRaw}")`
        : `Expected unscoped X-Robots-Tag containing noindex and nofollow, got "${xRobotsRaw || '(missing)'}"`,
      evidence: ok
        ? []
        : [{ kind: 'header', value: `X-Robots-Tag: ${truncate(xRobotsRaw || '(missing)')}` }],
    });
  } else {
    const p15Evidence = [];
    const reasons = [];
    const blockingHeaders = xRobotsDirectives.filter(
      (d) =>
        (d.bot === null || d.bot === '*' || d.bot === 'googlebot') &&
        (d.directive === 'noindex' || d.directive === 'none'),
    );
    if (blockingHeaders.length > 0) {
      reasons.push(`X-Robots-Tag="${xRobotsRaw}"`);
      for (const h of blockingHeaders) {
        p15Evidence.push({ kind: 'header', value: `X-Robots-Tag directive: ${truncate(h.raw)}` });
      }
    }
    for (const m of robotsMetas) {
      const tokens = (m.content || '')
        .toLowerCase()
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
      if (tokens.includes('noindex') || tokens.includes('none')) {
        const metaName = (m.name || '').toLowerCase();
        reasons.push(`meta[name="${metaName}"] contains noindex/none`);
        p15Evidence.push({ kind: 'snippet', value: truncate(m.raw) });
      }
    }
    const ok = p15Evidence.length === 0;
    results.push({
      id: 'PAGE-15',
      pass: ok,
      detail: ok
        ? 'No unexpected noindex directive on public page'
        : `Unexpected noindex on public page: ${reasons.join('; ')}`,
      evidence: p15Evidence,
    });
  }

  return results;
}

function printHumanChecks(header, results) {
  console.log(header);
  for (const r of results) {
    console.log(`  [${r.pass ? 'PASS' : 'FAIL'}] ${r.id}: ${r.detail}`);
    if (!r.pass && Array.isArray(r.evidence) && r.evidence.length > 0) {
      for (const ev of r.evidence.slice(0, 5)) {
        console.log(`    evidence: [${ev.kind}] ${ev.value}`);
      }
      if (r.evidence.length > 5) {
        console.log(`    evidence: (+${r.evidence.length - 5} more)`);
      }
    }
  }
  const failed = results.filter((r) => !r.pass).length;
  console.log(`Summary: ${results.length - failed}/${results.length} passed`);
  return failed;
}

async function main() {
  const urlArg = process.argv.find((a) => a.startsWith('--url='));
  const jsonOutput = process.argv.includes('--json');
  if (!urlArg) {
    console.error('Usage: node 2-pages/check-pages.mjs --url=<https://example.com> [--target=astro-fleet|directories|laravel-api] [--vertical=car|household] [--expect-noindex] [--json]');
    process.exit(2);
  }

  const targetArg = process.argv.find((a) => a.startsWith('--target='));
  const target = targetArg ? targetArg.slice('--target='.length) : 'astro-fleet';
  if (!VALID_TARGETS.has(target)) {
    console.error(`Invalid --target="${target}". Expected one of: ${[...VALID_TARGETS].join(', ')}`);
    process.exit(2);
  }
  const verticalArg = process.argv.find((a) => a.startsWith('--vertical='));
  const vertical = verticalArg ? verticalArg.slice('--vertical='.length) : 'car';
  const expectNoindex = process.argv.includes('--expect-noindex');

  const rawUrl = urlArg.slice('--url='.length);
  const parsedUrl = new URL(rawUrl);
  if (parsedUrl.pathname === '') parsedUrl.pathname = '/';
  const targetUrl = parsedUrl.toString();

  const res = await fetch(targetUrl, { redirect: 'follow' });
  if (!res.ok) {
    console.error(`FAIL: HTTP ${res.status} fetching ${targetUrl}`);
    process.exit(1);
  }
  const html = await res.text();
  const finalUrl = res.url || targetUrl;

  let ogImageCheck = null;
  if (!expectNoindex && target !== 'laravel-api') {
    const cleanHtml = stripNonMarkupBlocks(html);
    const metas = extractStartTags(cleanHtml, 'meta').map((t) => t.attrs);
    const ogImg = metas.find((m) => (m.property || '').toLowerCase() === 'og:image')?.content?.trim();
    if (ogImg && /^https:\/\/\S+/i.test(decodeHtmlEntities(ogImg))) {
      ogImageCheck = await probeOgImage(decodeHtmlEntities(ogImg));
    }
  }

  const results = evaluatePageChecks({
    html,
    headers: res.headers,
    targetUrl: finalUrl,
    target,
    expectNoindex,
    ogImageCheck,
    vertical,
  });

  const failed = results.filter((r) => !r.pass).length;
  if (jsonOutput) {
    console.log(
      JSON.stringify(
        buildGateReport({
          layer: '2-pages',
          url: finalUrl,
          target,
          checks: results,
        }),
        null,
        2,
      ),
    );
  } else {
    const verticalNote = target === 'astro-fleet' ? `, vertical=${vertical}` : '';
    printHumanChecks(
      `Layer 2 (2-pages) check for ${finalUrl} [target=${target}${verticalNote}${expectNoindex ? ', expect-noindex' : ''}]`,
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
