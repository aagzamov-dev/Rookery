const { test } = require('node:test');
const assert = require('node:assert/strict');
const { selectDownloads } = require('./downloads.js');
const asset = (name) => ({ name, browser_download_url: `https://example.test/${name}` });
test('partial release offers ready platform and previous platform download', () => {
  const result = selectDownloads([
    { tag_name: 'v1.3.0', assets: [asset('ready-windows.json'), asset('Rookery_1.3_x64-setup.exe'), asset('Rookery_1.3_universal.dmg')] },
    { tag_name: 'v1.2.0', assets: [asset('Rookery_1.2_universal.dmg')] },
  ]);
  assert.equal(result.latest, '1.3.0');
  assert.equal(result.downloads.windows.version, '1.3.0');
  assert.equal(result.downloads.mac.version, '1.2.0');
  assert.equal(result.downloads.ubuntu, undefined);
});
test('newest stable version wins even if an older release was created later', () => {
  const result = selectDownloads([
    { tag_name: 'v1.9.0', assets: [asset('Rookery_old.deb')] },
    { tag_name: 'v1.10.0', assets: [asset('ready-ubuntu.json'), asset('Rookery_new.deb'), asset('Rookery_new.AppImage')] },
    { tag_name: 'v2.0.0', prerelease: true, assets: [asset('Rookery_beta.deb')] },
  ]);
  assert.equal(result.latest, '1.10.0');
  assert.match(result.downloads.ubuntu.url, /new\.deb$/);
  assert.match(result.downloads.appimage.url, /new\.AppImage$/);
});
test('draft releases and unfinished asset uploads are not offered', () => {
  assert.deepEqual(selectDownloads([{ tag_name: 'v1.3.0', draft: true, assets: [asset('x.deb')] }]).downloads, {});
  assert.deepEqual(selectDownloads([{ tag_name: 'v1.3.0', assets: [{ ...asset('x.deb'), state: 'starter' }] }]).downloads, {});
});

test('first-install guidance keeps operating system warnings intact', () => {
  const { readFileSync } = require('node:fs');
  const { join } = require('node:path');
  for (const file of ['index.html', 'main.js', 'llms.txt', '../.github/release-notes.md', '../docs/06-AUTO-UPDATE.md']) {
    const text = readFileSync(join(__dirname, file), 'utf8');
    assert.doesNotMatch(text, /com\.apple\.quarantine|run anyway|updates install by themselves/i, file);
  }
});
