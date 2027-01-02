import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  checkScriptImports,
  extractModuleSpecifiers,
  normalizePackageName,
} from './check-script-imports.mjs';

test('extractModuleSpecifiers handles static, side-effect, re-export, dynamic, and require imports while ignoring comments and strings', () => {
  const sample = `
    // import fakeComment from 'comment-pkg';
    /* import fakeBlock from 'block-pkg'; */
    const snippet = "import fakeStr from 'string-pkg';";
    const tpl = \`import fakeTpl from 'template-pkg'; \${import('dyn-in-tpl')}\`;
    import fs from 'node:fs';
    import 'side-effect-pkg';
    import { a } from '@scope/pkg/subpath';
    export { b } from 'reexport-pkg';
    const c = await import('dynamic-pkg');
    const d = require('cjs-pkg');
  `;
  assert.deepEqual(extractModuleSpecifiers(sample), [
    'side-effect-pkg',
    'node:fs',
    '@scope/pkg/subpath',
    'reexport-pkg',
    'dyn-in-tpl',
    'dynamic-pkg',
    'cjs-pkg',
  ]);
});

test('normalizePackageName strips subpaths and ignores builtins, relative, and URL specifiers', () => {
  assert.equal(normalizePackageName('node:path'), null);
  assert.equal(normalizePackageName('fs'), null);
  assert.equal(normalizePackageName('./helper.mjs'), null);
  assert.equal(normalizePackageName('/abs/file.mjs'), null);
  assert.equal(normalizePackageName('https://example.com/mod.js'), null);
  assert.equal(normalizePackageName('data:text/javascript,export default 1'), null);
  assert.equal(normalizePackageName('@scope/name/subpath'), '@scope/name');
  assert.equal(normalizePackageName('chalk/source'), 'chalk');
});

test('checkScriptImports detects undeclared imports in a temp fixture and passes when declared', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'script-imports-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tmpDir, 'scripts'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpDir, 'scripts', 'sample.mjs'),
    `import ok from 'declared-pkg';\nimport miss1 from 'missing-pkg/sub';\nimport miss2 from '@acme/missing-lib/util';\n`
  );

  fs.writeFileSync(
    path.join(tmpDir, 'package.json'),
    JSON.stringify({ dependencies: { 'declared-pkg': '^1.0.0' }, devDependencies: {} })
  );
  const failed = checkScriptImports({ rootDir: tmpDir });
  assert.equal(failed.undeclared.length, 2);
  assert.deepEqual(
    failed.undeclared.map((entry) => entry.packageName),
    ['missing-pkg', '@acme/missing-lib']
  );

  fs.writeFileSync(
    path.join(tmpDir, 'package.json'),
    JSON.stringify({
      dependencies: { 'declared-pkg': '^1.0.0' },
      devDependencies: { 'missing-pkg': '^1.0.0', '@acme/missing-lib': '^1.0.0' },
    })
  );
  const passed = checkScriptImports({ rootDir: tmpDir });
  assert.equal(passed.undeclared.length, 0);
});

test('repository scripts/ have zero undeclared package imports', () => {
  const result = checkScriptImports();
  assert.ok(result.filesScanned > 0);
  assert.deepEqual(result.undeclared, []);
});
