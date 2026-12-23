import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function sha256File(filePath) {
  const bytes = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function readJsonFile(filePath, label) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Standards loader: missing ${label} at ${filePath}`);
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    throw new Error(`Standards loader: invalid JSON in ${label} (${filePath}): ${err.message}`);
  }
}

/**
 * Loads and verifies the pinned iamjasonhill/standards Layers 2 (2-pages) and 3 (3-agent-first).
 * Verifies agreement between standards.pin.json and package.json#standards, plus
 * SHA-256 digests when reading from the vendored directory.
 */
export function loadPinnedStandards({ rootDir = process.cwd(), standardsDir } = {}) {
  const pinPath = path.join(rootDir, 'standards.pin.json');
  const pkgPath = path.join(rootDir, 'package.json');

  const pin = readJsonFile(pinPath, 'standards.pin.json');
  const pkg = readJsonFile(pkgPath, 'package.json');

  if (!pkg.standards || typeof pkg.standards !== 'object') {
    throw new Error('Standards loader: package.json is missing the "standards" pin block');
  }
  if (pkg.standards.repo !== pin.repoSlug) {
    throw new Error(
      `Standards loader: repo mismatch (package.json="${pkg.standards.repo}" vs standards.pin.json="${pin.repoSlug}")`
    );
  }
  if (pkg.standards.version !== pin.version) {
    throw new Error(
      `Standards loader: version mismatch (package.json="${pkg.standards.version}" vs standards.pin.json="${pin.version}")`
    );
  }
  if (pkg.standards.commit !== pin.commit) {
    throw new Error(
      `Standards loader: commit mismatch (package.json="${pkg.standards.commit}" vs standards.pin.json="${pin.commit}")`
    );
  }
  if (pin.target && pkg.standards.target && pkg.standards.target !== pin.target) {
    throw new Error(
      `Standards loader: target mismatch (package.json="${pkg.standards.target}" vs standards.pin.json="${pin.target}")`
    );
  }

  const vendoredDir = path.resolve(rootDir, pin.vendoredDir);
  const envDir = process.env.STANDARDS_REPO_DIR;
  const resolvedDir = standardsDir
    ? path.resolve(standardsDir)
    : envDir
      ? path.resolve(envDir)
      : vendoredDir;

  const sourceMode = standardsDir ? 'explicit-dir' : envDir ? 'env-STANDARDS_REPO_DIR' : 'vendored';

  if (!fs.existsSync(resolvedDir)) {
    throw new Error(`Standards loader: standards directory not found at ${resolvedDir}`);
  }

  if (sourceMode === 'vendored') {
    if (!Array.isArray(pin.files) || pin.files.length === 0) {
      throw new Error('Standards loader: standards.pin.json must declare vendored files + sha256');
    }
    for (const entry of pin.files) {
      const target = path.join(resolvedDir, entry.path);
      if (!fs.existsSync(target)) {
        throw new Error(`Standards loader: missing vendored file ${entry.path} at ${target}`);
      }
      const actual = sha256File(target);
      if (actual !== entry.sha256) {
        throw new Error(
          `Standards loader: SHA-256 mismatch for ${entry.path} (expected ${entry.sha256}, got ${actual}). Do not edit standards/pinned/ directly.`
        );
      }
    }
  }

  const versionPath = path.join(resolvedDir, 'VERSION');
  const pageRegisterPath = path.join(resolvedDir, '2-pages', 'register.json');
  const pageCheckPath = path.join(resolvedDir, '2-pages', 'check-pages.mjs');
  const siteCrawlCheckPath = path.join(resolvedDir, '2-pages', 'check-site-crawl.mjs');
  const buildHygieneCheckPath = path.join(resolvedDir, '2-pages', 'check-build-hygiene.mjs');
  const agentRegisterPath = path.join(resolvedDir, '3-agent-first', 'register.json');
  const agentCheckPath = path.join(resolvedDir, '3-agent-first', 'check-agent-first.mjs');

  if (!fs.existsSync(versionPath)) {
    throw new Error(`Standards loader: missing VERSION at ${versionPath}`);
  }
  const versionText = fs.readFileSync(versionPath, 'utf8').trim();
  if (versionText !== pin.version) {
    throw new Error(
      `Standards loader: VERSION file "${versionText}" does not match pinned "${pin.version}"`
    );
  }

  const pageRegister = readJsonFile(pageRegisterPath, '2-pages/register.json');
  const agentRegister = readJsonFile(agentRegisterPath, '3-agent-first/register.json');

  if (pageRegister.layer !== '2-pages' || pageRegister.version !== pin.version) {
    throw new Error(
      `Standards loader: invalid 2-pages/register.json (layer=${pageRegister.layer}, version=${pageRegister.version})`
    );
  }
  if (agentRegister.layer !== '3-agent-first' || agentRegister.version !== pin.version) {
    throw new Error(
      `Standards loader: invalid 3-agent-first/register.json (layer=${agentRegister.layer}, version=${agentRegister.version})`
    );
  }

  for (const p of [pageCheckPath, siteCrawlCheckPath, buildHygieneCheckPath, agentCheckPath]) {
    if (!fs.existsSync(p)) {
      throw new Error(`Standards loader: missing evaluator script at ${p}`);
    }
  }

  return {
    pin,
    pageRegister,
    agentRegister,
    pageCheckPath,
    siteCrawlCheckPath,
    buildHygieneCheckPath,
    agentCheckPath,
    standardsDir: resolvedDir,
    sourceMode,
  };
}
