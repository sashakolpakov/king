const path = require('node:path');
const { Arch } = require('builder-util');
const { inspectRuntime } = require('../runtime.cjs');

module.exports = async context => {
  const platform = context.electronPlatformName;
  const arch = Arch[context.arch];
  const directory = process.env.KINGRT_RUNTIME_DIR
    ? path.resolve(process.env.KINGRT_RUNTIME_DIR)
    : path.join(context.packager.projectDir, '.kingrt', 'runtime', `${platform}-${arch}`, 'php-runtime');
  inspectRuntime(directory, { platform, arch });
  console.log(`Verified release PHP+sodium+native King runtime: ${platform}/${arch}`);
};
