const path = require('node:path');
const { spawn } = require('node:child_process');
const { prepare } = require('./prepare-tools.cjs');

async function build() {
  const archiveTool = await prepare();
  const child = spawn(process.execPath, [
    require.resolve('electron-builder/cli'), '--config', path.join(__dirname, 'electron-builder.cjs'),
    ...process.argv.slice(2),
  ], { stdio: 'inherit', env: { ...process.env, ELECTRON_BUILDER_7ZIP_PATH: archiveTool } });
  child.once('error', error => { console.error(error); process.exitCode = 1; });
  child.once('exit', code => { process.exitCode = code ?? 1; });
}

build().catch(error => { console.error(error); process.exitCode = 1; });
