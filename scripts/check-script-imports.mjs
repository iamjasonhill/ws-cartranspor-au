#!/usr/bin/env node
/**
 * Guard against undeclared bare package imports in scripts/ relative to
 * package.json dependencies and devDependencies (bossman-brain#194 / N-2027-0101-055).
 *
 * Usage:
 *   node scripts/check-script-imports.mjs
 */
import fs from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const SCRIPT_EXT_RE = /\.(?:mjs|cjs|js|mts|cts|ts)$/i;

/**
 * Strips // line comments and /* block comments, replaces single/double string
 * literals with placeholder tokens so fixture strings never trigger false
 * matches, skips template literal text, and extracts static import/export,
 * side-effect import, dynamic import(), and require() specifiers.
 */
export function extractModuleSpecifiers(source) {
  const src = String(source || '');
  const literals = [];
  let i = 0;
  let state = 'code'; // code | line_comment | block_comment | single | double | template
  let curStr = '';
  let codeBuf = '';
  const templateBraceDepths = [];

  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];

    if (state === 'code') {
      if (ch === '/' && next === '/') {
        codeBuf += '  ';
        i += 2;
        state = 'line_comment';
      } else if (ch === '/' && next === '*') {
        codeBuf += '  ';
        i += 2;
        state = 'block_comment';
      } else if (ch === "'" || ch === '"') {
        curStr = '';
        i += 1;
        state = ch === "'" ? 'single' : 'double';
      } else if (ch === '`') {
        codeBuf += ' ';
        i += 1;
        state = 'template';
      } else if (ch === '{' && templateBraceDepths.length > 0) {
        templateBraceDepths[templateBraceDepths.length - 1] += 1;
        codeBuf += ch;
        i += 1;
      } else if (ch === '}' && templateBraceDepths.length > 0) {
        const top = templateBraceDepths.length - 1;
        if (templateBraceDepths[top] === 0) {
          templateBraceDepths.pop();
          codeBuf += ' ';
          i += 1;
          state = 'template';
        } else {
          templateBraceDepths[top] -= 1;
          codeBuf += ch;
          i += 1;
        }
      } else {
        codeBuf += ch;
        i += 1;
      }
    } else if (state === 'line_comment') {
      if (ch === '\n') {
        codeBuf += '\n';
        state = 'code';
      } else {
        codeBuf += ' ';
      }
      i += 1;
    } else if (state === 'block_comment') {
      if (ch === '*' && next === '/') {
        codeBuf += '  ';
        i += 2;
        state = 'code';
      } else {
        codeBuf += ch === '\n' ? '\n' : ' ';
        i += 1;
      }
    } else if (state === 'single' || state === 'double') {
      const quote = state === 'single' ? "'" : '"';
      if (ch === '\\') {
        curStr += next || '';
        i += 2;
      } else if (ch === quote) {
        const idx = literals.length;
        literals.push(curStr);
        codeBuf += `"__STR_${idx}__"`;
        i += 1;
        state = 'code';
      } else {
        curStr += ch;
        i += 1;
      }
    } else if (state === 'template') {
      if (ch === '\\') {
        codeBuf += '  ';
        i += 2;
      } else if (ch === '$' && next === '{') {
        templateBraceDepths.push(0);
        codeBuf += '  ';
        i += 2;
        state = 'code';
      } else if (ch === '`') {
        codeBuf += ' ';
        i += 1;
        state = 'code';
      } else {
        codeBuf += ch === '\n' ? '\n' : ' ';
        i += 1;
      }
    }
  }

  const out = [];
  const patterns = [
    /(?:^|[;\n])\s*import\s+"__STR_(\d+)__"/g,
    /(?:^|[;\n])\s*import\s+(?!"__STR_)(?:[^;]*?\s+from\s+)"__STR_(\d+)__"/g,
    /(?:^|[;\n])\s*export\s+(?:\*|\{[^}]*\})\s+from\s+"__STR_(\d+)__"/g,
    /\bimport\s*\(\s*"__STR_(\d+)__"\s*\)/g,
    /\brequire\s*\(\s*"__STR_(\d+)__"\s*\)/g,
  ];
  for (const re of patterns) {
    for (const match of codeBuf.matchAll(re)) {
      const val = literals[Number.parseInt(match[1], 10)];
      if (val) out.push(val.trim());
    }
  }
  return out;
}

export function normalizePackageName(specifier) {
  if (
    !specifier ||
    specifier.startsWith('.') ||
    specifier.startsWith('/') ||
    /^(?:node:|file:|https?:|data:)/i.test(specifier) ||
    isBuiltin(specifier)
  ) {
    return null;
  }
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split('/')[0];
}

function walkScriptFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkScriptFiles(full, out);
    else if (SCRIPT_EXT_RE.test(entry.name)) out.push(full);
  }
  return out;
}

export function checkScriptImports({ rootDir = ROOT_DIR } = {}) {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const declared = new Set([
    ...Object.keys(pkg.dependencies || {}),
    ...Object.keys(pkg.devDependencies || {}),
  ]);
  const scriptsDir = path.join(rootDir, 'scripts');
  const files = fs.existsSync(scriptsDir) ? walkScriptFiles(scriptsDir).sort() : [];
  const undeclared = [];

  for (const file of files) {
    const rel = path.relative(rootDir, file);
    const source = fs.readFileSync(file, 'utf8');
    for (const spec of extractModuleSpecifiers(source)) {
      const pkgName = normalizePackageName(spec);
      if (pkgName && !declared.has(pkgName)) {
        undeclared.push({ file: rel, specifier: spec, packageName: pkgName });
      }
    }
  }

  return {
    filesScanned: files.length,
    declaredCount: declared.size,
    undeclared,
  };
}

function main() {
  const result = checkScriptImports({ rootDir: ROOT_DIR });
  if (result.undeclared.length > 0) {
    console.error(`FAIL: Found ${result.undeclared.length} undeclared import(s) in scripts/:`);
    for (const item of result.undeclared) {
      console.error(
        `  - ${item.file}: "${item.specifier}" (missing "${item.packageName}" in package.json)`
      );
    }
    process.exit(1);
  }
  console.log(
    `PASS: scripts/ import guard (${result.filesScanned} file(s), 0 undeclared imports across ${result.declaredCount} declared deps/devDeps).`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
