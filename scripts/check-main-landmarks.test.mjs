import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { checkDistMainLandmarks, inspectMainLandmarks } from './check-main-landmarks.mjs';

test('inspectMainLandmarks passes for a single top-level <main> and ignores scripts/comments', () => {
  const html = `<!doctype html>
    <html lang="en-AU">
      <head>
        <script>const example = '<main id="main-content"><main></main></main>';</script>
      </head>
      <body>
        <!-- <main>commented out</main> -->
        <main id="main-content">
          <div><h1>Hello</h1></div>
        </main>
      </body>
    </html>`;
  const result = inspectMainLandmarks(html);
  assert.deepEqual(result.failures, []);
  assert.equal(result.mainCount, 1);
  assert.equal(result.nestedMainCount, 0);
  assert.equal(result.mainContentIdCount, 1);
});

test('inspectMainLandmarks flags nested <main>, multiple <main>, zero <main>, and duplicate id="main-content"', () => {
  const nested = inspectMainLandmarks(
    '<body><main id="main-content"><main id="main-content"><p>Hi</p></main></main></body>'
  );
  assert.equal(nested.nestedMainCount, 1);
  assert.equal(nested.mainCount, 2);
  assert.equal(nested.mainContentIdCount, 2);
  assert.ok(nested.failures.some((f) => f.includes('nested <main>')));
  assert.ok(nested.failures.some((f) => f.includes('expected exactly 1 <main>')));
  assert.ok(nested.failures.some((f) => f.includes('duplicate id="main-content"')));

  const missing = inspectMainLandmarks('<body><div><h1>No main</h1></div></body>');
  assert.equal(missing.mainCount, 0);
  assert.ok(missing.failures.some((f) => f.includes('expected exactly 1 <main>')));
});

test('source pages using Layout.astro do not wrap content in a second <main>', () => {
  const pagesDir = path.resolve(process.cwd(), 'src', 'pages');
  const layoutUsers = [
    'terms.astro',
    'privacy.astro',
    'blog.astro',
    'contact.astro',
    '[...slug].astro',
    'services/index.astro',
    'about.astro',
    'index.astro',
    'sitemap.astro',
    'services/[...slug].astro',
  ];
  for (const rel of layoutUsers) {
    const source = readFileSync(path.join(pagesDir, rel), 'utf8');
    assert.doesNotMatch(source, /<main\b/i, `src/pages/${rel} must not emit a nested <main>`);
  }
});

test('built dist/ HTML pages contain exactly one non-nested <main> landmark', (t) => {
  const distDir = path.resolve(process.cwd(), 'dist');
  if (!existsSync(distDir)) {
    t.skip('dist/ not built yet; run npm run build first');
    return;
  }
  const result = checkDistMainLandmarks(distDir);
  assert.deepEqual(result.failures, [], result.failures.join('\n'));
  assert.ok(result.checked > 0);
});
