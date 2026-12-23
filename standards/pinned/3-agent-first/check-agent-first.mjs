#!/usr/bin/env node
/**
 * Layer 3 (Agent-First) runnable check against a live URL.
 * Usage: node 3-agent-first/check-agent-first.mjs --url=https://beauy.com.au [--target=astro-fleet|directories|laravel-api] [--json]
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const STANDARDS_VERSION = '0.7.2';
const EXCLUDED_LIFECYCLES = new Set(['retired', 'parked', 'held', 'unbuilt', 'inactive', 'archived']);
const VALID_TARGETS = new Set(['astro-fleet', 'directories', 'laravel-api']);

const AI_SEARCH_BOTS = [
  'OAI-SearchBot',
  'ChatGPT-User',
  'Claude-SearchBot',
  'Claude-User',
  'PerplexityBot',
  'Perplexity-User',
];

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

function baseMimeType(val) {
  return String(val || '').split(';', 1)[0].trim().toLowerCase();
}

function stripHtmlComments(html) {
  return String(html || '').replace(
    /<!--[\s\S]*?-->|(<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>)/gi,
    (_m, keep) => (keep ? keep : ''),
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

function extractJsonLdBlocks(html) {
  const source = stripHtmlComments(html);
  const blocks = [];
  for (const open of extractStartTags(source, 'script')) {
    if (baseMimeType(open.attrs.type) !== 'application/ld+json') continue;
    const rest = source.slice(open.end);
    const closeMatch = rest.match(/<\/script\s*>/i);
    if (!closeMatch) continue;
    blocks.push(rest.slice(0, closeMatch.index));
  }
  return blocks;
}

function hasSchemaType(node) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(hasSchemaType);
  const t = node['@type'];
  if (typeof t === 'string' && t.trim().length > 0) return true;
  if (Array.isArray(t) && t.some((v) => typeof v === 'string' && v.trim().length > 0)) return true;
  if (Array.isArray(node['@graph'])) return node['@graph'].some(hasSchemaType);
  return false;
}

function parseRobotsGroups(robotsText) {
  const lines = String(robotsText || '').split(/\r?\n/);
  const groups = [];
  const orphanSignals = [];
  let current = null;

  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const field = line.slice(0, colonIdx).trim().toLowerCase();
    const value = line.slice(colonIdx + 1).trim();

    if (field === 'sitemap') {
      continue;
    }
    if (field === 'user-agent') {
      if (!current || current.hasDirectives) {
        current = { agents: [], rules: [], contentSignals: [], hasDirectives: false };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
    } else if (current) {
      current.hasDirectives = true;
      if (field === 'allow' || field === 'disallow') {
        current.rules.push({ type: field, pattern: value });
      } else if (field === 'content-signal') {
        current.contentSignals.push(value.toLowerCase());
      }
    } else if (field === 'content-signal') {
      orphanSignals.push(value.toLowerCase());
    }
  }

  return { groups, orphanSignals };
}

function robotsPathMatchesRoot(pattern) {
  if (!pattern) return false;
  let endAnchor = false;
  let body = pattern;
  if (body.endsWith('$')) {
    endAnchor = true;
    body = body.slice(0, -1);
  }
  const escaped = body.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  const re = new RegExp(`^${escaped}${endAnchor ? '$' : ''}`);
  return re.test('/');
}

function findBlockedAiSearchBots(robotsText) {
  const { groups } = parseRobotsGroups(robotsText);
  const wildcardGroups = groups.filter((g) => g.agents.includes('*'));
  const blocked = [];

  for (const bot of AI_SEARCH_BOTS) {
    const botLower = bot.toLowerCase();
    const explicitGroups = groups.filter((g) => g.agents.includes(botLower));
    const selected = explicitGroups.length > 0 ? explicitGroups : wildcardGroups;
    const via = explicitGroups.length > 0 ? bot : 'User-agent: *';
    const matchingRules = [];
    for (const g of selected) {
      for (const rule of g.rules) {
        if (robotsPathMatchesRoot(rule.pattern)) {
          matchingRules.push(rule);
        }
      }
    }
    if (matchingRules.length === 0) continue;

    // RFC 9309: longest matching path wins; on equal length, Allow beats Disallow.
    matchingRules.sort((a, b) => {
      const lenDiff = b.pattern.length - a.pattern.length;
      if (lenDiff !== 0) return lenDiff;
      if (a.type === b.type) return 0;
      return a.type === 'allow' ? -1 : 1;
    });
    const winner = matchingRules[0];
    if (winner.type === 'disallow') {
      blocked.push({ bot, via, pattern: `${winner.type}: ${winner.pattern}` });
    }
  }

  return blocked;
}

function parseContentSignalPairs(signalLines) {
  const pairs = [];
  for (const raw of signalLines) {
    for (const part of raw.split(',')) {
      const m = part.trim().match(/^([a-z0-9_-]+)\s*=\s*([a-z0-9_-]+)$/i);
      if (m) pairs.push({ key: m[1].toLowerCase(), value: m[2].toLowerCase(), raw });
    }
  }
  return pairs;
}

function checkContentSignal(robotsText) {
  const { groups, orphanSignals } = parseRobotsGroups(robotsText);
  const wildcardGroups = groups.filter((g) => g.agents.includes('*'));
  const aiBotSet = new Set(AI_SEARCH_BOTS.map((b) => b.toLowerCase()));
  const aiBotGroups = groups.filter((g) => g.agents.some((a) => aiBotSet.has(a)));
  const nonWildcardSignalGroups = groups.filter(
    (g) => !g.agents.includes('*') && g.contentSignals.length > 0,
  );
  const wildcardWithSignals = wildcardGroups.filter((g) => g.contentSignals.length > 0);
  const evidence = [];

  // Check for explicit search=no or ai-input=no overrides in wildcard or AI search bot groups.
  for (const g of [...wildcardGroups, ...aiBotGroups]) {
    const pairs = parseContentSignalPairs(g.contentSignals);
    for (const p of pairs) {
      if ((p.key === 'search' || p.key === 'ai-input') && p.value === 'no') {
        const label = `User-agent: ${g.agents.join(', ')} -> Content-Signal: ${p.key}=${p.value}`;
        evidence.push({ kind: 'pattern', value: truncate(label) });
      }
    }
  }
  if (evidence.length > 0) {
    return {
      pass: false,
      detail: `Content-Signal contains blocking directive: ${evidence.map((e) => e.value).join('; ')}`,
      evidence,
    };
  }

  if (wildcardWithSignals.length === 0) {
    if (nonWildcardSignalGroups.length > 0) {
      const agents = [...new Set(nonWildcardSignalGroups.flatMap((g) => g.agents))];
      evidence.push({
        kind: 'pattern',
        value: `Content-Signal found only under non-wildcard group(s): ${agents.join(', ')}`,
      });
      return {
        pass: false,
        detail: `Content-Signal missing from User-agent: * group (found only under ${agents.join(', ')})`,
        evidence,
      };
    }
    if (orphanSignals.length > 0) {
      evidence.push({
        kind: 'snippet',
        value: `Content-Signal outside User-agent: * group: ${truncate(orphanSignals.join(', '))}`,
      });
      return {
        pass: false,
        detail: 'Content-Signal appears outside a User-agent: * group in /robots.txt',
        evidence,
      };
    }
    evidence.push({ kind: 'pattern', value: 'missing Content-Signal directive in /robots.txt' });
    return {
      pass: false,
      detail: 'Missing Content-Signal directive in /robots.txt',
      evidence,
    };
  }

  let matchedSummary = null;
  const seenMissing = new Set();
  for (const g of wildcardWithSignals) {
    const pairs = parseContentSignalPairs(g.contentSignals);
    const hasSearchYes = pairs.some((p) => p.key === 'search' && p.value === 'yes');
    const hasAiInputYes = pairs.some((p) => p.key === 'ai-input' && p.value === 'yes');
    if (hasSearchYes && hasAiInputYes) {
      matchedSummary = g.contentSignals.join(', ');
      break;
    }
    if (!hasSearchYes) seenMissing.add('search=yes');
    if (!hasAiInputYes) seenMissing.add('ai-input=yes');
  }

  if (matchedSummary) {
    return {
      pass: true,
      detail: `Content-Signal OK (${matchedSummary})`,
      evidence: [],
    };
  }

  const combined = wildcardWithSignals.map((g) => g.contentSignals.join(', ')).join(' | ');
  if (wildcardWithSignals.length > 1) {
    evidence.push({
      kind: 'pattern',
      value: `no single User-agent: * group declares both search=yes and ai-input=yes (${truncate(combined)})`,
    });
  } else {
    evidence.push({
      kind: 'pattern',
      value: `missing ${[...seenMissing].join(', ')} in User-agent: * Content-Signal (${truncate(combined)})`,
    });
  }
  return {
    pass: false,
    detail:
      wildcardWithSignals.length > 1
        ? `Content-Signal split across User-agent: * groups (missing single group with search=yes and ai-input=yes; found: "${truncate(combined)}")`
        : `Content-Signal missing ${[...seenMissing].join(', ')} (found: "${truncate(combined)}")`,
    evidence,
  };
}

function hasApiCatalogLinkHeader(headers) {
  const raw = getHeader(headers, 'link');
  if (!raw) return false;
  // Split Link header values outside quoted strings
  const parts = [];
  let cur = '';
  let inQuote = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '"' && raw[i - 1] !== '\\') inQuote = !inQuote;
    if (ch === ',' && !inQuote) {
      parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());

  return parts.some((part) => {
    const relMatch = part.match(/;\s*rel\s*=\s*(?:"([^"]*)"|([^;\s,]+))/i);
    if (!relMatch) return false;
    const relVal = (relMatch[1] ?? relMatch[2] ?? '').toLowerCase();
    return relVal.split(/\s+/).includes('api-catalog');
  });
}

function isValidLinkset(parsed) {
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.linkset)) return { ok: false, count: 0 };
  let validEntries = 0;
  for (const entry of parsed.linkset) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (typeof entry.anchor !== 'string' || entry.anchor.trim().length === 0) continue;
    const hasLinkRel = Object.entries(entry).some(([k, v]) => {
      if (k === 'anchor' || !Array.isArray(v)) return false;
      return v.some(
        (target) =>
          target &&
          typeof target === 'object' &&
          !Array.isArray(target) &&
          typeof target.href === 'string' &&
          target.href.trim().length > 0,
      );
    });
    if (hasLinkRel) validEntries += 1;
  }
  return { ok: validEntries > 0, count: validEntries };
}

function isHtmlLikeMarkdown(text) {
  const trimmed = String(text || '').trim();
  if (/^(?:<!doctype\s+html\b|<html\b|<head\b|<body\b)/i.test(trimmed)) return true;
  const hasMdHeading = /^#{1,6}\s+\S/m.test(trimmed);
  const hasFrontmatter = /^---\r?\n[\s\S]*?\r?\n---/.test(trimmed);
  if (hasMdHeading || hasFrontmatter) return false;
  return (
    /^<(?:div|section|main|article|header|footer|nav|h[1-6]|p|ul|ol|table)\b/i.test(trimmed) &&
    /<\/(?:div|section|main|article|header|footer|nav|h[1-6]|p|ul|ol|table)\s*>/i.test(trimmed)
  );
}

/**
 * Builds the canonical machine-readable gate output envelope.
 */
