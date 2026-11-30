'use strict';
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const names=['codex-code-mode-host.exe','codex-command-runner.exe','codex-windows-sandbox-setup.exe'];
function hash(file, buffer) {
  const digest = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    let count;
    while ((count = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      digest.update(buffer.subarray(0, count));
    }
    return digest.digest('hex').toUpperCase();
  } finally {
    fs.closeSync(fd);
  }
}
function verifyBackendRuntime(config){
  if(!config.backendRuntimeManifest)throw new Error('A paired backend runtime manifest is required; reinstall the identity runtime before launching.');
  const manifest=JSON.parse(fs.readFileSync(config.backendRuntimeManifest,'utf8').replace(/^\uFEFF/,''));
  const directory=path.dirname(config.backendRuntimeManifest);
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  for(const name of ['codex-app-server.exe',...names]){
    if(typeof manifest[name]!=='string'||!/^[A-Fa-f0-9]{64}$/.test(manifest[name]))throw new Error('Invalid paired backend runtime manifest');
    const source=name==='codex-app-server.exe'?config.appServerExe:path.join(directory,name);
    if(hash(source, buffer)!==manifest[name].toUpperCase())throw new Error(`Paired backend runtime hash mismatch: ${name}`);
    if(name!=='codex-app-server.exe'&&hash(path.join(path.dirname(config.appServerExe),name), buffer)!==manifest[name].toUpperCase())throw new Error(`Backend companion does not match its runtime: ${name}`);
  }
  return manifest;
}
module.exports={verifyBackendRuntime};
