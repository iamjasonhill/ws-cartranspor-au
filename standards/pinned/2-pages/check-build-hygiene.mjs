#!/usr/bin/env node
/**
 * Layer 2 (Pages) deterministic build-output & redirect-config hygiene checks.
 * Implements PAGE-25 (404-contract) and PAGE-26 (redirect-config-hygiene),
 * promoted from moveroo/WS-Moving-Again PR #112 per R-N-2026-1222-111-02 / R-N-2026-1222-131-01.
 * Usage:
 *   node 2-pages/check-build-hygiene.mjs [--404-file=dist/404.html] [--http-status=404]
 *     [--redirects-file=vercel.json|public/_redirects|netlify.toml]
 *     [--origin=https://example.com.au] [--max-redirects=1024] [--expected-title="..."]
 *     [--clarity-id=ID] [--homepage-file=dist/index.html] [--target=astro-fleet] [--json]
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const STANDARDS_VERSION = '0.7.3';
export const DEFAULT_MAX_REDIRECTS = 1024;
export const DEFAULT_CLOUDFLARE_MAX_REDIRECTS = 2100;
export const TRAILING_SLASH_ADD_SOURCE = '/((?!\\.well-known(?:/|$))(?:[^/]+/)*[^/\\.]+)';
export const TRAILING_SLASH_STRIP_SOURCE = '/((?!\\.well-known(?:/|$))(?:[^/]+/)*[^/]+\\.\\w+)/';
const DEFAULT_EXEMPT_SOURCES = new Set([TRAILING_SLASH_ADD_SOURCE, TRAILING_SLASH_STRIP_SOURCE]);

const PLACEHOLDER_TITLES_RE = /^(?:untitled|document|title|page|error|404)$/i;

const TRACKING_PATTERNS = [
  { id: 'clarity', label: 'Microsoft Clarity', pattern: /\bclarity\.ms\b|\bwindow\.clarity\b/i },
  {
    id: 'gtm-ga',
    label: 'Google Tag Manager / GA',
    pattern:
      /\bgoogletagmanager\.com\b|\bgoogle-analytics\.com\b|\bgoogleadservices\.com\b|\bgtag\s*\(\s*['"](?:js|config|event|set|consent)['"]/i,
  },
  { id: 'matomo', label: 'Matomo', pattern: /\bmatomo\.(?:cloud|js|php)\b|\b_paq\.push\b/i },
  { id: 'plausible', label: 'Plausible', pattern: /\bplausible\.io\/js\//i },
  {
    id: 'meta-pixel',
    label: 'Meta Pixel',
    pattern: /\bconnect\.facebook\.net\/[^"'<>\s]*fbevents\.js\b|\bfbq\s*\(\s*['"](?:init|track)['"]/i,
  },
  { id: 'hotjar', label: 'Hotjar', pattern: /\bstatic\.hotjar\.com\b/i },
  {
    id: 'cloudflare-analytics',
    label: 'Cloudflare Web Analytics',
    pattern: /\bstatic\.cloudflareinsights\.com\/beacon/i,
  },
  { id: 'segment', label: 'Segment', pattern: /\bcdn\.segment\.com\/analytics\.js\b/i },
  { id: 'fathom', label: 'Fathom', pattern: /\bcdn\.usefathom\.com\/script\.js\b/i },
  {
    id: 'posthog',
    label: 'PostHog',
    pattern: /\b(?:us|eu)\.i\.posthog\.com\b|\bapp\.posthog\.com\b/i,
  },
];

function truncate(val, max = 160) {
  const s = String(val ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function stripNonMarkupBlocks(html) {
  return String(html || '').replace(
    /<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>/gi,
    ' ',
  );
}

function stripCommentsAndCspMeta(html) {
  return String(html || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(
      /<meta\b[^>]*\bhttp-equiv\s*=\s*(?:"content-security-policy"|'content-security-policy'|content-security-policy)[^>]*>/gi,
      ' ',
    );
}

function hasConditionalRules(rule) {
  return (
    (Array.isArray(rule?.has) && rule.has.length > 0) ||
    (Array.isArray(rule?.missing) && rule.missing.length > 0)
  );
}

/**
 * Parses Cloudflare Pages / Netlify `_redirects` plain-text rules.
 * Keeps 3xx redirect rules (default 301 when status omitted) and skips 200/404 rewrites/error handlers.
 */
