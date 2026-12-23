const fs = require('fs');
const path = require('path');

const rootDir = path.join(__dirname, '..');

function readChangelogVersion() {
  const changelogPath = path.join(rootDir, 'src/data/changelog.ts');
  const content = fs.readFileSync(changelogPath, 'utf8');
  const match = content.match(/\bversion\s*:\s*['"](\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)['"]/);
  if (!match) {
    throw new Error('[Version Sync] Could not find a valid semver version in src/data/changelog.ts');
  }
  const version = match[1];
  if (version === '0.0.0') {
    throw new Error('[Version Sync] Refusing to use placeholder version 0.0.0');
  }
  return version;
}

function syncJsonVersion(relPath, version) {
  const fullPath = path.join(rootDir, relPath);
  const raw = fs.readFileSync(fullPath, 'utf8');
  const parsed = JSON.parse(raw);
  if (parsed.version === version) return false;
  parsed.version = version;
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const trailingNewline = raw.endsWith('\n') ? eol : '';
  const updated = JSON.stringify(parsed, null, 2).replace(/\n/g, eol) + trailingNewline;
  fs.writeFileSync(fullPath, updated);
  return true;
}

function syncCargoVersion(relPath, version) {
  const fullPath = path.join(rootDir, relPath);
  const raw = fs.readFileSync(fullPath, 'utf8');
  const pattern = /^(\[package\][\s\S]*?\bversion\s*=\s*")[^"]*(")/m;
  if (!pattern.test(raw)) {
    throw new Error(`[Version Sync] Could not locate [package] version in ${relPath}`);
  }
  const updated = raw.replace(pattern, `$1${version}$2`);
  if (updated === raw) return false;
  fs.writeFileSync(fullPath, updated);
  return true;
}

const appVersion = readChangelogVersion();
const buildId = Date.now().toString();

const changed = [];
if (syncJsonVersion('package.json', appVersion)) changed.push('package.json');
if (syncJsonVersion('src-tauri/tauri.conf.json', appVersion)) changed.push('src-tauri/tauri.conf.json');
if (syncCargoVersion('src-tauri/Cargo.toml', appVersion)) changed.push('src-tauri/Cargo.toml');

const publicDir = path.join(rootDir, 'public');
if (!fs.existsSync(publicDir)) fs.mkdirSync(publicDir);
fs.writeFileSync(
  path.join(publicDir, 'version.json'),
  JSON.stringify({ version: buildId, appVersion }, null, 2)
);

const versionTsContent = `// This file is auto-generated during build. Do not edit manually.\nexport const APP_BUILD_ID = '${buildId}';\nexport const APP_VERSION = '${appVersion}';\n`;
fs.writeFileSync(path.join(rootDir, 'src/version.ts'), versionTsContent);

const syncNote = changed.length > 0 ? ` (synced: ${changed.join(', ')})` : '';
console.log(`[Version Sync] Version: ${appVersion}, Build ID: ${buildId}${syncNote}`);
