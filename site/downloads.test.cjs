const { test } = require('node:test');
const assert = require('node:assert/strict');
const { selectDownloads, receiptName } = require('./downloads.js');
const asset = (name) => ({ name, browser_download_url: `https://example.test/${name}` });
function verified(version, name, id) {
  const file = { ...asset(name), id };
  const signature = { ...asset(name + '.sig'), id: id + 1 };
  return [file, signature, asset(receiptName(version, file, signature))];
}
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
    { tag_name: 'v1.9.0', assets: [asset('ready-ubuntu.json'), ...verified('1.9.0', 'Rookery_old.deb', 1)] },
    { tag_name: 'v1.10.0', assets: [asset('ready-ubuntu.json'), ...verified('1.10.0', 'Rookery_new.deb', 3), ...verified('1.10.0', 'Rookery_new.AppImage', 5)] },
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

test('new downloads require an uploaded marker, a single installer and its uploaded signature', () => {
  const name = 'Rookery_1.4.2_universal.dmg';
  const ready = asset('ready-macos.json');
  const [installer, signature, receipt] = verified('1.4.2', name, 11);
  const select = (assets) => selectDownloads([
    { tag_name: 'v1.4.2', assets },
    { tag_name: 'v1.4.1', assets: [asset('Rookery_1.4.1_universal.dmg')] },
  ]).downloads.mac.version;
  assert.equal(select([ready, installer, signature, receipt]), '1.4.2');
  assert.equal(select([ready, installer, signature]), '1.4.1');
  assert.equal(select([ready, installer, signature, { ...receipt, state: 'starter' }]), '1.4.1');
  assert.equal(select([installer, signature, receipt]), '1.4.1');
  assert.equal(select([{ ...ready, state: 'starter' }, installer, signature, receipt]), '1.4.1');
  assert.equal(select([ready, installer, receipt]), '1.4.1');
  assert.equal(select([ready, installer, receipt, { ...signature, state: 'starter' }]), '1.4.1');
  assert.equal(select([ready, installer, signature, receipt, asset('other.DMG')]), '1.4.1');
});

function android(version, changes = {}) {
  return {
    tag_name: 'android-v' + version, draft: false, prerelease: version.endsWith('-beta'),
    assets: [{ name: 'Rookery-arm64.apk', state: 'uploaded', digest: 'sha256:' + 'a'.repeat(64) }],
    ...changes,
  };
}

test('Android has its own version order, beta status and official asset path', () => {
  const result = selectDownloads([
    android('0.2.0-beta'), android('0.10.0-beta'), android('0.11.0-beta', { draft: true }),
    { tag_name: 'v1.3.0', assets: [asset('desktop.deb')] },
  ]);
  assert.equal(result.latest, '1.3.0');
  assert.equal(result.downloads.ubuntu.version, '1.3.0');
  assert.equal(result.downloads.android.version, '0.10.0');
  assert.equal(result.downloads.android.beta, true);
  assert.equal(result.downloads.android.url, 'https://github.com/aagzamov-dev/Rookery/releases/download/android-v0.10.0-beta/Rookery-arm64.apk');
  assert.equal(selectDownloads([android('1.0.0-beta'), android('1.0.0')]).downloads.android.beta, false);
});

test('Android rejects incomplete, unverified, ambiguous or unrelated APK assets', () => {
  const apk = android('1.0.0').assets[0];
  for (const assets of [[], [apk, apk], [{ ...apk, state: 'starter' }], [{ ...apk, name: 'debug.apk' }], [{ ...apk, digest: '' }]]) {
    assert.equal(selectDownloads([android('1.0.0', { assets })]).downloads.android, undefined);
  }
  assert.equal(selectDownloads([android('2.0.0', { tag_name: 'v2.0.0' })]).downloads.android, undefined);
});

test('refresh finds installers on older pages and rechecks GitHub for new APKs', async () => {
  const { fetchDownloads } = require('./downloads.js');
  const first = [android('0.1.0-beta'), ...Array(99).fill({ tag_name: 'v1.6.0', assets: [] })];
  const second = [{ tag_name: 'v1.4.1', assets: [asset('Rookery.dmg')] }];
  const fetchPage = async (url, options) => {
    assert.equal(options.cache, 'no-store');
    const page = new URL(url).searchParams.get('page');
    return { ok: true, json: async () => page === '1' ? first : second };
  };
  const result = await fetchDownloads(fetchPage);
  assert.equal(result.downloads.mac.version, '1.4.1');
  first[0] = android('0.2.0-beta');
  assert.equal((await fetchDownloads(fetchPage)).downloads.android.version, '0.2.0');
});

test('unavailable GitHub leaves downloads empty for release-page fallback', async () => {
  const { fetchDownloads } = require('./downloads.js');
  assert.deepEqual((await fetchDownloads(async () => ({ ok: false }))).downloads, {});
  assert.deepEqual((await fetchDownloads(async () => { throw Error('offline'); })).downloads, {});
});