export function buildGateReport({
  layer = '3-agent-first',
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
 * Pure evaluator for Layer 3 (3-agent-first) checks.
 * Each response input is { status, ok, headers, text }.
 * Exported for unit testing without network calls.
 */
function readRepoStandardsPin(repoDir) {
  if (!repoDir) return null;
  const pinFile = path.join(repoDir, 'standards.pin.json');
  try {
    if (!fs.existsSync(pinFile) || !fs.statSync(pinFile).isFile()) return null;
    const pin = JSON.parse(fs.readFileSync(pinFile, 'utf8'));
    const raw = typeof pin?.tag === 'string' && pin.tag.trim()
      ? pin.tag.trim()
      : typeof pin?.version === 'string' && pin.version.trim()
        ? pin.version.trim()
        : '';
    if (!raw) return null;
    return raw.startsWith('v') ? raw : `v${raw}`;
  } catch {
    return null;
  }
}

export function loadGatedReposFromRegistry(registryPath, { reposRoots = [] } = {}) {
  const raw = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  const sites = Array.isArray(raw?.sites) ? raw.sites : [];
  const roots = Array.isArray(reposRoots) ? reposRoots.filter(Boolean) : [];
  const seenSlugs = new Set();
  const out = [];

  for (const site of sites) {
    if (!site || site.active === false || site.observeOnly === true) continue;
    const status = String(site.status || '').trim().toLowerCase();
    const lifecycle = String(site.lifecycle || '').trim().toLowerCase();
    if (EXCLUDED_LIFECYCLES.has(status) || EXCLUDED_LIFECYCLES.has(lifecycle)) continue;

    const repoSlug = typeof site.repo === 'string' ? site.repo.trim() : '';
    const repoName =
      (typeof site.repoName === 'string' && site.repoName.trim()) ||
      (repoSlug ? repoSlug.split('/').pop() : '') ||
      String(site.domain || '').trim();
    if (!repoName) continue;

    let resolvedPath = null;
    let dirExists = false;
    if (roots.length > 0) {
      for (const root of roots) {
        const candidate = path.join(root, repoName);
        if (fs.existsSync(candidate)) {
          resolvedPath = candidate;
          dirExists = true;
          break;
        }
      }
      if (!resolvedPath) {
        resolvedPath = path.join(roots[0], repoName);
      }
    }

    const registryPin = typeof site.standardsPin === 'string' ? site.standardsPin.trim() : '';
    const repoPin = !registryPin && dirExists ? readRepoStandardsPin(resolvedPath) : null;
    const standardsPin = registryPin || repoPin || '';
    if (!standardsPin) continue;

    const dedupeKey = (repoSlug || repoName).toLowerCase();
    if (seenSlugs.has(dedupeKey)) continue;
    seenSlugs.add(dedupeKey);

    out.push({
      name: repoName,
      repo: repoSlug || repoName,
      domain: site.domain || null,
      standardsPin,
      pinSource: registryPin ? 'registry' : 'repo',
      path: resolvedPath,
    });
  }

  return out;
}

export function evaluateRepoAgentChecks({ repos = [] } = {}) {
  const list = Array.isArray(repos) ? repos : [];
  if (list.length === 0) {
    return [
      {
        id: 'AGENT-11',
        pass: true,
        status: 'unchecked',
        detail: 'AGENT-11 unchecked: no gated repos provided',
        uncheckedRepos: [],
        evidence: [],
      },
    ];
  }

  const issues = [];
  const failingNames = [];
  const uncheckedRepos = [];
  let checkedCount = 0;

  for (const entry of list) {
    const isObj = entry && typeof entry === 'object';
    const repoPath = typeof entry === 'string' ? entry : isObj ? entry.path || '' : '';
    const repoName =
      typeof entry === 'string'
        ? path.basename(entry)
        : isObj
          ? entry.name || entry.repo || (repoPath ? path.basename(repoPath) : '(unknown)')
          : '(unknown)';

    // Mode 1: pre-checked remote/API entry ({ name/repo, exists: boolean, content?: string, size?: number })
    if (isObj && typeof entry.exists === 'boolean') {
      checkedCount += 1;
      const hasContent =
        typeof entry.content === 'string'
          ? entry.content.trim().length > 0
          : (Number(entry.size ?? 1) || 0) > 0;
      if (!entry.exists || !hasContent) {
        const reason = !entry.exists ? 'missing' : 'empty or whitespace-only';
        failingNames.push(repoName);
        issues.push({
          kind: 'path',
          value: `${repoName}/AGENTS.md (${reason})`,
        });
      }
      continue;
    }

    // Mode 2: local filesystem checkout — missing directory is UNCHECKED, never a fake FAIL
    let dirExists = false;
    try {
      dirExists = Boolean(repoPath) && fs.existsSync(repoPath) && fs.statSync(repoPath).isDirectory();
    } catch {
      dirExists = false;
    }
    if (!dirExists) {
      uncheckedRepos.push(repoName);
      continue;
    }

    checkedCount += 1;
    const agentsMdPath = path.join(repoPath, 'AGENTS.md');
    let ok = false;
    try {
      ok =
        fs.existsSync(agentsMdPath) &&
        fs.statSync(agentsMdPath).isFile() &&
        fs.readFileSync(agentsMdPath, 'utf8').trim().length > 0;
    } catch {
      ok = false;
    }
    if (!ok) {
      failingNames.push(repoName);
      issues.push({ kind: 'path', value: agentsMdPath });
    }
  }

  if (issues.length > 0) {
    const uncheckedNote =
      uncheckedRepos.length > 0 ? `; ${uncheckedRepos.length} unchecked (dir not on disk: ${uncheckedRepos.slice(0, 3).join(', ')})` : '';
    return [
      {
        id: 'AGENT-11',
        pass: false,
        status: 'fail',
        detail: `${issues.length}/${checkedCount} checked repo(s) failed root AGENTS.md check: ${failingNames.slice(0, 3).join(', ')}${uncheckedNote}`,
        uncheckedRepos,
        evidence: [
          { kind: 'count', value: `${issues.length}/${checkedCount} checked repo(s) missing non-empty root AGENTS.md` },
          ...issues,
        ],
      },
    ];
  }

  if (uncheckedRepos.length > 0) {
    const detail =
      checkedCount === 0
        ? `AGENT-11 unchecked: ${uncheckedRepos.length}/${list.length} repo directory(ies) not found on disk (${uncheckedRepos.slice(0, 3).join(', ')})`
        : `AGENT-11 partially unchecked: ${checkedCount}/${list.length} checked repo(s) passed; ${uncheckedRepos.length} directory(ies) not found on disk (${uncheckedRepos.slice(0, 3).join(', ')})`;
    return [
      {
        id: 'AGENT-11',
        pass: true,
        status: 'unchecked',
        detail,
        uncheckedRepos,
        evidence: [],
      },
    ];
  }

  return [
    {
      id: 'AGENT-11',
      pass: true,
      status: 'pass',
      detail: `All ${list.length} gated repo(s) have a non-empty root AGENTS.md`,
      uncheckedRepos: [],
      evidence: [],
    },
  ];
}

export function evaluateAgentChecks({
  llms,
  homepage,
  robots,
  markdown,
  apiCatalog,
  target = 'astro-fleet',
} = {}) {
  if (!VALID_TARGETS.has(target)) {
    throw new Error(`Invalid target "${target}". Expected one of: ${[...VALID_TARGETS].join(', ')}`);
  }

  const results = [];
  const isPublicSite = target === 'astro-fleet' || target === 'directories';

  // AGENT-01: /llms.txt present with substantive Markdown structure (astro-fleet, directories)
  if (isPublicSite) {
    const llmsText = llms?.ok ? (llms.text || '').trim() : '';
    const llmsCtRaw = getHeader(llms?.headers, 'content-type').trim();
    const llmsBaseCt = baseMimeType(llmsCtRaw);
    const ctOk = !llmsBaseCt || llmsBaseCt === 'text/plain' || llmsBaseCt === 'text/markdown';
    const isHtml = /^<(?:!doctype|html|head|body)\b/i.test(llmsText);
    const hasH1 = /^#\s+\S/m.test(llmsText);
    const hasStructure =
      /^##\s+\S/m.test(llmsText) || /\[[^\]]+\]\([^)]+\)/.test(llmsText) || /^\s*[-*]\s+\S/m.test(llmsText);
    const a1Evidence = [];
    if (!llms?.ok) a1Evidence.push({ kind: 'header', value: `HTTP ${llms?.status ?? 'n/a'}` });
    if (llms?.ok && !ctOk) a1Evidence.push({ kind: 'header', value: `content-type="${truncate(llmsCtRaw)}"` });
    if (llms?.ok && isHtml) a1Evidence.push({ kind: 'snippet', value: truncate(llmsText, 100) });
    if (llms?.ok && !isHtml && llmsText.length < 50) {
      a1Evidence.push({ kind: 'count', value: `/llms.txt length=${llmsText.length} chars (target >=50)` });
    }
    if (llms?.ok && !isHtml && !hasH1) {
      a1Evidence.push({ kind: 'pattern', value: 'missing Markdown H1 heading (# ...)' });
    }
    if (llms?.ok && !isHtml && !hasStructure) {
      a1Evidence.push({ kind: 'pattern', value: 'missing Markdown structure (## heading, link, or bullet list)' });
    }
    const llmsOk = a1Evidence.length === 0;
    results.push({
      id: 'AGENT-01',
      pass: llmsOk,
      detail: llmsOk
        ? `/llms.txt HTTP ${llms.status} (${llmsText.length} chars${llmsCtRaw ? `, ${llmsCtRaw.toLowerCase()}` : ''})`
        : `/llms.txt invalid (${a1Evidence.map((e) => e.value).join('; ')})`,
      evidence: a1Evidence,
    });
  }

  // AGENT-02: valid JSON-LD with Schema.org @type on / (astro-fleet, directories; comment-stripped & charset-aware)
  const html = homepage?.ok ? (homepage.text || '') : '';
  if (isPublicSite) {
    const ldBlocks = extractJsonLdBlocks(html);
    let validJsonLd = 0;
    const a2Evidence = [];
    if (ldBlocks.length === 0) {
      a2Evidence.push({ kind: 'count', value: '0 application/ld+json blocks found on /' });
    }
    for (let i = 0; i < ldBlocks.length; i += 1) {
      const block = ldBlocks[i];
      try {
        const parsed = JSON.parse(block);
        if (hasSchemaType(parsed)) {
          validJsonLd += 1;
        } else {
          a2Evidence.push({
            kind: 'snippet',
            value: `JSON-LD block #${i + 1} missing Schema.org @type: ${truncate(block, 100)}`,
          });
        }
      } catch (err) {
        a2Evidence.push({
          kind: 'snippet',
          value: `JSON-LD block #${i + 1} parse error (${err.message}): ${truncate(block, 80)}`,
        });
      }
    }
    const ok = validJsonLd > 0 && validJsonLd === ldBlocks.length && a2Evidence.length === 0;
    results.push({
      id: 'AGENT-02',
      pass: ok,
      detail: ok
        ? `${validJsonLd}/${ldBlocks.length} valid JSON-LD blocks on /`
        : `${validJsonLd}/${ldBlocks.length} valid JSON-LD blocks on /: ${a2Evidence.slice(0, 2).map((e) => e.value).join('; ')}`,
      evidence: ok ? [] : a2Evidence,
    });
  }

  // AGENT-03: /robots.txt reachable, Sitemap: (public sites), AI search bots not blocked (RFC 9309 wildcard + Allow override)
  const robotsText = robots?.ok ? (robots.text || '') : '';
  const hasSitemap = /^sitemap:\s*https?:\/\//im.test(robotsText);
  const blockedBots = robots?.ok ? findBlockedAiSearchBots(robotsText) : [];
  const robotsIssues = [];
  const a3Evidence = [];
  if (!robots?.ok) {
    robotsIssues.push(`/robots.txt HTTP ${robots?.status ?? 'n/a'}`);
    a3Evidence.push({ kind: 'header', value: `/robots.txt HTTP ${robots?.status ?? 'n/a'}` });
  } else {
    if (isPublicSite && !hasSitemap) {
      robotsIssues.push('no Sitemap directive');
      a3Evidence.push({ kind: 'pattern', value: 'missing Sitemap: https://... directive in /robots.txt' });
    }
    if (blockedBots.length > 0) {
      const wildcardBlocked = blockedBots.every((b) => b.via === 'User-agent: *');
      const names = blockedBots.map((b) => b.bot).join(', ');
      robotsIssues.push(
        wildcardBlocked
          ? `AI search bots disallowed via User-agent: *: ${names}`
          : `AI search bots disallowed: ${blockedBots.map((b) => `${b.bot} (${b.via})`).join(', ')}`,
      );
      for (const b of blockedBots) {
        a3Evidence.push({ kind: 'pattern', value: `${b.bot} blocked by ${b.via} (${b.pattern})` });
      }
    }
  }
  results.push({
    id: 'AGENT-03',
    pass: robotsIssues.length === 0,
    detail:
      robotsIssues.length === 0
        ? `/robots.txt HTTP ${robots.status}${isPublicSite ? ' with Sitemap directive' : ''} and AI search bots allowed`
        : robotsIssues.join('; '),
    evidence: a3Evidence,
  });

  // AGENT-04: static HTML <body> text > 500 chars (strips <head>, comments, <script>, <style>, <noscript>, <template>)
  if (isPublicSite) {
    const withoutComments = html.replace(/<!--[\s\S]*?-->/g, ' ');
    const bodyMatch = withoutComments.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
    const bodySource = bodyMatch
      ? bodyMatch[1]
      : withoutComments.replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, ' ');
    const bodyText = bodySource
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<template\b[^>]*>[\s\S]*?<\/template>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const ok = bodyText.length > 500;
    results.push({
      id: 'AGENT-04',
      pass: ok,
      detail: `Static HTML body text length=${bodyText.length} chars (target >500)`,
      evidence: ok
        ? []
        : [
            { kind: 'count', value: `bodyText=${bodyText.length} chars (target >500)` },
            { kind: 'snippet', value: bodyText ? truncate(bodyText, 120) : '(empty static <body>)' },
          ],
    });
  }

  // AGENT-06: Accept: text/markdown negotiation (RFC 9110 Vary: Accept or *, non-HTML Markdown body)
  if (isPublicSite) {
    const mdCt = getHeader(markdown?.headers, 'content-type').toLowerCase();
    const mdVary = getHeader(markdown?.headers, 'vary').toLowerCase();
    const varyTokens = mdVary.split(',').map((s) => s.trim()).filter(Boolean);
    const varyOk = varyTokens.includes('accept') || varyTokens.includes('*');
    const mdText = markdown?.ok ? (markdown.text || '').trim() : '';
    const mdBodyOk = mdText.length > 0 && !isHtmlLikeMarkdown(mdText);

    const mdIssues = [];
    const a6Evidence = [];
    if (!markdown?.ok) {
      mdIssues.push(`HTTP ${markdown?.status ?? 'n/a'}`);
      a6Evidence.push({ kind: 'header', value: `HTTP ${markdown?.status ?? 'n/a'}` });
    }
    if (!mdCt.includes('text/markdown')) {
      mdIssues.push(`content-type="${mdCt || '(missing)'}"`);
      a6Evidence.push({ kind: 'header', value: `content-type="${truncate(mdCt || '(missing)')}"` });
    }
    if (!varyOk) {
      mdIssues.push(`vary="${mdVary || '(missing)'}" (expected Accept or *)`);
      a6Evidence.push({ kind: 'header', value: `vary="${truncate(mdVary || '(missing)')}"` });
    }
    if (markdown?.ok && !mdBodyOk) {
      const reason = mdText.length === 0 ? 'empty markdown body' : 'HTML payload returned as text/markdown';
      mdIssues.push(reason);
      a6Evidence.push({ kind: 'snippet', value: mdText ? truncate(mdText, 120) : '(empty body)' });
    }
    const mdOk = a6Evidence.length === 0;
    results.push({
      id: 'AGENT-06',
      pass: mdOk,
      detail: mdOk
        ? `Markdown negotiation OK (${mdCt}, Vary: ${mdVary})`
        : `Markdown negotiation failed: ${mdIssues.join('; ')}`,
      evidence: a6Evidence,
    });
  }

  // AGENT-08: /.well-known/api-catalog RFC 9727 / RFC 9264 Linkset JSON + Link header
  {
    const catCtRaw = getHeader(apiCatalog?.headers, 'content-type').toLowerCase();
    const catBaseCt = baseMimeType(catCtRaw);
    const ctOk = catBaseCt === 'application/linkset+json' || catBaseCt === 'application/json';
    let linksetCount = 0;
    let jsonError = null;
    if (apiCatalog?.ok) {
      try {
        const parsed = JSON.parse(apiCatalog.text || '');
        const check = isValidLinkset(parsed);
        linksetCount = check.count;
      } catch (err) {
        jsonError = err.message;
      }
    }
    const hasLinkHeader =
      hasApiCatalogLinkHeader(apiCatalog?.headers) || hasApiCatalogLinkHeader(homepage?.headers);

    const catIssues = [];
    const a8Evidence = [];
    if (!apiCatalog?.ok) {
      catIssues.push(`HTTP ${apiCatalog?.status ?? 'n/a'}`);
      a8Evidence.push({ kind: 'header', value: `/.well-known/api-catalog HTTP ${apiCatalog?.status ?? 'n/a'}` });
    }
    if (!ctOk) {
      catIssues.push(`content-type="${catCtRaw || '(missing)'}"`);
      a8Evidence.push({ kind: 'header', value: `content-type="${truncate(catCtRaw || '(missing)')}"` });
    }
    if (jsonError) {
      catIssues.push(`invalid JSON (${jsonError})`);
      a8Evidence.push({ kind: 'snippet', value: truncate(apiCatalog?.text || '', 120) });
    } else if (apiCatalog?.ok && linksetCount === 0) {
      catIssues.push('no valid RFC 9264 linkset entry (requires anchor + relation href)');
      a8Evidence.push({ kind: 'snippet', value: truncate(apiCatalog?.text || '', 120) });
    }
    if (apiCatalog?.ok && !hasLinkHeader) {
      catIssues.push('missing RFC 9727 Link header with rel="api-catalog"');
      a8Evidence.push({
        kind: 'header',
        value: `Link header missing rel="api-catalog" (api-catalog Link="${truncate(getHeader(apiCatalog?.headers, 'link') || '(missing)', 80)}")`,
      });
    }
    results.push({
      id: 'AGENT-08',
      pass: a8Evidence.length === 0,
      detail:
        a8Evidence.length === 0
          ? `/.well-known/api-catalog OK (${linksetCount} valid linkset entries, ${catCtRaw}, Link rel="api-catalog")`
          : `/.well-known/api-catalog failed: ${catIssues.join('; ')}`,
      evidence: a8Evidence,
    });
  }

  // AGENT-09: Cloudflare Content-Signal in User-agent: * group of /robots.txt (astro-fleet, directories)
  if (isPublicSite) {
    const signalResult = robots?.ok
      ? checkContentSignal(robotsText)
      : {
          pass: false,
          detail: `Cannot check Content-Signal (/robots.txt HTTP ${robots?.status ?? 'n/a'})`,
          evidence: [{ kind: 'header', value: `/robots.txt HTTP ${robots?.status ?? 'n/a'}` }],
        };
    results.push({
      id: 'AGENT-09',
      pass: signalResult.pass,
      detail: signalResult.detail,
      evidence: signalResult.evidence,
    });
  }

  return results;
}

async function fetchText(url, init) {
  const res = await fetch(url, { redirect: 'follow', ...init });
  const text = await res.text();
  return { status: res.status, ok: res.ok, headers: res.headers, text };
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

const USAGE =
  'Usage: node 3-agent-first/check-agent-first.mjs [--url=<https://example.com>] [--target=astro-fleet|directories|laravel-api] [--repo=<path>]... [--registry=<fleet-registry.json> --repos-root=<dir>] [--json]';

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log(USAGE);
    process.exit(0);
  }
  const urlArg = args.find((a) => a.startsWith('--url='));
  const jsonOutput = args.includes('--json');
  const repoArgs = args.filter((a) => a.startsWith('--repo=')).map((a) => a.slice('--repo='.length)).filter(Boolean);
  const registryArg = args.find((a) => a.startsWith('--registry='));
  const reposRoots = args
    .filter((a) => a.startsWith('--repos-root='))
    .map((a) => a.slice('--repos-root='.length))
    .filter(Boolean);

  if (!urlArg && repoArgs.length === 0 && !registryArg) {
    console.error(USAGE);
    process.exit(2);
  }

  const targetArg = args.find((a) => a.startsWith('--target='));
  const target = targetArg ? targetArg.slice('--target='.length) : 'astro-fleet';
  if (!VALID_TARGETS.has(target)) {
    console.error(`Invalid --target="${target}". Expected one of: ${[...VALID_TARGETS].join(', ')}`);
    process.exit(2);
  }

  const results = [];
  let reportUrl = null;

  if (urlArg) {
    const baseUrl = urlArg.slice('--url='.length).replace(/\/+$/, '');
    reportUrl = `${baseUrl}/`;
    const isPublicSite = target === 'astro-fleet' || target === 'directories';

    const [robots, apiCatalog, llms, homepage, markdown] = await Promise.all([
      fetchText(`${baseUrl}/robots.txt`),
      fetchText(`${baseUrl}/.well-known/api-catalog`),
      isPublicSite ? fetchText(`${baseUrl}/llms.txt`) : Promise.resolve(undefined),
      isPublicSite ? fetchText(`${baseUrl}/`) : Promise.resolve(undefined),
      isPublicSite
        ? fetchText(`${baseUrl}/`, { headers: { Accept: 'text/markdown' } })
        : Promise.resolve(undefined),
    ]);

    results.push(
      ...evaluateAgentChecks({
        llms,
        homepage,
        robots,
        markdown,
        apiCatalog,
        target,
      }),
    );
  }

  if (repoArgs.length > 0 || registryArg) {
    const repos = [];
    for (const rPath of repoArgs) {
      const resolved = path.resolve(rPath);
      repos.push({ name: path.basename(resolved), path: resolved });
    }
    if (registryArg) {
      const regPath = path.resolve(registryArg.slice('--registry='.length));
      const rootPaths = reposRoots.map((r) => path.resolve(r));
      repos.push(...loadGatedReposFromRegistry(regPath, { reposRoots: rootPaths }));
    }
    results.push(...evaluateRepoAgentChecks({ repos }));
    if (!reportUrl) {
      reportUrl = registryArg ? path.resolve(registryArg.slice('--registry='.length)) : repos[0]?.path || null;
    }
  }

  const failed = results.filter((r) => r.status !== 'unchecked' && !r.pass).length;
  if (jsonOutput) {
    console.log(
      JSON.stringify(
        buildGateReport({
          layer: '3-agent-first',
          url: reportUrl,
          target,
          checks: results,
        }),
        null,
        2,
      ),
    );
  } else {
    printHumanChecks(`Layer 3 (3-agent-first) check for ${reportUrl} [target=${target}]`, results);
  }
  process.exit(failed > 0 ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
