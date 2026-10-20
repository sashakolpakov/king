// Inspect packaged content without launching an application on the wrong OS.
const asar = require('@electron/asar');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const sourceMetadata = JSON.parse(fs.readFileSync(path.join(root, 'package.json')));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
function sourceFiles(directory) {
  return fs.readdirSync(path.join(root, directory), { withFileTypes: true }).filter(entry => !entry.name.startsWith('.')).flatMap(entry => {
    const name = `${directory}/${entry.name}`;
    return entry.isDirectory() ? sourceFiles(name) : [name];
  });
}
const expected = [
  ...['server', 'src', 'public', 'shared'].flatMap(sourceFiles),
  ...['main.cjs', 'preload.cjs', 'dashboard.html', 'dashboard.css', 'dashboard.js'].map(file => `desktop/${file}`),
  ...sourceFiles('desktop/assets'), 'LICENSE',
];
const candidates = [
  ['mac-arm64', 'dist/mac-arm64/KingRT.app/Contents/Resources/app.asar'],
  ['mac-x64', 'dist/mac/KingRT.app/Contents/Resources/app.asar'],
  ['windows-x64', 'dist/win-unpacked/resources/app.asar'],
  ['windows-arm64', 'dist/win-arm64-unpacked/resources/app.asar'],
  ['linux-x64', 'dist/linux-unpacked/resources/app.asar'],
  ['linux-arm64', 'dist/linux-arm64-unpacked/resources/app.asar'],
];
const packages = [];
for (const [platform, archive] of candidates) {
  const absolute = path.join(root, archive);
  if (!fs.existsSync(absolute)) continue;
  const files = asar.listPackage(absolute);
  const missing = expected.filter(file => !files.includes(`/${file}`));
  const changed = expected.filter(file => !missing.includes(file) && digest(asar.extractFile(absolute, file)) !== digest(fs.readFileSync(path.join(root, file))));
  const forbidden = files.filter(file => /^\/(demo|extension|infra|documentation|test|\.kingrt|\.git)\//.test(file) || /\/(?:ca-key|key)\.pem$/.test(file));
  const metadata = JSON.parse(asar.extractFile(absolute, 'package.json'));
  const changedMetadata = ['name', 'productName', 'version', 'description', 'homepage', 'desktopName', 'main', 'dependencies']
    .filter(field => JSON.stringify(metadata[field]) !== JSON.stringify(sourceMetadata[field]));
  const dependencies = ['ws', 'selfsigned'].map(name => ({ name, included: files.includes(`/node_modules/${name}/package.json`) }));
  let signature;
  if (process.platform === 'darwin' && platform.startsWith('mac-')) {
    const appPath = path.resolve(path.dirname(absolute), '..', '..');
    const checked = spawnSync('codesign', ['--verify', '--deep', '--strict', appPath], { encoding: 'utf8' });
    signature = { verified: checked.status === 0, ...(checked.status === 0 ? {} : { error: checked.stderr.trim() }) };
  }
  const valid = !missing.length && !changed.length && !changedMetadata.length && !forbidden.length && dependencies.every(item => item.included) && metadata.main === 'desktop/main.cjs' && signature?.verified !== false;
  packages.push({ platform, archive, valid, inspectedFiles: expected.length, missing, changed, changedMetadata, forbidden, dependencies, entry: metadata.main, ...(signature ? { signature } : {}) });
}
if (!packages.length) throw new Error('No packaged applications found in dist/. Build an installer first.');
const installers = fs.readdirSync(path.join(root, 'dist')).filter(file => /\.(exe|dmg|zip|AppImage|deb)$/.test(file)).map(file => {
  const absolute = path.join(root, 'dist', file);
  const bytes = fs.readFileSync(absolute);
  return { file, bytes: bytes.length, sha256: digest(bytes) };
});
const proof = {
  checkedAt: new Date().toISOString(),
  packages,
  installers,
  limits: 'Archive content verification does not prove installation, OS trust or runtime behavior on another operating system.',
};
fs.mkdirSync(path.join(root, 'test-results'), { recursive: true });
fs.writeFileSync(path.join(root, 'test-results', 'packaging-proof.json'), JSON.stringify(proof, null, 2) + '\n');
console.log(JSON.stringify(proof, null, 2));
if (packages.some(result => !result.valid)) process.exitCode = 1;
