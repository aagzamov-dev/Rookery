const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, generateKeyPairSync, sign } = require('node:crypto');
const { verifyUpdate } = require('./verify.cjs');
const encode = (s) => Buffer.from(s).toString('base64');
const data = Buffer.from('test installer');
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const id = Buffer.from('test-key');
const key = encode('untrusted comment: test\n' + encode(Buffer.concat([
  Buffer.from('Ed'), id, publicKey.export({ type: 'spki', format: 'der' }).subarray(-32),
])) + '\n');

function verify(input, comment, version = '1.5.0', { signer = privateKey, signedComment = comment } = {}) {
  const signature = sign(null, createHash('blake2b512').update(data).digest(), signer);
  const global = sign(null, Buffer.concat([signature, Buffer.from(signedComment)]), signer);
  const packet = encode(Buffer.concat([Buffer.from('ED'), id, signature]));
  const encoded = encode(['untrusted comment: fixture', packet, 'trusted comment: ' + comment, encode(global), ''].join('\n'));
  return verifyUpdate(input, encoded, version, key);
}
test('only the signed bytes pass verification', async () => {
  await verify(data, 'timestamp:42\tversion:1.5.0');
  await assert.rejects(verify(Buffer.from('changed'), 'timestamp:42\tversion:1.5.0'), /check failed/);
});
test('a different signer with the same key ID cannot authorize an installer', async () => {
  const signer = generateKeyPairSync('ed25519').privateKey;
  await assert.rejects(verify(data, 'version:1.5.0', '1.5.0', { signer }), /check failed/);
});
test('editing the trusted comment to match the release invalidates the signature', async () => {
  await assert.rejects(verify(data, 'version:1.5.0', '1.5.0', { signedComment: 'version:1.4.9' }), /check failed/);
});
test('the signed version must match the release', async () => {
  await assert.rejects(verify(data, 'version:1.4.9'), /check failed/);
  await assert.rejects(verify(data, 'version:1.5.0\tversion:1.4.9'), /check failed/);
  await assert.rejects(verify(data, 'timestamp:42'), /check failed/);
  await verify(data, 'timestamp:42', '1.4.1');
});
