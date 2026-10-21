// A release manifest is written only after the target's actual CLI loads both
// sodium and the original native King extension. Never seal a cross-OS guess.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { filesIn, digest, argumentsFor, inspectRuntime, nativeInfo } = require('../runtime.cjs');
const lock = require('./lock.json');
const root = path.resolve(__dirname, '..', '..');
const directory = path.resolve(process.argv[2] || path.join(root, '.kingrt', 'runtime', `${process.platform}-${process.arch}`, 'php-runtime'));
const relativeBinary = process.platform === 'win32' ? 'bin/php.exe' : 'bin/php';
const relativeExtension = process.platform === 'win32' ? 'ext/php_king.dll' : 'ext/king.so';
const patchManifest = JSON.parse(fs.readFileSync(path.join(root, 'server', 'php', 'native', 'provenance.json')));
for (const patch of patchManifest.patches) {
  if (digest(path.join(root, 'server', 'php', 'native', patch.file)) !== patch.sha256) throw new Error(`Native King patch checksum mismatch: ${patch.file}`);
}
const manifest = { schema: 1, platform: process.platform, arch: process.arch, php: { version: lock.sources.php.version, executable: relativeBinary }, king: { sourceCommit: lock.king.sourceCommit, extension: relativeExtension, patches: patchManifest.patches }, sources: lock.sources, minimumMacos: process.platform === 'darwin' ? lock.macosDeploymentTarget : undefined };
for (const required of [relativeBinary, relativeExtension, 'licenses/PHP-LICENSE', 'licenses/libsodium-LICENSE', 'licenses/OpenSSL-LICENSE.txt', 'licenses/KingRT-LICENSE']) if (!fs.existsSync(path.join(directory, required))) throw new Error(`Cannot seal: required bundled runtime file is missing: ${required}`);
const php = path.join(directory, relativeBinary);
manifest.native = {};
for (const relative of [relativeBinary, relativeExtension]) {
  const native = path.join(directory, relative);
  manifest.native[relative] = nativeInfo(native);
  if (manifest.native[relative].platform !== process.platform || manifest.native[relative].arch !== process.arch) throw new Error(`Cannot seal a foreign native runtime: ${relative}`);
  if (process.platform === 'darwin') {
    const dependencyProbe = spawnSync('otool', ['-L', native], { encoding: 'utf8' });
    if (dependencyProbe.status !== 0) throw new Error('Cannot inspect native PHP/King dependencies.');
    const dependencies = dependencyProbe.stdout.split('\n').slice(1).map(line => line.trim().split(' (')[0]).filter(Boolean);
    if (dependencies.some(dependency => !dependency.startsWith('/usr/lib/') && !dependency.startsWith('/System/Library/Frameworks/'))) throw new Error(`Unbundled non-system dylib in ${relative}: ${dependencies.join(', ')}`);
    manifest.native[relative].dependencies = dependencies;
    const signing = spawnSync('codesign', ['--force', '--sign', process.env.KINGRT_MAC_SIGN_IDENTITY || '-', '--timestamp=none', native], { encoding: 'utf8' });
    if (signing.status !== 0) throw new Error(`Cannot sign bundled PHP/King native file: ${signing.stderr}`);
    const signature = spawnSync('codesign', ['--verify', '--strict', native], { encoding: 'utf8' });
    if (signature.status !== 0) throw new Error(`Bundled PHP/King native signature is invalid: ${signature.stderr}`);
    manifest.native[relative].signatureVerified = true;
  } else if (process.platform === 'linux') {
    const checked = spawnSync('ldd', [native], { encoding: 'utf8' });
    if (checked.status !== 0) throw new Error(`Cannot inspect native PHP/King ELF dependencies: ${checked.stderr}`);
    const dependencies = checked.stdout.trim().split('\n').map(line => line.trim());
    if (dependencies.some(line => line.includes('not found') || (/=>\s*\//.test(line) && !/=>\s*\/(?:lib|lib64|usr\/lib|usr\/lib64)\//.test(line)))) throw new Error(`Unbundled non-system ELF dependency in ${relative}: ${dependencies.join(', ')}`);
    manifest.native[relative].dependencies = dependencies;
  }
}
const probeCode = '$functions = []; foreach (' + JSON.stringify(lock.king.requiredFunctions) + ' as $name) $functions[$name] = function_exists($name); echo json_encode(["phpVersion"=>PHP_VERSION,"phpSapi"=>PHP_SAPI,"sodiumLoaded"=>extension_loaded("sodium"),"kingLoaded"=>extension_loaded("king"),"functions"=>$functions], JSON_THROW_ON_ERROR);';
const probe = spawnSync(php, [...argumentsFor(directory, manifest), '-r', probeCode], { encoding: 'utf8', timeout: 15000, windowsHide: true, env: { ...process.env, PHP_INI_SCAN_DIR: path.join(directory, 'no-external-ini') } });
if (probe.error) throw probe.error;
if (probe.status !== 0) throw new Error(`Bundled PHP/King probe failed (${probe.status}): ${probe.stderr}`);
manifest.probe = JSON.parse(probe.stdout);
if (manifest.probe.phpVersion !== lock.sources.php.version || !manifest.probe.kingLoaded || !manifest.probe.sodiumLoaded || !lock.king.requiredFunctions.every(name => manifest.probe.functions[name])) throw new Error('The actual PHP process did not load every required native capability.');
manifest.files = Object.fromEntries(filesIn(directory).filter(relative => relative !== 'manifest.json').sort().map(relative => [relative, digest(path.join(directory, relative))]));
manifest.verifiedAt = new Date().toISOString();
fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
inspectRuntime(directory);
fs.mkdirSync(path.join(root, 'test-results'), { recursive: true });
fs.writeFileSync(path.join(root, 'test-results', `php-runtime-${manifest.platform}-${manifest.arch}.json`), JSON.stringify(manifest, null, 2) + '\n');
console.log(`Sealed actual PHP ${manifest.php.version}+native King ${manifest.platform}/${manifest.arch} runtime: ${directory}`);
