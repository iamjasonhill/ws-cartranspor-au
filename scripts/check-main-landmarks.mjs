#!/usr/bin/env node

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MAIN_LANDMARK_GUARD_VERSION = 'main-landmark-guard.v1';
const NON_CONTENT_ELEMENTS = new Set(['script', 'style', 'template', 'noscript']);
const VOID_ELEMENTS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

function attributeValue(tag, name) {
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = tag.match(
    new RegExp(`(?:^|\\s)${escapedName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i')
  );
  return match ? (match[1] ?? match[2] ?? match[3] ?? '') : null;
}

export function inspectMainLandmarks(html) {
  const tokens = String(html || '').match(/<!--[\s\S]*?-->|<![^>]*>|<\/?[a-z][^>]*>|[^<]+/gi) ?? [];
  const rawStack = [];
  let mainDepth = 0;
  let mainCount = 0;
  let nestedMainCount = 0;
  let mainContentIdCount = 0;

  for (const token of tokens) {
    if (!token.startsWith('<') || /^<!--|^<!doctype/i.test(token)) {
      continue;
    }

    const closing = token.match(/^<\/\s*([a-z][\w:-]*)/i);
    if (closing) {
      const name = closing[1].toLowerCase();
      const idx = rawStack.lastIndexOf(name);
      if (idx >= 0) {
        const popped = rawStack.splice(idx);
        if (!NON_CONTENT_ELEMENTS.has(name)) {
          for (const tag of popped) {
            if (tag === 'main') {
              mainDepth = Math.max(0, mainDepth - 1);
            }
          }
        }
      }
      continue;
    }

    const opening = token.match(/^<\s*([a-z][\w:-]*)/i);
    if (!opening) {
      continue;
    }

    const name = opening[1].toLowerCase();
    const inNonContent = rawStack.some((tag) => NON_CONTENT_ELEMENTS.has(tag));
    const selfClosing = VOID_ELEMENTS.has(name) || token.endsWith('/>');

    if (!inNonContent) {
      const id = attributeValue(token, 'id');
      if (id === 'main-content') {
        mainContentIdCount += 1;
      }

      if (name === 'main') {
        mainCount += 1;
        if (mainDepth > 0) {
          nestedMainCount += 1;
        }
        if (!selfClosing) {
          mainDepth += 1;
        }
      }
    }

    if (!selfClosing) {
      rawStack.push(name);
    }
  }

  const failures = [];
  if (nestedMainCount > 0) {
    failures.push(`found ${nestedMainCount} nested <main> element(s)`);
  }
  if (mainCount !== 1) {
    failures.push(`expected exactly 1 <main> landmark; found ${mainCount}`);
  }
  if (mainContentIdCount > 1) {
    failures.push(`duplicate id="main-content" found (${mainContentIdCount} occurrences)`);
  }

  return {
    mainCount,
    nestedMainCount,
    mainContentIdCount,
    failures,
  };
}

export function collectHtmlFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectHtmlFiles(target));
    } else if (entry.isFile() && entry.name.endsWith('.html')) {
      files.push(target);
    }
  }
  return files.sort();
}

export function checkDistMainLandmarks(distDirectory) {
  const files = collectHtmlFiles(distDirectory);
  const failures = [];

  for (const file of files) {
    const relativePath = path.relative(distDirectory, file).split(path.sep).join('/');
    const result = inspectMainLandmarks(readFileSync(file, 'utf8'));
    for (const failure of result.failures) {
      failures.push(`${relativePath}: ${failure}`);
    }
  }

  if (files.length === 0) {
    failures.push('no built HTML pages were found in dist/');
  }

  return { checked: files.length, failures };
}

function run() {
  const distDirectory = path.resolve(process.cwd(), 'dist');
  if (!existsSync(distDirectory)) {
    console.error(
      `${MAIN_LANDMARK_GUARD_VERSION} failed: dist does not exist. Run the site build first.`
    );
    process.exit(1);
  }

  const result = checkDistMainLandmarks(distDirectory);
  if (result.failures.length > 0) {
    console.error(`${MAIN_LANDMARK_GUARD_VERSION} failed:`);
    for (const failure of result.failures) {
      console.error(`- ${failure}`);
    }
    process.exit(1);
  }

  console.log(`${MAIN_LANDMARK_GUARD_VERSION} passed: ${result.checked} HTML page(s) checked.`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  run();
}
