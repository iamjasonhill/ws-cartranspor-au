#!/usr/bin/env node
/**
 * Layer 3 (Agent-First) runnable check against a live URL.
 * Usage: node 3-agent-first/check-agent-first.mjs --url=https://beauy.com.au [--target=astro-fleet|directories|laravel-api]
 */

import { pathToFileURL } from 'node:url';

const VALID_TARGETS = new Set(['astro-fleet', 'directories', 'laravel-api']);

const AI_SEARCH_BOTS = [
  'OAI-SearchBot',
  'ChatGPT-User',
  'Claude-SearchBot',
  'Claude-User',
  'PerplexityBot',
  'Perplexity-User',
];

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

function findBlockedAiSearchBots(robotsText) {
  const lines = robotsText.split(/\r?\n/);
  const groups = [];
  let current = null;

  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const field = line.slice(0, colonIdx).trim().toLowerCase();
    const value = line.slice(colonIdx + 1).trim();

    if (field === 'user-agent') {
      if (!current || current.hasDirectives) {
        current = { agents: [], disallows: [], hasDirectives: false };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
    } else if (current) {
      current.hasDirectives = true;
      if (field === 'disallow') {
        current.disallows.push(value);
      }
    }
  }

  const blocked = [];
  for (const bot of AI_SEARCH_BOTS) {
    const botLower = bot.toLowerCase();
    const isBlocked = groups.some(
      (g) => g.agents.includes(botLower) && g.disallows.includes('/'),
    );
    if (isBlocked) {
      blocked.push(bot);
    }
  }
  return blocked;
}

function checkContentSignal(robotsText) {
  const lines = robotsText.split(/\r?\n/);
  const signalLines = [];
  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (/^content-signal\s*:/i.test(line)) {
      signalLines.push(line.replace(/^content-signal\s*:/i, '').trim().toLowerCase());
    }
  }
  if (signalLines.length === 0) {
    return { pass: false, detail: 'Missing Content-Signal directive in /robots.txt' };
  }
  const combined = signalLines.join(', ');
  const hasSearchYes = /\bsearch\s*=\s*yes\b/.test(combined);
  const hasAiInputYes = /\bai-input\s*=\s*yes\b/.test(combined);
  if (hasSearchYes && hasAiInputYes) {
    return { pass: true, detail: `Content-Signal OK (${combined})` };
  }
  const missing = [];
  if (!hasSearchYes) missing.push('search=yes');
  if (!hasAiInputYes) missing.push('ai-input=yes');
  return {
    pass: false,
    detail: `Content-Signal missing ${missing.join(', ')} (found: "${combined}")`,
  };
}

