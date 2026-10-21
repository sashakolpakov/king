// Download only exact, checksum-pinned upstream release archives. No system
// installation or compilation occurs here. --offline verifies local archives.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const lock = require('./lock.json');

const root = path.resolve(__dirname, '..', '..');
const downloadDirectory = path.join(root, '.kingrt', 'downloads');
const buildRoot = path.join(root, '.kingrt', 'build', 'php', `${process.platform}-${process.arch}`);
const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
async function download(source, offline = false) {
  fs.mkdirSync(downloadDirectory, { recursive: true });
  const file = path.join(downloadDirectory, source.file);
  if (!fs.existsSync(file)) {
    if (offline) throw new Error(`Pinned source archive is missing: ${file}`);
    const temporary = `${file}.download`;
    const response = await fetch(source.url);
    if (!response.ok || !response.body) throw new Error(`Source download failed (${response.status}): ${source.url}`);
    await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(temporary));
    if (hash(temporary) !== source.sha256) throw new Error(`Pinned checksum mismatch: ${source.file}`);
    fs.renameSync(temporary, file);
  }
  if (hash(file) !== source.sha256) throw new Error(`Pinned checksum mismatch: ${source.file}`);
  return file;
}
function tar(args) {
  const result = spawnSync('tar', args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr || 'Cannot inspect/extract the pinned archive.');
  return result.stdout;
}
function extract(source, archive, name) {
  const directory = path.join(buildRoot, `${name}-source`);
  const marker = path.join(directory, '.kingrt-source.json');
  if (fs.existsSync(marker)) {
    if (JSON.parse(fs.readFileSync(marker)).sha256 !== source.sha256) throw new Error(`Build directory belongs to a different pinned source: ${directory}`);
    return directory;
  }
  if (fs.existsSync(directory)) throw new Error(`Unverified build source directory exists: ${directory}`);
  const entries = tar(['-tf', archive]).split('\n').filter(Boolean);
  if (!entries.length || entries.some(entry => !entry.startsWith(`${source.directory}/`) || entry.split('/').includes('..') || path.isAbsolute(entry))) throw new Error(`Unexpected archive paths: ${source.file}`);
  fs.mkdirSync(buildRoot, { recursive: true });
  const temporary = fs.mkdtempSync(path.join(buildRoot, `${name}-extract-`));
  try {
    tar(['-xf', archive, '-C', temporary, '--strip-components=1']);
    if (!fs.existsSync(path.join(temporary, source.license))) throw new Error(`Source license is missing: ${source.file}`);
    fs.writeFileSync(path.join(temporary, '.kingrt-source.json'), JSON.stringify(source, null, 2) + '\n');
    fs.renameSync(temporary, directory);
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
  return directory;
}
async function prepare({ offline = false, extraction = false, windows = false } = {}) {
  const sources = windows ? { windows: lock.windows } : lock.sources;
  const result = {};
  for (const [name, source] of Object.entries(sources)) {
    const archive = await download(source, offline);
    result[name] = { archive, sha256: source.sha256, version: source.version };
    if (extraction && !windows) result[name].directory = extract(source, archive, name);
    console.log(`Verified pinned ${name} ${source.version}: ${source.sha256}`);
  }
  fs.mkdirSync(buildRoot, { recursive: true });
  fs.writeFileSync(path.join(buildRoot, 'prepared.json'), JSON.stringify({ at: new Date().toISOString(), platform: process.platform, arch: process.arch, sources: result }, null, 2) + '\n');
  return result;
}
module.exports = { prepare, lock, root, buildRoot, downloadDirectory };
if (require.main === module) prepare({ offline: process.argv.includes('--offline'), extraction: process.argv.includes('--extract'), windows: process.argv.includes('--windows') }).catch(error => { console.error(error); process.exitCode = 1; });
