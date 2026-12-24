// Runs a pinned gitleaks release so the only thing a developer needs installed is Node.
// On first use it downloads the binary into .tools/ and checks its SHA-256 against the
// release's checksum file. All arguments are passed straight to gitleaks:
//
//   node scripts/gitleaks.mjs git --pre-commit --staged --redact   (pre-commit hook)
//   node scripts/gitleaks.mjs git --redact                         (full history, CI)
//
// Exit codes: gitleaks returns 1 when it finds a leak; this script returns 2 when it
// cannot download or run gitleaks. Both block a commit.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION = '8.30.1';
const RELEASE_URL = `https://github.com/gitleaks/gitleaks/releases/download/v${VERSION}`;

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const toolDir = path.join(repoRoot, '.tools', `gitleaks-${VERSION}`);
const isWindows = process.platform === 'win32';
const binaryPath = path.join(toolDir, isWindows ? 'gitleaks.exe' : 'gitleaks');

function fail(message) {
  console.error(`[gitleaks] ${message}`);
  process.exit(2);
}

function assetName() {
  const os = { win32: 'windows', darwin: 'darwin', linux: 'linux' }[process.platform];
  const arch = { x64: 'x64', arm64: 'arm64' }[process.arch];
  if (!os || !arch) fail(`no gitleaks ${VERSION} build for ${process.platform}/${process.arch}`);
  return `gitleaks_${VERSION}_${os}_${arch}.${isWindows ? 'zip' : 'tar.gz'}`;
}

async function download(url) {
  let response;
  try {
    response = await fetch(url);
  } catch (error) {
    fail(
      `could not download ${url} (${error.cause?.code ?? error.message}). ` +
        'Secrets cannot be checked, so this is treated as a failure. Check the network and retry.',
    );
  }
  if (!response.ok) fail(`download failed: ${url} returned HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

async function install() {
  const asset = assetName();
  console.error(`[gitleaks] first use: downloading gitleaks ${VERSION} (${asset})`);
  const [archive, checksums] = await Promise.all([
    download(`${RELEASE_URL}/${asset}`),
    download(`${RELEASE_URL}/gitleaks_${VERSION}_checksums.txt`),
  ]);

  const expected = checksums
    .toString('utf8')
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .find(([, name]) => name === asset)?.[0];
  if (!expected) fail(`${asset} is missing from the release checksum file`);
  const actual = createHash('sha256').update(archive).digest('hex');
  if (actual !== expected) fail(`checksum mismatch for ${asset}: expected ${expected}, got ${actual}`);

  mkdirSync(toolDir, { recursive: true });
  const archivePath = path.join(toolDir, asset);
  writeFileSync(archivePath, archive);
  // Windows 10+ ships bsdtar as System32\tar.exe, which also reads .zip files. Use its full
  // path so a GNU tar earlier on PATH (for example from Git Bash) is not picked instead.
  const tar = isWindows ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  const extracted = spawnSync(tar, ['-xf', archivePath, '-C', toolDir], { stdio: 'inherit' });
  rmSync(archivePath, { force: true });
  if (extracted.status !== 0 || !existsSync(binaryPath)) fail(`could not extract ${asset} with ${tar}`);
  if (!isWindows) chmodSync(binaryPath, 0o755);
  console.error(`[gitleaks] installed ${path.relative(repoRoot, binaryPath)} (sha256 verified)`);
}

if (!existsSync(binaryPath)) await install();

const result = spawnSync(binaryPath, process.argv.slice(2), { stdio: 'inherit', cwd: repoRoot });
if (result.error) fail(`could not run ${binaryPath}: ${result.error.message}`);
process.exit(result.status ?? 1);
