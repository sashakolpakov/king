import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const sha256 = data => createHash('sha256').update(data).digest('hex');

// Verify the native tree by reversing the recorded patches and checking every
// restored file against the pinned upstream hashes. Git history is not needed
// in a release archive or a shallow CI checkout.
export async function inspectWlvcSources(projectRoot = root) {
  const provenance = JSON.parse(await readFile(join(projectRoot, 'codecs/wlvc-provenance.json'), 'utf8'));
  const temporary = await mkdtemp(join(tmpdir(), 'kingrt-wlvc-provenance-'));
  try {
    const sources = {};
    for (const name of Object.keys(provenance.upstream.sources)) {
      if (!/^native\/[a-z_]+\.(?:cpp|h)$/.test(name)) throw Error('Invalid WLVC provenance source path');
      const source = join(projectRoot, 'codecs', name), destination = join(temporary, 'codecs', name);
      sources[name] = sha256(await readFile(source));
      await mkdir(dirname(destination), { recursive: true });
      await copyFile(source, destination);
    }
    for (const patch of [...provenance.patches].reverse()) {
      if (!/^patches\/[a-z0-9-]+\.patch$/.test(patch.file)) throw Error('Invalid WLVC patch path');
      const file = join(projectRoot, 'codecs', patch.file);
      if (sha256(await readFile(file)) !== patch.sha256) throw Error(`WLVC patch checksum mismatch: ${patch.file}`);
      execFileSync('patch', ['-R', '-p1', '-F', '0', '-i', file], { cwd: temporary, timeout: 10000, stdio: 'pipe' });
    }
    for (const [name, expected] of Object.entries(provenance.upstream.sources)) {
      if (sha256(await readFile(join(temporary, 'codecs', name))) !== expected) throw Error(`WLVC source does not match upstream plus recorded patches: ${name}`);
    }
    return { upstream: provenance.upstream, patches: provenance.patches, sources };
  } finally { await rm(temporary, { recursive: true, force: true }); }
}
