// Connect the bytes inside each distributable to the audited unpacked runtime.
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { prepare } = require('./prepare-tools.cjs');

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

async function verify() {
  run(process.execPath, [path.join(__dirname, 'audit.cjs')]);
  const tool = await prepare();
  const proofPath = path.join(root, 'test-results', 'packaging-proof.json');
  const proof = JSON.parse(fs.readFileSync(proofPath));
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'kingrt-installers-'));
  const results = [];
  try {
    for (const installer of proof.installers) {
      const file = path.join(root, 'dist', installer.file);
      const arm = installer.file.includes('arm64');
      const platform = installer.file.includes('-win-') ? `windows-${arm ? 'arm64' : 'x64'}`
        : installer.file.includes('-mac-') ? `mac-${arm ? 'arm64' : 'x64'}` : `linux-${arm ? 'arm64' : 'x64'}`;
      const unpacked = proof.packages.find(item => item.platform === platform);
      if (!unpacked) throw new Error(`Unpacked application missing for ${installer.file}`);
      const extracted = path.join(temporary, `${installer.file}.asar`);
      if (installer.file.endsWith('.exe')) {
        const entries = run(tool, ['l', '-slt', '-ba', file]).split('\n').filter(line => line.startsWith('Path = ')).map(line => line.slice(7).trim());
        const archive = entries.find(entry => /app-(?:64|arm64)\.7z$/.test(entry));
        if (!archive) throw new Error(`NSIS application archive missing: ${installer.file}`);
        const nested = path.join(temporary, `${installer.file}.7z`);
        run(tool, ['e', '-so', file, archive], nested);
        run(tool, ['e', '-so', nested, 'resources/app.asar'], extracted);
      } else if (installer.file.endsWith('.deb')) {
        const data = path.join(temporary, `${installer.file}.data.tar.xz`);
        run(tool, ['e', '-tAr', '-so', file, 'data.tar.xz'], data);
        run('tar', ['-xOf', data, './opt/KingRT/resources/app.asar'], extracted);
      } else {
        const entries = run(tool, ['l', '-slt', '-ba', file]).split('\n').filter(line => line.startsWith('Path = ')).map(line => line.slice(7).trim());
        const archive = entries.find(entry => /(?:^|\/)resources\/app\.asar$/i.test(entry));
        if (!archive) throw new Error(`Application archive missing: ${installer.file}`);
        run(tool, ['e', '-so', file, archive], extracted);
      }
      const embeddedSHA256 = hash(extracted);
      const unpackedSHA256 = hash(path.join(root, unpacked.archive));
      const result = { file: installer.file, platform, embeddedSHA256, unpackedSHA256, matches: embeddedSHA256 === unpackedSHA256 };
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