/**
 * Pure evaluator for Layer 3 (3-agent-first) checks.
 * Each response input is { status, ok, headers, text }.
 * Exported for unit testing without network calls.
 */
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

  // AGENT-01: /llms.txt present (astro-fleet, directories)
  if (isPublicSite) {
    const llmsText = llms?.ok ? (llms.text || '').trim() : '';
    const llmsCt = getHeader(llms?.headers, 'content-type').toLowerCase();
    const ctOk = !llmsCt || llmsCt.includes('text/plain') || llmsCt.includes('text/markdown');
    const llmsOk = Boolean(llms?.ok) && llmsText.length > 20 && !/^<!doctype/i.test(llmsText) && ctOk;
    results.push({
      id: 'AGENT-01',
      pass: llmsOk,
      detail: llmsOk
        ? `/llms.txt HTTP ${llms.status} (${llmsText.length} chars${llmsCt ? `, ${llmsCt}` : ''})`
        : `/llms.txt missing or invalid (HTTP ${llms?.status ?? 'n/a'}, ${llmsText.length} chars${llmsCt ? `, content-type=${llmsCt}` : ''})`,
    });
  }

  // AGENT-02: valid JSON-LD on / (astro-fleet, directories)
  const html = homepage?.ok ? (homepage.text || '') : '';
  if (isPublicSite) {
    const ldBlocks = [...html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
    let validJsonLd = 0;
    for (const b of ldBlocks) {
      try {
        JSON.parse(b[1]);
        validJsonLd++;
      } catch {
        // invalid JSON-LD
      }
    }
    results.push({
      id: 'AGENT-02',
      pass: validJsonLd > 0 && validJsonLd === ldBlocks.length,
      detail: `${validJsonLd}/${ldBlocks.length} valid JSON-LD blocks on /`,
    });
  }

  // AGENT-03: /robots.txt reachable, Sitemap: (public sites), AI search bots not Disallow: / (all targets)
  const robotsText = robots?.ok ? (robots.text || '') : '';
  const hasSitemap = /^sitemap:\s*https?:\/\//im.test(robotsText);
  const blockedBots = robots?.ok ? findBlockedAiSearchBots(robotsText) : [];
  const robotsIssues = [];
  if (!robots?.ok) {
    robotsIssues.push(`/robots.txt HTTP ${robots?.status ?? 'n/a'}`);
  } else {
    if (isPublicSite && !hasSitemap) {
      robotsIssues.push('no Sitemap directive');
    }
    if (blockedBots.length > 0) {
      robotsIssues.push(`AI search bots disallowed: ${blockedBots.join(', ')}`);
    }
  }
  results.push({
    id: 'AGENT-03',
    pass: robotsIssues.length === 0,
    detail: robotsIssues.length === 0
      ? `/robots.txt HTTP ${robots.status}${isPublicSite ? ' with Sitemap directive' : ''} and AI search bots allowed`
      : robotsIssues.join('; '),
  });

  // AGENT-04: static HTML text > 500 chars (astro-fleet, directories)
  if (isPublicSite) {
    const bodyText = html.replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    results.push({
      id: 'AGENT-04',
      pass: bodyText.length > 500,
      detail: `Static HTML body text length=${bodyText.length} chars (target >500)`,
    });
  }

  // AGENT-06: Accept: text/markdown negotiation (astro-fleet, directories)
  if (isPublicSite) {
    const mdCt = getHeader(markdown?.headers, 'content-type').toLowerCase();
    const mdVary = getHeader(markdown?.headers, 'vary').toLowerCase();
    const varyHasAccept = mdVary.split(',').map((s) => s.trim()).includes('accept');
    const mdOk = Boolean(markdown?.ok) && mdCt.includes('text/markdown') && varyHasAccept;
    const mdIssues = [];
    if (!markdown?.ok) mdIssues.push(`HTTP ${markdown?.status ?? 'n/a'}`);
    if (!mdCt.includes('text/markdown')) mdIssues.push(`content-type="${mdCt || '(missing)'}"`);
    if (!varyHasAccept) mdIssues.push(`vary="${mdVary || '(missing)'}" (expected Accept)`);
    results.push({
      id: 'AGENT-06',
      pass: mdOk,
      detail: mdOk
        ? `Markdown negotiation OK (${mdCt}, Vary: ${mdVary})`
        : `Markdown negotiation failed: ${mdIssues.join('; ')}`,
    });
  }

  // AGENT-08: /.well-known/api-catalog RFC 9727 / RFC 9264 Linkset JSON (all targets)
  {
    const catCt = getHeader(apiCatalog?.headers, 'content-type').toLowerCase();
    const ctOk = catCt.includes('application/linkset+json') || catCt.includes('application/json');
    let linksetCount = 0;
    let jsonError = null;
    if (apiCatalog?.ok) {
      try {
        const parsed = JSON.parse(apiCatalog.text || '');
        if (parsed && Array.isArray(parsed.linkset)) {
          linksetCount = parsed.linkset.length;
        }
      } catch (err) {
        jsonError = err.message;
      }
    }
    const catIssues = [];
    if (!apiCatalog?.ok) catIssues.push(`HTTP ${apiCatalog?.status ?? 'n/a'}`);
    if (!ctOk) catIssues.push(`content-type="${catCt || '(missing)'}"`);
    if (jsonError) catIssues.push(`invalid JSON (${jsonError})`);
    else if (apiCatalog?.ok && linksetCount === 0) catIssues.push('missing or empty "linkset" array');
    results.push({
      id: 'AGENT-08',
      pass: catIssues.length === 0,
      detail: catIssues.length === 0
        ? `/.well-known/api-catalog OK (${linksetCount} linkset entries, ${catCt})`
        : `/.well-known/api-catalog failed: ${catIssues.join('; ')}`,
    });
  }

  // AGENT-09: Cloudflare Content-Signal in /robots.txt (astro-fleet, directories)
  if (isPublicSite) {
    const signalResult = robots?.ok
      ? checkContentSignal(robotsText)
      : { pass: false, detail: `Cannot check Content-Signal (/robots.txt HTTP ${robots?.status ?? 'n/a'})` };
    results.push({
      id: 'AGENT-09',
      pass: signalResult.pass,
      detail: signalResult.detail,
    });
  }

  return results;
}

async function fetchText(url, init) {
  const res = await fetch(url, { redirect: 'follow', ...init });
  const text = await res.text();
  return { status: res.status, ok: res.ok, headers: res.headers, text };
}

async function main() {
  const urlArg = process.argv.find((a) => a.startsWith('--url='));
  if (!urlArg) {
    console.error('Usage: node 3-agent-first/check-agent-first.mjs --url=<https://example.com> [--target=astro-fleet|directories|laravel-api]');
    process.exit(2);
  }

  const targetArg = process.argv.find((a) => a.startsWith('--target='));
  const target = targetArg ? targetArg.slice('--target='.length) : 'astro-fleet';
  if (!VALID_TARGETS.has(target)) {
    console.error(`Invalid --target="${target}". Expected one of: ${[...VALID_TARGETS].join(', ')}`);
    process.exit(2);
  }

  const baseUrl = urlArg.slice('--url='.length).replace(/\/+$/, '');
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

  const results = evaluateAgentChecks({
    llms,
    homepage,
    robots,
    markdown,
    apiCatalog,
    target,
  });

  console.log(`Layer 3 (3-agent-first) check for ${baseUrl}/ [target=${target}]`);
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
