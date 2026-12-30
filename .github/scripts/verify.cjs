const { spawn } = require('node:child_process');
const path = require('node:path');
const config = require('../../crates/rookery-tauri/tauri.conf.json');

// Only the trusted publisher supplies the public key. No artifact is executed.
function verifyUpdate(bytes, signature, version, key = config.plugins.updater.pubkey) {
  const program = path.resolve(process.env.CARGO_TARGET_DIR || '.github/verify-update/target', 'release',
    process.platform === 'win32' ? 'rookery-verify-update.exe' : 'rookery-verify-update');
  return new Promise((resolve, reject) => {
    const child = spawn(program, [key, signature, version], { timeout: 120000, stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.on('close', (status) => status === 0 ? resolve() : reject(new Error('Update signature or version check failed')));
    child.stdin.end(bytes);
  });
}

module.exports = { verifyUpdate };
