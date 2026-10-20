const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const directory = path.resolve(__dirname, '..', 'dist');
const files = fs.readdirSync(directory).filter(name => /\.(exe|dmg|zip|AppImage|deb)$/.test(name)).sort();
if (!files.length) throw new Error('No installer files found in dist/.');
const sums = files.map(name => `${createHash('sha256').update(fs.readFileSync(path.join(directory, name))).digest('hex')}  ${name}`).join('\n') + '\n';
fs.writeFileSync(path.join(directory, `SHA256SUMS-${process.platform}-${process.arch}.txt`), sums);
process.stdout.write(sums);