export function parseRedirectsText(text) {
  const redirects = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const source = parts[0];
    const destination = parts[1];
    const statusRaw = parts[2] || '';
    const statusCode = statusRaw ? Number.parseInt(statusRaw.replace(/!$/, ''), 10) : 301;
    if (Number.isFinite(statusCode) && (statusCode < 300 || statusCode >= 400)) {
      continue;
    }
    redirects.push({
      source,
      destination,
      statusCode: Number.isFinite(statusCode) ? statusCode : 301,
    });
  }
  return { redirects };
}

/**
 * Parses Netlify `netlify.toml` `[[redirects]]` blocks.
 * Keeps 3xx redirect rules (default 301 when status omitted) and maps `conditions`/`query` to `has`.
 */
export function parseNetlifyTomlRedirects(text) {
  const redirects = [];
  const lines = String(text || '').split(/\r?\n/);
  let current = null;

  const flush = () => {
    if (!current || !current.source) {
      current = null;
      return;
    }
    const statusCode = current.statusCode ?? 301;
    if (statusCode >= 300 && statusCode < 400) {
      const rule = {
        source: current.source,
        destination: current.destination ?? '',
        statusCode,
      };
      if (current.conditional) {
        rule.has = [{ type: 'netlify-condition', value: true }];
      }
      redirects.push(rule);
    }
    current = null;
  };

  const unquoteToml = (raw) => {
    const trimmed = String(raw || '').trim();
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ) {
      return trimmed.slice(1, -1);
    }
    return trimmed;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (/^\[\[redirects\]\]\s*(?:#.*)?$/i.test(trimmed)) {
      flush();
      current = { source: '', destination: '', statusCode: 301, conditional: false };
      continue;
    }
    if (/^\[/.test(trimmed)) {
      if (current && /^\[redirects\.(?:conditions|query)\]/i.test(trimmed)) {
        current.conditional = true;
        continue;
      }
      flush();
      continue;
    }
    if (!current) continue;
    const kv = trimmed.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    const val = kv[2].replace(/\s+#.*$/, '').trim();
    if (key === 'from') current.source = unquoteToml(val);
    else if (key === 'to') current.destination = unquoteToml(val);
    else if (key === 'status') {
      const parsed = Number.parseInt(val, 10);
      if (Number.isFinite(parsed)) current.statusCode = parsed;
    } else if (key === 'conditions' || key === 'query') {
      if (val && val !== '{}' && val !== '[]') current.conditional = true;
    }
  }
  flush();
  return { redirects };
}

/**
 * Parses a redirect config file by extension/name (`.json`, `.toml`, `_redirects`) or content sniff.
 */
export function parseRedirectsFile(content, filePath = '') {
  const raw = String(content ?? '');
  const base = filePath ? path.basename(filePath).toLowerCase() : '';
  const ext = filePath ? path.extname(filePath).toLowerCase() : '';

  if (ext === '.json') {
    return JSON.parse(raw);
  }
  if (ext === '.toml') {
    return parseNetlifyTomlRedirects(raw);
  }
  if (base === '_redirects' || ext === '.redirects') {
    return parseRedirectsText(raw);
  }
  const trimmed = raw.trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    if (/^\[\[redirects\]\]/i.test(trimmed)) {
      return parseNetlifyTomlRedirects(raw);
    }
    return JSON.parse(raw);
  }
  return parseRedirectsText(raw);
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

function decodeBasicEntities(str) {
  return String(str || '')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ');
}

function sameOriginPath(destination, origin) {
  const raw = String(destination || '').trim();
  if (!raw || /\$\d/.test(raw)) return null;
  if (raw.startsWith('/')) {
    if (raw.startsWith('//')) {
      if (!origin) return null;
      try {
        const originUrl = new URL(origin);
        const destUrl = new URL(`${originUrl.protocol}${raw}`);
        return destUrl.origin === originUrl.origin ? destUrl.pathname : null;
      } catch {
        return null;
      }
    }
    return raw.split(/[?#]/, 1)[0] || '/';
  }
  if (!origin) return null;
  try {
    const originUrl = new URL(origin);
    const destUrl = new URL(raw, originUrl);
    return destUrl.origin === originUrl.origin ? destUrl.pathname : null;
  } catch {
    return null;
  }
}

/**
 * Builds the canonical machine-readable gate output envelope.
 */
export function buildGateReport({
  layer = '2-pages',
  url = null,
  target = 'astro-fleet',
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
 * Pure validator for PAGE-25 (404-contract).
 * Ensures built 404.html exists, has exactly one <html> element, carries
 * <meta name="robots" content="noindex, nofollow">, has a proper <title>,
 * and contains NO analytics/tracking tags. Optional homepageHtml check only
 * runs when BOTH homepageHtml and clarityId are explicitly provided.
 */
export function validate404Contract({
  errorHtml,
  homepageHtml,
  clarityId = '',
  expectedTitle = '',
  extraTrackingPatterns = [],
  httpStatus = undefined,
} = {}) {
  const failures = [];
  const evidence = [];
  const rawError = String(errorHtml ?? '');

  if (httpStatus !== undefined && httpStatus !== null && String(httpStatus).trim() !== '') {
    const parsedStatus = Number.parseInt(String(httpStatus), 10);
    if (!Number.isFinite(parsedStatus) || parsedStatus !== 404) {
      const msg = `404-STATUS: expected HTTP 404 for nonexistent URL, got HTTP ${Number.isFinite(parsedStatus) ? parsedStatus : String(httpStatus)}`;
      failures.push(msg);
      evidence.push({ kind: 'header', value: msg });
    }
  }

  if (!rawError.trim()) {
    const msg = '404-CONTRACT: 404.html is missing or empty';
    failures.push(msg);
    evidence.push({ kind: 'count', value: msg });
    return {
      pass: false,
      violationCount: failures.length,
      failures,
      evidence,
      detail: msg,
    };
  }

  // 1. Scan HTML minus comments and CSP <meta> tags (keeping <script>, <noscript>, <iframe>, <img>, <link>).
  const trackingScanSurface = stripCommentsAndCspMeta(rawError);
  for (const rule of TRACKING_PATTERNS) {
    const match = trackingScanSurface.match(rule.pattern);
    if (match) {
      const msg = `404-TRACKING: 404.html must not include ${rule.label} (${match[0]})`;
      failures.push(msg);
      evidence.push({ kind: 'pattern', rule: rule.id, value: truncate(msg) });
    }
  }

  const trimmedClarityId = String(clarityId || '').trim();
  if (trimmedClarityId && trackingScanSurface.toLowerCase().includes(trimmedClarityId.toLowerCase())) {
    const msg = `404-CLARITY: 404.html must not include Clarity project ID (${trimmedClarityId})`;
    failures.push(msg);
    evidence.push({ kind: 'snippet', rule: 'clarity-id', value: msg });
  }

  for (const extra of extraTrackingPatterns) {
    const re = extra instanceof RegExp ? extra : new RegExp(String(extra), 'i');
    const match = trackingScanSurface.match(re);
    if (match) {
      const msg = `404-TRACKING: 404.html matched forbidden tracking pattern (${match[0]})`;
      failures.push(msg);
      evidence.push({ kind: 'pattern', value: truncate(msg) });
    }
  }

  // 2. Strip comments/scripts/styles before structural markup checks.
  const markup = stripNonMarkupBlocks(rawError);
  const htmlOpenCount = (markup.match(/<html(?=[\s/>])/gi) || []).length;
  if (htmlOpenCount !== 1) {
    const msg = `404-HTML: expected exactly 1 <html> element in 404.html, found ${htmlOpenCount}`;
    failures.push(msg);
    evidence.push({ kind: 'count', value: msg });
  }

  // 3. Require <meta name="robots"> containing both noindex and nofollow, with zero conflicting `index` directive.
  const metas = [...markup.matchAll(/<meta\b[^>]*>/gi)].map((m) => parseAttributes(m[0]));
  const robotsMetas = metas.filter((m) => (m.name || '').toLowerCase() === 'robots');
  const getRobotsTokens = (m) =>
    String(m.content || '')
      .toLowerCase()
      .split(/[\s,]+/)
      .filter(Boolean);
  const hasNoindexNofollow = robotsMetas.some((m) => {
    const tokens = getRobotsTokens(m);
    return tokens.includes('noindex') && tokens.includes('nofollow');
  });
  const hasConflictingIndex = robotsMetas.some((m) => getRobotsTokens(m).includes('index'));
  if (!hasNoindexNofollow) {
    const msg = '404-ROBOTS: 404.html missing <meta name="robots" content="noindex, nofollow">';
    failures.push(msg);
    evidence.push({ kind: 'snippet', value: msg });
  }
  if (hasConflictingIndex) {
    const msg = '404-ROBOTS: 404.html contains conflicting index directive in <meta name="robots">';
    failures.push(msg);
    evidence.push({ kind: 'snippet', value: msg });
  }

  // 4. Require a proper non-placeholder <title> (or exact expectedTitle if requested).
  const rawTitle = markup.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '';
  const title = decodeBasicEntities(rawTitle).replace(/\s+/g, ' ').trim();
  const trimmedExpectedTitle = String(expectedTitle || '').trim();
  if (trimmedExpectedTitle) {
    if (title !== trimmedExpectedTitle) {
      const msg = `404-TITLE: expected "${trimmedExpectedTitle}", found "${title}"`;
      failures.push(msg);
      evidence.push({ kind: 'snippet', value: truncate(msg) });
    }
  } else if (title.length < 3 || PLACEHOLDER_TITLES_RE.test(title)) {
    const msg = `404-TITLE: 404.html missing a proper descriptive <title> (found "${title}")`;
    failures.push(msg);
    evidence.push({ kind: 'snippet', value: truncate(msg) });
  }

  // 5. Optional homepage Clarity check — only when caller explicitly supplies both.
  if (trimmedClarityId && homepageHtml !== undefined && homepageHtml !== null) {
    const rawHome = String(homepageHtml);
    if (!/clarity\.ms\/tag\//i.test(rawHome) || !rawHome.includes(trimmedClarityId)) {
      const msg = `HOMEPAGE-CLARITY: homepage is missing Microsoft Clarity (${trimmedClarityId})`;
      failures.push(msg);
      evidence.push({ kind: 'snippet', value: msg });
    }
  }

  const pass = failures.length === 0;
  return {
    pass,
    violationCount: failures.length,
    failures,
    evidence,
    detail: pass
      ? `404.html contract OK (1 <html>, robots noindex/nofollow, title "${truncate(title, 60)}", 0 tracking tags)`
      : `${failures.length} 404 contract violation(s): ${truncate(failures.join('; '), 220)}`,
  };
}

/**
 * Pure validator for PAGE-26 (redirect-config-hygiene).
 * Checks redirect config ({ redirects: [...] } or array) for:
 *  - redirect count within platform limit (default 1024 for Vercel)
 *  - zero duplicate unconditional redirect sources
 *  - zero same-origin redirect chains (including self-redirect loops)
 */
export function validateRedirectConfigHygiene(
  redirectConfig,
  { origin = '', maxRedirects = DEFAULT_MAX_REDIRECTS, exemptSources = [] } = {},
) {
  const failures = [];
  const evidence = [];
  const redirects = Array.isArray(redirectConfig)
    ? redirectConfig
    : Array.isArray(redirectConfig?.redirects)
      ? redirectConfig.redirects
      : [];

  const limit = Number.isFinite(Number(maxRedirects)) && Number(maxRedirects) > 0
    ? Number(maxRedirects)
    : DEFAULT_MAX_REDIRECTS;
  const limitExceeded = redirects.length > limit;
  if (limitExceeded) {
    const msg = `REDIRECT-LIMIT: redirect config defines ${redirects.length} redirects (max ${limit})`;
    failures.push(msg);
    evidence.push({ kind: 'count', value: msg });
  }

  const exemptSet = new Set([...DEFAULT_EXEMPT_SOURCES, ...(exemptSources || [])]);
  const hasTrailingSlashAdd = redirects.some(
    (r) => r && r.source === TRAILING_SLASH_ADD_SOURCE && !hasConditionalRules(r),
  );
  const seen = new Map();
  let duplicateCount = 0;

  for (const r of redirects) {
    if (!r || !r.source || hasConditionalRules(r)) continue;
    const source = String(r.source);
    if (exemptSet.has(source)) continue;
    if (seen.has(source)) {
      duplicateCount += 1;
      const msg = `REDIRECT-DUPLICATE: duplicate unconditional redirect source "${source}"`;
      failures.push(msg);
      evidence.push({ kind: 'path', value: truncate(msg) });
      continue;
    }
    const destination = String(r.destination ?? '').trim();
    if (!destination) {
      const msg = `REDIRECT-DESTINATION: redirect source "${source}" has empty destination`;
      failures.push(msg);
      evidence.push({ kind: 'path', value: truncate(msg) });
      continue;
    }
    seen.set(source, destination);
  }

  let chainCount = 0;
  for (const [source, destination] of seen) {
    const destPath = sameOriginPath(destination, origin);
    if (!destPath) continue;
    if (destPath === source) {
      chainCount += 1;
      const msg = `REDIRECT-CHAIN: self-redirect loop "${source}" -> "${destination}"`;
      failures.push(msg);
      evidence.push({ kind: 'path', value: truncate(msg) });
    } else if (seen.has(destPath)) {
      chainCount += 1;
      const msg = `REDIRECT-CHAIN: "${source}" -> "${destination}" chains into "${seen.get(destPath)}"`;
      failures.push(msg);
      evidence.push({ kind: 'path', value: truncate(msg) });
    } else if (
      hasTrailingSlashAdd &&
      destPath.startsWith('/') &&
      !destPath.endsWith('/') &&
      !/\.[^/]+$/.test(destPath)
    ) {
      const slashed = `${destPath}/`;
      if (slashed === source) {
        chainCount += 1;
        const msg = `REDIRECT-CHAIN: self-redirect loop via trailing-slash normalizer "${source}" -> "${destination}"`;
        failures.push(msg);
        evidence.push({ kind: 'path', value: truncate(msg) });
      } else if (seen.has(slashed)) {
        chainCount += 1;
        const msg = `REDIRECT-CHAIN: "${source}" -> "${destination}" chains via trailing-slash normalizer into "${seen.get(slashed)}"`;
        failures.push(msg);
        evidence.push({ kind: 'path', value: truncate(msg) });
      }
    }
  }

  const pass = failures.length === 0;
  return {
    pass,
    violationCount: failures.length,
    count: redirects.length,
    unconditionalCount: seen.size,
    duplicateCount,
    chainCount,
    limitExceeded,
    maxRedirects: limit,
    failures,
    evidence,
    detail: pass
      ? `Redirect config OK (${redirects.length}/${limit} redirects, ${seen.size} unconditional, 0 duplicates, 0 chains)`
      : `${failures.length} redirect config violation(s) (${redirects.length}/${limit} redirects, ${duplicateCount} duplicate(s), ${chainCount} chain(s)): ${truncate(failures.join('; '), 200)}`,
  };
}

/**
 * Pure evaluator for Layer 2 (2-pages) build hygiene checks (PAGE-25, PAGE-26).
 * Exported for unit testing without filesystem or network calls.
 */
export function evaluateBuildHygieneChecks({
  errorHtml,
  homepageHtml,
  clarityId = '',
  expectedTitle = '',
  extraTrackingPatterns = [],
  httpStatus = undefined,
  redirectConfig,
  origin = '',
  maxRedirects = DEFAULT_MAX_REDIRECTS,
  exemptSources = [],
} = {}) {
  const results = [];

  if (errorHtml === undefined || errorHtml === null) {
    results.push({
      id: 'PAGE-25',
      status: 'unchecked',
      pass: true,
      violationCount: 0,
      detail: 'Skipped (no --404-file / errorHtml supplied)',
      evidence: [],
    });
  } else {
    const res = validate404Contract({
      errorHtml,
      homepageHtml,
      clarityId,
      expectedTitle,
      extraTrackingPatterns,
      httpStatus,
    });
    results.push({
      id: 'PAGE-25',
      pass: res.pass,
      violationCount: res.violationCount,
      detail: res.detail,
      evidence: res.evidence,
    });
  }

  if (redirectConfig === undefined || redirectConfig === null) {
    results.push({
      id: 'PAGE-26',
      status: 'unchecked',
      pass: true,
      violationCount: 0,
      count: 0,
      unconditionalCount: 0,
      duplicateCount: 0,
      chainCount: 0,
      detail: 'Skipped (no --redirects-file / redirectConfig supplied)',
      evidence: [],
    });
  } else {
    const res = validateRedirectConfigHygiene(redirectConfig, {
      origin,
      maxRedirects,
      exemptSources,
    });
    results.push({
      id: 'PAGE-26',
      pass: res.pass,
      violationCount: res.violationCount,
      count: res.count,
      unconditionalCount: res.unconditionalCount,
      duplicateCount: res.duplicateCount,
      chainCount: res.chainCount,
      maxRedirects: res.maxRedirects,
      detail: res.detail,
      evidence: res.evidence,
    });
  }

  return results;
}

function getArgValue(args, prefix) {
  const match = args.find((a) => a.startsWith(prefix));
  return match ? match.slice(prefix.length) : undefined;
}

function printHumanChecks(header, results) {
  console.log(header);
  for (const r of results) {
    const badge = r.status === 'unchecked' ? 'UNCHECKED' : r.pass ? 'PASS' : 'FAIL';
    console.log(`  [${badge}] ${r.id}: ${r.detail}`);
    if (!r.pass && Array.isArray(r.evidence) && r.evidence.length > 0) {
      for (const ev of r.evidence.slice(0, 5)) {
        console.log(`    evidence: [${ev.kind}] ${ev.value}`);
      }
      if (r.evidence.length > 5) {
        console.log(`    evidence: (+${r.evidence.length - 5} more)`);
      }
    }
  }
  const unchecked = results.filter((r) => r.status === 'unchecked').length;
  const failed = results.filter((r) => r.status !== 'unchecked' && !r.pass).length;
  console.log(`Summary: ${results.length - failed - unchecked}/${results.length - unchecked} passed (${unchecked} unchecked)`);
  return failed;
}

async function main() {
  const args = process.argv.slice(2);
  const errorFile = getArgValue(args, '--404-file=');
  const httpStatusRaw = getArgValue(args, '--http-status=');
  const redirectsFile = getArgValue(args, '--redirects-file=');
  const homepageFile = getArgValue(args, '--homepage-file=');
  const origin = getArgValue(args, '--origin=') || '';
  const maxRedirectsRaw = getArgValue(args, '--max-redirects=');
  const expectedTitle = getArgValue(args, '--expected-title=') || '';
  const clarityId = getArgValue(args, '--clarity-id=') || '';
  const target = getArgValue(args, '--target=') || 'astro-fleet';
  const jsonOutput = args.includes('--json');

  if (!errorFile && !redirectsFile) {
    console.error(
      'Usage: node 2-pages/check-build-hygiene.mjs [--404-file=dist/404.html] [--http-status=404] [--redirects-file=vercel.json|public/_redirects|netlify.toml] [--origin=https://example.com.au] [--max-redirects=1024] [--expected-title="..."] [--clarity-id=ID] [--homepage-file=dist/index.html] [--target=astro-fleet] [--json]',
    );
    process.exit(2);
  }

  let errorHtml;
  if (errorFile !== undefined) {
    // Missing 404.html is a PAGE-25 contract failure, not a usage error.
    errorHtml = fs.existsSync(errorFile) ? fs.readFileSync(errorFile, 'utf8') : '';
  }

  let httpStatus;
  if (httpStatusRaw !== undefined) {
    const parsedStatus = Number.parseInt(httpStatusRaw, 10);
    if (!Number.isFinite(parsedStatus) || parsedStatus < 100 || parsedStatus > 599) {
      console.error(`Invalid --http-status value: ${httpStatusRaw}`);
      process.exit(2);
    }
    httpStatus = parsedStatus;
  }

  let homepageHtml;
  if (homepageFile !== undefined) {
    homepageHtml = fs.existsSync(homepageFile) ? fs.readFileSync(homepageFile, 'utf8') : '';
  }

  let redirectConfig;
  if (redirectsFile !== undefined) {
    try {
      redirectConfig = parseRedirectsFile(fs.readFileSync(redirectsFile, 'utf8'), redirectsFile);
    } catch (err) {
      console.error(`Failed to read/parse redirect config (${redirectsFile}): ${err.message}`);
      process.exit(2);
    }
  }

  const maxRedirects =
    maxRedirectsRaw !== undefined ? Number.parseInt(maxRedirectsRaw, 10) : DEFAULT_MAX_REDIRECTS;
  if (!Number.isFinite(maxRedirects) || maxRedirects <= 0) {
    console.error(`Invalid --max-redirects value: ${maxRedirectsRaw}`);
    process.exit(2);
  }

  const results = evaluateBuildHygieneChecks({
    errorHtml,
    homepageHtml,
    clarityId,
    expectedTitle,
    httpStatus,
    redirectConfig,
    origin,
    maxRedirects,
  });
  const failed = results.filter((r) => r.status !== 'unchecked' && !r.pass).length;
  const label = origin || errorFile || redirectsFile || null;

  if (jsonOutput) {
    const report = buildGateReport({
      layer: '2-pages',
      url: label,
      target,
      checks: results,
    });
    console.log(JSON.stringify(report, null, 2));
  } else {
    printHumanChecks(`Layer 2 (2-pages) build hygiene check for ${label}`, results);
  }
  process.exit(failed > 0 ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
