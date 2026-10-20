// Resolve the real executable name in electron-builder's pinned 7-Zip bundle.
// Some bundles contain 7zz while the builder's helper expects 7za.
const fs = require('node:fs');
const path = require('node:path');
const { downloadBuilderToolset } = require('app-builder-lib/out/util/electronGet');

const checksums = {
  '7zip-darwin-arm64.tar.gz': '496a341abe210aae1a25bc202ee97f6de6c76a3dc80f91d96616be05502d72c1',
  '7zip-darwin-x86_64.tar.gz': '496a341abe210aae1a25bc202ee97f6de6c76a3dc80f91d96616be05502d72c1',
  '7zip-linux-x64.tar.gz': 'd151bb44b2a9d9bfc52813ce4cac042916394a0ab8a56bd5d221a5dc9ef8d5d7',
  '7zip-linux-arm64.tar.gz': '5aff5034206b78f8261249ceb922b5c7e04c9bdb733784d8f5b6df9732cf1f79',
  '7zip-win-x64.tar.gz': 'be071f15bd6da2f78fe81c6ddef2009b0c4d8a51f36b780cb806c7e6df95e1b3',
  '7zip-win-arm64.tar.gz': 'ac3f38f96ce7498096a123bb0862dd6db863a7353c9e9e1c15f73c183adf6620',
};

async function prepare() {
  let binary = process.env.ELECTRON_BUILDER_7ZIP_PATH;
  if (!binary || !fs.existsSync(binary)) {
    const platform = process.platform === 'win32' ? 'win' : process.platform;
    const arch = platform === 'darwin' && process.arch === 'x64' ? 'x86_64' : process.arch;
    const filenameWithExt = `7zip-${platform}-${arch}.tar.gz`;
    if (!checksums[filenameWithExt]) throw new Error(`Unsupported packaging tools: ${platform}/${arch}`);
    const directory = await downloadBuilderToolset({ releaseName: '7zip@1.0.0', filenameWithExt, checksums, githubOrgRepo: 'electron-userland/electron-builder-binaries' });
    const extension = process.platform === 'win32' ? '.exe' : '';
    binary = ['7za', '7zz'].map(name => path.join(directory, 'bin', name + extension)).find(file => fs.existsSync(file));
    if (!binary) throw new Error('7-Zip bundle did not include a supported executable.');
    if (process.platform !== 'win32') fs.chmodSync(binary, 0o755);
  }
  if (process.env.GITHUB_ENV) fs.appendFileSync(process.env.GITHUB_ENV, `ELECTRON_BUILDER_7ZIP_PATH=${binary}\n`);
  console.log(`Packaging archive tool: ${binary}`);
  return binary;
}

module.exports = { prepare };
if (require.main === module) prepare().catch(error => { console.error(error); process.exitCode = 1; });
