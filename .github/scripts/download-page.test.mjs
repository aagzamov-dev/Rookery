import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { Window } from 'happy-dom';
import downloads from '../../site/downloads.js';

const read = name => readFileSync(new URL('../../site/' + name, import.meta.url), 'utf8');
const fallback = 'https://github.com/aagzamov-dev/Rookery/releases/latest';
const file = { id: 15, name: 'Rookery_universal.dmg', browser_download_url: 'https://example.test/file.dmg' };
const signature = { id: 16, name: file.name + '.sig' };
const release = { tag_name: 'v1.4.2', assets: [file, signature, { name: 'ready-macos.json' },
  { name: downloads.receiptName('1.4.2', file, signature) }] };
const tick = () => new Promise(resolve => setImmediate(resolve));

function page(t) {
  const window = new Window({ url: 'https://example.test/', settings: {
    disableJavaScriptFileLoading: true, disableJavaScriptEvaluation: true, disableCSSFileLoading: true,
  } });
  t.after(() => window.happyDOM.close());
  const { document } = window;
  document.body.innerHTML = read('index.html').split(/<body[^>]*>/)[1].split('</body>')[0]
    .replace(/<img[^>]*>/g, '').replace(/<script[\s\S]*?<\/script>/g, '');
  const requests = [], visits = [];
  const context = {
    document, navigator: window.navigator, AbortController, setTimeout, clearTimeout, clearInterval,
    matchMedia: window.matchMedia.bind(window), addEventListener: window.addEventListener.bind(window),
    ResizeObserver: window.ResizeObserver, IntersectionObserver: window.IntersectionObserver,
    location: { assign: url => visits.push(url) },
    fetch: (_, options) => new Promise(resolve => {
      assert.equal(options.cache, 'no-store');
      requests.push(data => resolve({ ok: !!data, json: async () => data }));
    }),
  };
  context.window = context;
  for (const script of ['icons.js', 'downloads.js', 'main.js']) runInNewContext(read(script), context);
  const click = platform => {
    if (document.querySelector('#installer').open) document.querySelector('#installer [data-close]').click();
    document.querySelector(`#systems [data-os="${platform}"]`).click();
    document.querySelector(`#instructions [data-install="${platform}"]`).click();
    assert.ok(document.querySelector('#installer').open);
  };
  return { window, document, requests, visits, click };
}

test('download and retry recheck receipts even in an already open tab', async t => {
  const { requests, visits, click, document } = page(t);
  requests.shift()([release]);
  await tick();
  assert.equal(document.querySelector('#systems [data-version="mac"]').textContent, 'v1.4.2');
  click('mac');
  assert.deepEqual(visits, []);
  requests.shift()([release]);
  await tick();
  assert.deepEqual(visits, [file.browser_download_url]);
  assert.ok(document.querySelector('#download-status').textContent.includes(file.name));
  click('mac');
  requests.shift()([{ ...release, assets: [{ ...file, id: 99 }, ...release.assets.slice(1)] }]);
  await tick();
  assert.deepEqual(visits, [file.browser_download_url]);
  assert.equal(document.querySelector('#release-link').href, fallback);
});

test('history restore invalidates an unfinished click and failed checks fall back safely', async t => {
  const { window, document, requests, visits, click } = page(t);
  requests.shift()([release]);
  await tick();
  click('mac');
  const restore = new window.Event('pageshow');
  Object.defineProperty(restore, 'persisted', { value: true });
  window.dispatchEvent(restore);
  assert.equal(requests.length, 2);
  requests.pop()([]);
  requests.shift()([release]);
  await tick();
  assert.deepEqual(visits, []);
  click('ubuntu');
  requests.shift()(null);
  await tick();
  assert.deepEqual(visits, []);
  assert.equal(document.querySelector('#release-link').href, fallback);
});

test('Android rechecks its own APK and never falls back to desktop Latest', async t => {
  const { requests, visits, click, document } = page(t);
  const apk = { name: 'Rookery-arm64.apk', state: 'uploaded', digest: 'sha256:' + 'b'.repeat(64) };
  const beta = { tag_name: 'android-v0.1.0-beta', draft: false, prerelease: true, assets: [apk] };
  requests.shift()([release, beta]);
  await tick();
  assert.match(document.querySelector('#systems [data-version="android"]').textContent, /0\.1\.0/);
  assert.match(document.querySelector('[data-desktop-notes]').textContent, /1\.4\.2/);
  click('android');
  requests.shift()([{ ...beta, tag_name: 'android-v0.2.0-beta' }]);
  await tick();
  assert.equal(visits[0], 'https://github.com/aagzamov-dev/Rookery/releases/download/android-v0.2.0-beta/Rookery-arm64.apk');
  click('android');
  requests.shift()(null);
  await tick();
  assert.equal(visits.length, 1);
  assert.equal(document.querySelector('#release-link').href, 'https://github.com/aagzamov-dev/Rookery/releases?q=android-v');
});

test('older Android pages resolve without displacing desktop downloads', async t => {
  const { requests, document } = page(t);
  requests.shift()(Array(100).fill(release));
  await tick();
  requests.shift()([{ tag_name: 'android-v1.0.0', draft: false, prerelease: false,
    assets: [{ name: 'Rookery-arm64.apk', state: 'uploaded', digest: 'sha256:' + 'c'.repeat(64) }] }]);
  await tick();
  assert.equal(document.querySelector('[data-android-notes]').textContent, 'Android v1.0.0');
  assert.ok([...document.querySelectorAll('[data-beta]')].every(b => b.hidden));
  assert.equal(document.querySelector('#systems [data-version="mac"]').textContent, 'v1.4.2');
});

test('macOS switches to a newly verified DMG on click without a page reload', async t => {
  const { requests, visits, click, document } = page(t);
  const dmg = { ...file, browser_download_url: 'https://example.test/1.5.0.dmg' };
  const ready = { tag_name: 'v1.5.0', assets: [dmg, signature, { name: 'ready-macos.json' }] };
  const previous = { tag_name: 'v1.4.1', assets: [file] };
  requests.shift()([ready, previous]);
  await tick();
  const version = document.querySelector('#systems [data-version="mac"]');
  assert.equal(version.textContent, 'v1.4.1');
  click('mac');
  const receipt = { name: downloads.receiptName('1.5.0', dmg, signature) };
  requests.shift()([{ ...ready, assets: [...ready.assets, receipt] }, previous]);
  await tick();
  assert.equal(version.textContent, 'v1.5.0');
  assert.deepEqual(visits, [dmg.browser_download_url]);
});
