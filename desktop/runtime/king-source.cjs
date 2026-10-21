const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const lock = require('./lock.json');
const { root, buildRoot } = require('./prepare.cjs');
const { digest } = require('../runtime.cjs');
const patchDirectory = path.join(root, 'server', 'php', 'native');
const provenance = JSON.parse(fs.readFileSync(path.join(patchDirectory, 'provenance.json')));
const identity = { sourceCommit: lock.king.sourceCommit, patches: provenance.patches };
const revision = crypto.createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 12);
const directory = path.join(buildRoot, `king-source-${revision}`);
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024, ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr || `${command} failed`);
  return result.stdout;
}
for (const patch of provenance.patches) {
  if (!/^[a-zA-Z0-9._-]+\.patch$/.test(patch.file) || digest(path.join(patchDirectory, patch.file)) !== patch.sha256) throw new Error(`Unverified native King patch: ${patch.file}`);
}
const marker = path.join(directory, '.kingrt-source.json');
if (!fs.existsSync(marker)) {
  if (fs.existsSync(directory)) throw new Error(`Unverified native build source exists: ${directory}`);
  fs.mkdirSync(directory, { recursive: true });
  const git = fs.existsSync(path.join(root, '.kingrt', 'repository.git')) ? path.join(root, 'scripts', 'git') : 'git';
  const archive = spawnSync(git, ['archive', '--format=tar', lock.king.sourceCommit, 'extension', 'stubs', 'LICENSE'], { cwd: root, maxBuffer: 128 * 1024 * 1024 });
  if (archive.error || archive.status !== 0) throw new Error(`Original King source commit is unavailable. Fetch full repository history before building: ${lock.king.sourceCommit}`);
  run('tar', ['-xf', '-', '-C', directory], { input: archive.stdout });
  for (const patch of provenance.patches) run('patch', ['-p1', '--input', path.join(patchDirectory, patch.file)], { cwd: path.join(directory, 'extension') });
  fs.writeFileSync(marker, JSON.stringify(identity, null, 2) + '\n');
}
if (JSON.stringify(JSON.parse(fs.readFileSync(marker))) !== JSON.stringify(identity)) throw new Error('Native King source provenance mismatch.');
if (!process.argv.includes('--path-only')) console.log(`Prepared original King ${identity.sourceCommit} with ${identity.patches.length} audited patch(es).`);
console.log(directory);
