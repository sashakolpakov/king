const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const lock = require('./runtime/lock.json');

const projectRoot = path.resolve(__dirname, '..');
const digest = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function filesIn(directory, prefix = '') {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    if (entry.isSymbolicLink()) throw new Error(`Bundled PHP runtime contains a symlink: ${entry.name}`);
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    return entry.isDirectory() ? filesIn(path.join(directory, entry.name), relative) : [relative];
  });
}
function contained(directory, relative) {
  if (typeof relative !== 'string' || !relative || relative.includes('\\') || relative.split('/').some(part => !part || part === '.' || part === '..') || path.isAbsolute(relative)) throw new Error('Invalid bundled runtime manifest path.');
  const file = path.join(directory, relative);
  if (!fs.existsSync(file) || !fs.lstatSync(file).isFile()) throw new Error(`Bundled PHP runtime file is missing: ${relative}`);
  return file;
}
function argumentsFor(directory, manifest) {
  const args = ['-n'];
  if (manifest.platform === 'win32') args.push('-d', `extension_dir=${path.join(directory, 'ext')}`, '-d', 'extension=php_sodium.dll');
  args.push('-d', `extension=${contained(directory, manifest.king.extension)}`);
  return args;
}
function nativeInfo(file) {
  const data = fs.readFileSync(file);
  if (data.length >= 32 && data.readUInt32LE(0) === 0xfeedfacf) {
    const arch = ({ 0x0100000c: 'arm64', 0x01000007: 'x64' })[data.readUInt32LE(4)];
    if (!arch) throw new Error('Unsupported Mach-O architecture in bundled PHP runtime.');
    let offset = 32, minimum;
    const commands = data.readUInt32LE(16);
    if (commands > 4096) throw new Error('Invalid Mach-O command count.');
    for (let index = 0; index < commands; index += 1) {
      if (offset + 8 > data.length) throw new Error('Truncated Mach-O command.');
      const command = data.readUInt32LE(offset), size = data.readUInt32LE(offset + 4);
      if (size < 8 || offset + size > data.length) throw new Error('Invalid Mach-O command size.');
      if ((command === 0x32 && size >= 24) || (command === 0x24 && size >= 16)) {
        const version = data.readUInt32LE(offset + (command === 0x32 ? 12 : 8));
        minimum = [version >>> 16, (version >>> 8) & 255, version & 255];
      }
      offset += size;
    }
    if (!minimum) throw new Error('Bundled Mach-O has no deployment target.');
    return { platform: 'darwin', arch, minimumMacos: minimum.join('.') };
  }
  if (data.length >= 64 && data.subarray(0, 4).equals(Buffer.from([127, 69, 76, 70])) && data[4] === 2 && data[5] === 1) {
    const arch = ({ 62: 'x64', 183: 'arm64' })[data.readUInt16LE(18)];
    if (!arch) throw new Error('Unsupported ELF architecture in bundled PHP runtime.');
    return { platform: 'linux', arch };
  }
  if (data.length >= 64 && data.toString('ascii', 0, 2) === 'MZ') {
    const offset = data.readUInt32LE(60);
    if (offset + 6 > data.length || data.readUInt32LE(offset) !== 0x00004550) throw new Error('Invalid PE header in bundled PHP runtime.');
    const arch = ({ 0x8664: 'x64', 0xaa64: 'arm64' })[data.readUInt16LE(offset + 4)];
    if (!arch) throw new Error('Unsupported PE architecture in bundled PHP runtime.');
    return { platform: 'win32', arch };
  }
  throw new Error('Bundled PHP runtime contains an invalid native executable.');
}
function inspectRuntime(directory, { platform = process.platform, arch = process.arch, verifyHashes = true } = {}) {
  const file = path.join(directory, 'manifest.json');
  if (!fs.existsSync(file)) throw new Error('The bundled PHP and King runtime is missing. Build and verify it before packaging KingRT.');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (manifest.schema !== 1 || manifest.platform !== platform || manifest.arch !== arch || manifest.php?.version !== lock.sources.php.version || manifest.probe?.phpVersion !== lock.sources.php.version || manifest.king?.sourceCommit !== lock.king.sourceCommit || manifest.probe?.kingLoaded !== true || manifest.probe?.sodiumLoaded !== true || manifest.probe?.phpSapi !== 'cli' || !lock.king.requiredFunctions.every(name => manifest.probe?.functions?.[name] === true)) throw new Error('Bundled PHP/King runtime does not match this release or target.');
  // electron-builder moves extraResources out of ASAR. PHP's source and native
  // provenance therefore share the extracted php-head directory in a release.
  const sourceProvenance = path.join(projectRoot, 'server', 'php', 'native', 'provenance.json');
  const extractedProvenance = path.join(directory, '..', 'php-head', 'native', 'provenance.json');
  const provenance = fs.existsSync(sourceProvenance) ? sourceProvenance : extractedProvenance;
  if (!fs.existsSync(provenance)) throw new Error('The extracted King native provenance is missing. Reinstall KingRT.');
  const patches = JSON.parse(fs.readFileSync(provenance, 'utf8')).patches;
  if (JSON.stringify(manifest.king.patches) !== JSON.stringify(patches) || JSON.stringify(manifest.sources) !== JSON.stringify(lock.sources)) throw new Error('Bundled native King patches or pinned dependency provenance is stale. Rebuild and seal the native runtime.');
  if (!manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) throw new Error('Bundled PHP runtime has no verified file manifest.');
  const present = filesIn(directory).filter(relative => relative !== 'manifest.json').sort();
  const declared = Object.keys(manifest.files).sort();
  if (JSON.stringify(present) !== JSON.stringify(declared)) throw new Error('Bundled PHP runtime has missing or unmanifested files.');
  for (const [relative, hash] of Object.entries(manifest.files)) {
    const absolute = contained(directory, relative);
    if (!/^[0-9a-f]{64}$/.test(hash) || (verifyHashes && digest(absolute) !== hash)) throw new Error(`Bundled PHP runtime checksum mismatch: ${relative}`);
  }
  for (const patch of patches) if (manifest.files[`provenance/${patch.file}`] !== patch.sha256) throw new Error(`Bundled native King patch is missing from its verified provenance: ${patch.file}`);
  const binary = contained(directory, manifest.php.executable);
  const extension = contained(directory, manifest.king.extension);
  for (const native of [binary, extension]) {
    const info = nativeInfo(native);
    if (info.platform !== platform || info.arch !== arch) throw new Error('Bundled PHP/King native architecture does not match its target.');
    if (platform === 'darwin') {
      const target = lock.macosDeploymentTarget.split('.').map(Number), actual = info.minimumMacos.split('.').map(Number);
      if (actual[0] > target[0] || (actual[0] === target[0] && actual[1] > (target[1] || 0))) throw new Error(`Bundled native runtime requires macOS ${info.minimumMacos}, above the declared ${lock.macosDeploymentTarget} minimum.`);
    }
  }
  if (platform !== 'win32' && !(fs.statSync(binary).mode & 0o111)) throw new Error('Bundled PHP CLI is not executable.');
  if (!manifest.files[manifest.php.executable] || !manifest.files[manifest.king.extension]) throw new Error('Bundled native executable is not covered by its manifest.');
  return { directory, binary, extension, manifest, phpArgs: argumentsFor(directory, manifest) };
}
function resolvePhpRuntime({ packaged, resourcesPath, root = projectRoot } = {}) {
  const requestedMode = process.env.KINGRT_SOCKET_RUNTIME;
  if (!packaged && requestedMode !== undefined && requestedMode !== 'king' && requestedMode !== 'streams') throw new Error('KINGRT_SOCKET_RUNTIME must be king or streams.');
  if (!packaged && requestedMode === 'streams') {
    // An explicit development/test adapter. Release launches always require
    // the sealed native runtime, regardless of environment overrides.
    return { phpBinary: process.env.KINGRT_PHP_BINARY || 'php', socketRuntime: 'streams', requireKingExtension: false };
  }
  const directory = packaged ? path.join(resourcesPath, 'php-runtime') : process.env.KINGRT_RUNTIME_DIR
    ? path.resolve(process.env.KINGRT_RUNTIME_DIR) : path.join(root, '.kingrt', 'runtime', `${process.platform}-${process.arch}`, 'php-runtime');
  if (!packaged && !fs.existsSync(path.join(directory, 'manifest.json'))) throw new Error('The prepared PHP + native King runtime is missing. Run node desktop/runtime/prepare.cjs --extract, bash desktop/runtime/build-unix.sh and bash desktop/runtime/build-king-unix.sh on this platform, or set KINGRT_RUNTIME_DIR to its verified php-runtime directory. Windows requires an actual native King port.');
  const runtime = inspectRuntime(directory);
  const phpScriptPath = packaged ? path.join(resourcesPath, 'php-head', 'head.php') : path.join(root, 'server', 'php', 'head.php');
  if (!fs.existsSync(phpScriptPath)) throw new Error('The extracted KingRT PHP head is missing. Reinstall KingRT.');
  return { phpBinary: runtime.binary, phpArgs: runtime.phpArgs, phpScriptPath, requireKingExtension: true, socketRuntime: 'king' };
}
module.exports = { inspectRuntime, resolvePhpRuntime, filesIn, contained, argumentsFor, digest, nativeInfo };
