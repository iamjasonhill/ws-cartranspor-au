#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { loadPinnedStandards } from './lib/standards-loader.mjs';

const args = process.argv.slice(2);
const verifyFlag = args.includes('--verify');
const remoteFlag = args.includes('--remote');

if (!verifyFlag) {
  console.error('Usage: node scripts/sync-standards.mjs --verify [--remote]');
  process.exit(2);
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function fetchUpstreamBytes(repoSlug, commit, filePath) {
  const raw = execFileSync(
    'gh',
    ['api', `repos/${repoSlug}/contents/${filePath}?ref=${commit}`, '--jq', '.content'],
    { encoding: 'utf8' }
  );
  return Buffer.from(raw, 'base64');
}

function main() {
  const rootDir = process.cwd();
  const { pin, pageRegister, agentRegister, sourceMode, standardsDir } = loadPinnedStandards({
    rootDir,
  });

  if (remoteFlag) {
    for (const entry of pin.files) {
      const upstreamBytes = fetchUpstreamBytes(pin.repoSlug, pin.commit, entry.path);
      const upstreamHash = sha256Buffer(upstreamBytes);
      if (upstreamHash !== entry.sha256) {
        console.error(
          `[standards:verify] REMOTE MISMATCH for ${entry.path} at ${pin.repoSlug}@${pin.commit}: upstream=${upstreamHash}, pinned=${entry.sha256}`
        );
        process.exit(1);
      }
    }
    console.log(
      `[standards:verify] Remote byte-for-byte check OK: ${pin.repoSlug}@${pin.commit.slice(0, 7)} (${pin.files.length} files)`
    );
  }

  const relDir = path.relative(rootDir, standardsDir) || '.';
  console.log(
    `[standards:verify] OK — ${pin.repoSlug} v${pin.version} (${pin.commit.slice(0, 7)}) | layers=2-pages(${pageRegister.checks.length})+3-agent-first(${agentRegister.checks.length}) | source=${sourceMode} (${relDir}) | sha256 verified (${pin.files.length} files)`
  );
}

try {
  main();
} catch (err) {
  console.error(`[standards:verify] FAILED: ${err.message}`);
  process.exit(1);
}
