// Run on Linux after Cargo has fetched the locked dependencies.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const vendor = path.join(root, 'vendor/glib');
const tree = readFileSync(0, 'utf8');
const versions = tree.split('\n').filter(line => line.startsWith('glib v'));
assert.deepEqual(versions, ['glib v0.22.11'], 'Rookery and GTK must share the verified upstream GLib');
assert.match(tree, /^gtk v/m);
// Keep the previous GTK stack's backport intact for maintenance builds.
const source = readFileSync(path.join(vendor, 'src/variant_iter.rs'));
assert.equal(createHash('sha256').update(source).digest('hex'),
  'a0f5ee8acb8faa089bcdfbc9a57372609fce7654026ccef7d9a224d05a654ccc',
  'Verify the upstream GLib VariantStrIter fix before changing the pinned source');
