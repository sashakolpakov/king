// Inspect packaged content without launching an application on the wrong OS.
const asar = require('@electron/asar');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { inspectRuntime } = require('./runtime.cjs');

const root = path.resolve(__dirname, '..');
const outputDir = path.resolve(root, process.env.KINGRT_AUDIT_DIR || 'dist');
const reportDir = process.env.KINGRT_AUDIT_DIR ? outputDir : path.join(root, 'test-results');
const sourceMetadata = JSON.parse(fs.readFileSync(path.join(root, 'package.json')));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
function sourceFiles(directory) {
  return fs.readdirSync(path.join(root, directory), { withFileTypes: true }).filter(entry => !entry.name.startsWith('.')).flatMap(entry => {
    const name = `${directory}/${entry.name}`;
    return entry.isDirectory() ? sourceFiles(name) : [name];
  });
}
const phpResourceFiles = sourceFiles('server/php').filter(file => file.endsWith('.php') || file.endsWith('/provenance.json') || file === 'server/php/README.md' || file.startsWith('server/php/native/'));
const phpResourceSet = new Set(phpResourceFiles);
const expected = [
  ...['server', 'src', 'public', 'shared'].flatMap(sourceFiles).filter(file => !phpResourceSet.has(file)),
  ...['main.cjs', 'preload.cjs', 'dashboard.html', 'dashboard.css', 'dashboard.js', 'runtime.cjs', 'runtime/lock.json'].map(file => `desktop/${file}`),
  ...sourceFiles('desktop/assets'), 'codecs/wlvc.js', 'codecs/wlvc.wasm', 'codecs/wlvc-build.json',
  'codecs/audio/king-audio.wasm', 'codecs/audio/king-audio-build.json',
  'codecs/iibin/iibin.wasm', 'codecs/iibin/iibin-build.json', 'LICENSE',
];
const git = fs.existsSync(path.join(root, '.kingrt', 'repository.git')) ? path.join(root, 'scripts', 'git') : 'git';
const revision = spawnSync(git, ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
const status = spawnSync(git, ['status', '--porcelain'], { cwd: root, encoding: 'utf8' });
if (revision.status !== 0 || status.status !== 0) throw new Error('Cannot record packaged source revision. Build from the complete source checkout.');
const source = {
  commit: revision.stdout.trim(),
  dirty: Boolean(status.stdout.trim()),
  status: status.stdout.trim().split('\n').filter(Boolean),
  files: Object.fromEntries([...expected, ...phpResourceFiles, 'package.json'].sort().map(file => [file, digest(fs.readFileSync(path.join(root, file)))])),
};
const candidates = [
  ['mac-arm64', 'mac-arm64/KingRT.app/Contents/Resources/app.asar'],
  ['mac-x64', 'mac/KingRT.app/Contents/Resources/app.asar'],
  ['windows-x64', 'win-unpacked/resources/app.asar'],
  ['windows-arm64', 'win-arm64-unpacked/resources/app.asar'],
  ['linux-x64', 'linux-unpacked/resources/app.asar'],
  ['linux-arm64', 'linux-arm64-unpacked/resources/app.asar'],
];
const packages = [];
for (const [platform, file] of candidates) {
  const absolute = path.join(outputDir, file);
  if (!fs.existsSync(absolute)) continue;
  const archive = path.relative(root, absolute).split(path.sep).join('/');
  const files = asar.listPackage(absolute);
  const missing = expected.filter(file => !files.includes(`/${file}`));
  const changed = expected.filter(file => !missing.includes(file) && digest(asar.extractFile(absolute, file)) !== digest(fs.readFileSync(path.join(root, file))));
  const forbidden = files.filter(file => /^\/(demo|extension|infra|documentation|test|\.kingrt|\.git)\//.test(file) || /\/(?:ca-key|key)\.pem$/.test(file));
  const metadata = JSON.parse(asar.extractFile(absolute, 'package.json'));
  const changedMetadata = ['name', 'productName', 'version', 'description', 'homepage', 'desktopName', 'main', 'dependencies']
    .filter(field => JSON.stringify(metadata[field]) !== JSON.stringify(sourceMetadata[field]));
  const dependencies = ['ws', 'selfsigned'].map(name => ({ name, included: files.includes(`/node_modules/${name}/package.json`) }));
  const resources = path.dirname(absolute);
  const runtimePlatform = platform.startsWith('mac-') ? 'darwin' : platform.startsWith('windows-') ? 'win32' : 'linux';
  const runtimeArch = platform.endsWith('arm64') ? 'arm64' : 'x64';
  let runtime;
  try {
    const inspected = inspectRuntime(path.join(resources, 'php-runtime'), { platform: runtimePlatform, arch: runtimeArch });
    const expectedPhp = phpResourceFiles;
    const changedPhp = expectedPhp.filter(file => {
      const extracted = path.join(resources, 'php-head', file.slice('server/php/'.length));
      return !fs.existsSync(extracted) || digest(fs.readFileSync(extracted)) !== digest(fs.readFileSync(path.join(root, file)));
    });
    runtime = { valid: changedPhp.length === 0, manifest: path.relative(root, path.join(resources, 'php-runtime', 'manifest.json')), files: inspected.manifest.files, phpVersion: inspected.manifest.php.version, kingSourceCommit: inspected.manifest.king.sourceCommit, changedPhp, inspectedPhpFiles: expectedPhp.length };
  } catch (error) { runtime = { valid: false, error: error.message }; }
  let signature;
  if (process.platform === 'darwin' && platform.startsWith('mac-')) {
    const appPath = path.resolve(path.dirname(absolute), '..', '..');
    const checked = spawnSync('codesign', ['--verify', '--deep', '--strict', appPath], { encoding: 'utf8' });
    signature = { verified: checked.status === 0, ...(checked.status === 0 ? {} : { error: checked.stderr.trim() }) };
  }
  const valid = !missing.length && !changed.length && !changedMetadata.length && !forbidden.length && dependencies.every(item => item.included) && metadata.main === 'desktop/main.cjs' && signature?.verified !== false && runtime.valid;
  packages.push({ platform, archive, valid, inspectedFiles: expected.length, missing, changed, changedMetadata, forbidden, dependencies, runtime, entry: metadata.main, ...(signature ? { signature } : {}) });
}
if (!packages.length) throw new Error(`No packaged applications found in ${outputDir}. Build an installer first.`);
const installers = fs.readdirSync(outputDir).filter(file => /\.(exe|dmg|zip|AppImage|deb)$/.test(file)).map(file => {
  const absolute = path.join(outputDir, file);
  const bytes = fs.readFileSync(absolute);
  return { file, bytes: bytes.length, sha256: digest(bytes) };
});
const proof = {
  checkedAt: new Date().toISOString(),
  source,
  packages,
  installers,
  limits: 'Archive content verification does not prove installation, OS trust or runtime behavior on another operating system.',
};
fs.mkdirSync(reportDir, { recursive: true });
fs.writeFileSync(path.join(reportDir, 'packaging-source-snapshot.json'), JSON.stringify(source, null, 2) + '\n');
fs.writeFileSync(path.join(reportDir, 'packaging-proof.json'), JSON.stringify(proof, null, 2) + '\n');
console.log(JSON.stringify(proof, null, 2));
if (packages.some(result => !result.valid)) process.exitCode = 1;
