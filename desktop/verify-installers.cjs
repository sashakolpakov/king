// Connect the bytes inside each distributable to the audited unpacked runtime.
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { prepare } = require('./prepare-tools.cjs');
const { filesIn } = require('./runtime.cjs');

const root = path.resolve(__dirname, '..');
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function run(command, args, output) {
  const descriptor = output ? fs.openSync(output, 'w') : null;
  try {
    const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: output ? ['ignore', descriptor, 'pipe'] : ['ignore', 'pipe', 'pipe'] });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${path.basename(command)} failed (${result.status}): ${result.stderr || result.stdout}`);
    if (output && fs.statSync(output).size === 0) throw new Error(`Archive did not contain the requested file: ${args.at(-1)}`);
    return result.stdout;
  } finally {
    if (descriptor !== null) fs.closeSync(descriptor);
  }
}

function archiveFiles(tool, file) {
  return run(tool, ['l', '-slt', '-ba', file]).split(/\r?\n\r?\n/).flatMap(record => {
    const fields = Object.fromEntries(record.split(/\r?\n/).filter(line => line.includes(' = ')).map(line => {
      const offset = line.indexOf(' = '); return [line.slice(0, offset), line.slice(offset + 3)];
    }));
    return fields.Path && fields.Folder !== '+' && !/^D(?:\s|$)/.test(fields.Attributes || '') ? [fields.Path] : [];
  });
}

async function verify() {
  run(process.execPath, [path.join(__dirname, 'audit.cjs')]);
  const outputDir = path.resolve(root, process.env.KINGRT_AUDIT_DIR || 'dist');
  const reportDir = process.env.KINGRT_AUDIT_DIR ? outputDir : path.join(root, 'test-results');
  const proofPath = path.join(reportDir, 'packaging-proof.json');
  const proof = JSON.parse(fs.readFileSync(proofPath));
  if (!proof.installers.length) throw new Error('No installers found in ' + outputDir);
  const macZip = file => process.platform === 'darwin' && file.endsWith('.zip');
  const tool = proof.installers.every(item => macZip(item.file)) ? null : await prepare();
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'kingrt-installers-'));
  const results = [];
  try {
    for (const installer of proof.installers) {
      const file = path.join(outputDir, installer.file);
      const arm = installer.file.includes('arm64');
      const platform = installer.file.includes('-win-') ? `windows-${arm ? 'arm64' : 'x64'}`
        : installer.file.includes('-mac-') ? `mac-${arm ? 'arm64' : 'x64'}` : `linux-${arm ? 'arm64' : 'x64'}`;
      const unpacked = proof.packages.find(item => item.platform === platform);
      if (!unpacked) throw new Error(`Unpacked application missing for ${installer.file}`);
      const extracted = path.join(temporary, `${installer.file}.asar`);
      let container = file, entries, extract;
      if (macZip(file)) {
        entries = run('/usr/bin/unzip', ['-Z1', file]).split(/\r?\n/).filter(entry => entry && !entry.endsWith('/'));
        extract = (entry, output) => run('/usr/bin/unzip', ['-p', file, entry], output);
      } else if (installer.file.endsWith('.exe')) {
        const archive = archiveFiles(tool, file).find(entry => /app-(?:64|arm64)\.7z$/.test(entry));
        if (!archive) throw new Error(`NSIS application archive missing: ${installer.file}`);
        const nested = path.join(temporary, `${installer.file}.7z`);
        run(tool, ['e', '-so', file, archive], nested);
        container = nested;
      } else if (installer.file.endsWith('.deb')) {
        const data = path.join(temporary, `${installer.file}.data.tar.xz`);
        run(tool, ['e', '-tAr', '-so', file, 'data.tar.xz'], data);
        entries = run('tar', ['-tf', data]).split(/\r?\n/).filter(entry => entry && !entry.endsWith('/'));
        extract = (entry, output) => run('tar', ['-xOf', data, entry], output);
      }
      entries ||= archiveFiles(tool, container);
      extract ||= (entry, output) => run(tool, ['e', '-so', container, entry], output);
      const archive = entries.find(entry => /(?:^|\/)resources\/app\.asar$/i.test(entry));
      if (!archive) throw new Error(`Application archive missing: ${installer.file}`);
      extract(archive, extracted);
      const embeddedSHA256 = hash(extracted);
      const unpackedSHA256 = hash(path.join(root, unpacked.archive));
      const resourcePrefix = archive.slice(0, -'app.asar'.length);
      const resources = path.dirname(path.join(root, unpacked.archive));
      const expectedResources = ['php-runtime', 'php-head'].flatMap(directory => filesIn(path.join(resources, directory)).map(file => `${directory}/${file}`)).sort();
      const actualResources = entries.filter(entry => entry.startsWith(resourcePrefix) && /^(?:php-runtime|php-head)\//.test(entry.slice(resourcePrefix.length))).map(entry => entry.slice(resourcePrefix.length)).sort();
      if (JSON.stringify(expectedResources) !== JSON.stringify(actualResources)) throw new Error(`Installer PHP/native resource allowlist mismatch: ${installer.file}`);
      const nativeResources = [];
      for (const relative of expectedResources) {
        const output = path.join(temporary, 'resource-bytes');
        extract(`${resourcePrefix}${relative}`, output);
        const embedded = hash(output), unpackedHash = hash(path.join(resources, relative));
        nativeResources.push({ file: relative, sha256: embedded, matches: embedded === unpackedHash });
      }
      const result = { file: installer.file, platform, embeddedSHA256, unpackedSHA256, nativeResources, matches: embeddedSHA256 === unpackedSHA256 && nativeResources.every(resource => resource.matches) };
      results.push(result);
      console.log(`${result.matches ? 'Verified' : 'MISMATCH'} installer runtime: ${installer.file}`);
      if (!result.matches) throw new Error(`Installer contains a different runtime from the audited unpacked application: ${installer.file}`);
    }
  } finally {
    proof.installerContents = results;
    proof.installerContentsValid = results.length === proof.installers.length && results.every(result => result.matches);
    proof.limits = 'Source and embedded runtime checks do not prove installation, OS trust or runtime behavior on another operating system.';
    fs.writeFileSync(proofPath, JSON.stringify(proof, null, 2) + '\n');
    fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

verify().catch(error => { console.error(error); process.exitCode = 1; });
