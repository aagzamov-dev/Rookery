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
  document.body.innerHTML = read('index.html').split('<body>')[1].split('</body>')[0]
    .replace(/<img[^>]*>/g, '').replace(/<script[\s\S]*?<\/script>/g, '');
  const requests = [], visits = [];
  runInNewContext(read('main.js'), {
    window, document, AbortSignal, navigator: window.navigator, RookeryDownloads: downloads,
    location: { assign: url => visits.push(url) },
    fetch: (_, options) => new Promise(resolve => {
      assert.equal(options.cache, 'no-store');
      requests.push(data => resolve({ ok: !!data, json: async () => data }));
    }),
  });
  const click = selector => {
    const event = new window.MouseEvent('click', { cancelable: true });
    document.querySelector(selector).dispatchEvent(event);
    assert.ok(event.defaultPrevented);
  };
  return { window, document, requests, visits, click };
}

test('download and retry recheck receipts even in an already open tab', async t => {
  const { requests, visits, click, document } = page(t);
  requests.shift()([release]);
  await tick();
  assert.equal(document.querySelector('[data-file="mac"]').textContent, file.name);
  click('[data-dl="mac"]');
  assert.deepEqual(visits, []);
  requests.shift()([release]);
  await tick();
  assert.deepEqual(visits, [file.browser_download_url]);
  click('[data-dl-again="mac"]');
  requests.shift()([{ ...release, assets: [{ ...file, id: 99 }, ...release.assets.slice(1)] }]);
  await tick();
  assert.deepEqual(visits, [file.browser_download_url, fallback]);
  assert.equal(document.querySelector('[data-dl-again="mac"]').href, fallback);
});

test('history restore invalidates an unfinished click and failed checks fall back safely', async t => {
  const { window, requests, visits, click } = page(t);
  requests.shift()([release]);
  await tick();
  click('[data-dl="mac"]');
  const restore = new window.Event('pageshow');
  Object.defineProperty(restore, 'persisted', { value: true });
  window.dispatchEvent(restore);
  assert.equal(requests.length, 2);
  requests.pop()([]);
  requests.shift()([release]);
  await tick();
  assert.deepEqual(visits, []);
  click('[data-dl="ubuntu"]');
  requests.shift()(null);
  await tick();
  assert.deepEqual(visits, [fallback]);
});
