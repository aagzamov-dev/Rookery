const { test } = require('node:test');
const assert = require('node:assert/strict');
const { makeMarker, validateMarker, manifestsFor, prepare, publish } = require('./release.cjs');
const repo = { owner: 'owner', repo: 'repo' };
function marker(platform, version = '1.3.0', sha = 'commit') {
  const names = platform === 'windows' ? ['Rookery_1_x64-setup.exe'] : platform === 'macos' ? ['Rookery_universal.dmg', 'Rookery.app.tar.gz'] : ['Rookery.AppImage', 'Rookery.deb'];
  return makeMarker(platform, version, sha, names.map((name) => ({ name })), Object.fromEntries(names.map((n) => [`${n}.sig`, 'signed'])), repo);
}
function mockApi(releases) {
  let id = 100;
  const files = new Map(), calls = [];
  for (const r of releases) for (const a of r.assets || []) {
    a.id = ++id; files.set(a.id, a.data); delete a.data;
  }
  const rest = { repos: {
    listReleases: 'releases', listReleaseAssets: 'assets',
    async getReleaseAsset({ asset_id }) { const data = files.get(asset_id); return { data: Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data)) }; },
    async deleteReleaseAsset({ asset_id }) { for (const r of releases) r.assets = r.assets.filter((a) => a.id !== asset_id); files.delete(asset_id); },
    async uploadReleaseAsset({ release_id, name, data }) {
      id = Math.max(id, ...files.keys());
      const r = releases.find((r) => r.id === release_id), a = { id: ++id, name };
      files.set(a.id, name.endsWith('.json') ? JSON.parse(data.toString()) : Buffer.from(data)); r.assets.push(a); calls.push(['upload', r.tag_name, name, r.id]); return { data: a };
    },
    async updateRelease({ release_id, ...input }) { const r = releases.find((r) => r.id === release_id); if (input.draft === false && releases.some((other) => other.id !== r.id && other.tag_name === r.tag_name && !other.draft)) throw Object.assign(new Error('already_exists tag_name'), { status: 422 }); Object.assign(r, input); calls.push(['update', r.tag_name, input, r.id]); },
  } };
  return { rest, calls, files, async paginate(method, input) { return method === 'releases' ? releases : releases.find((r) => r.id === input.release_id).assets; } };
}
function release(id, version, platforms, draft = true) {
  const r = { id, tag_name: `v${version}`, target_commitish: `sha-${version}`, body: 'Notes', draft, prerelease: false, assets: [] };
  for (const platform of platforms) {
    const m = marker(platform, version, r.target_commitish);
    r.assets.push({ name: `ready-${platform}.json`, data: m });
    for (const name of m.assets) r.assets.push({ name, data: Buffer.from(`binary:${name}`) }, { name: `${name}.sig`, data: Buffer.from('signed') });
  }
  return r;
}
const context = { repo, payload: { workflow_run: { event: 'push', head_sha: 'event-sha', head_repository: { full_name: 'owner/repo' } } } };
const legacy = { version: '1.2.0', platforms: { 'windows-x86_64': { url: 'old-win', signature: 'old' }, 'darwin-aarch64': { url: 'old-mac', signature: 'old' }, 'darwin-x86_64': { url: 'old-mac', signature: 'old' } } };
test('a ready platform advances only its own manifest; legacy remains coherent', () => {
  const result = manifestsFor([marker('windows')], { 'latest.json': legacy, 'latest-darwin-aarch64.json': legacy });
  assert.equal(result['latest-windows-x86_64.json'].version, '1.3.0');
  assert.equal(result['latest-darwin-aarch64.json'].version, '1.2.0');
  assert.equal(result['latest.json'], legacy);
});
test('legacy advances when both legacy platforms are ready without waiting for Ubuntu', () => {
  const result = manifestsFor([marker('windows'), marker('macos')], { 'latest.json': legacy });
  assert.equal(result['latest.json'].version, '1.3.0');
  assert.deepEqual(Object.keys(result['latest.json'].platforms).sort(), ['darwin-aarch64', 'darwin-x86_64', 'windows-x86_64']);
});
test('Ubuntu manifest selects the correct signed installer for each bundle type', () => {
  const result = manifestsFor([marker('ubuntu')]);
  const platforms = result['latest-linux-x86_64.json'].platforms;
  assert.match(platforms['linux-x86_64-deb'].url, /\.deb$/);
  assert.match(platforms['linux-x86_64-appimage'].url, /\.AppImage$/);
});
test('incomplete or mismatched markers cannot publish', () => {
  const r = release(1, '1.3.0', ['windows']);
  const m = marker('windows', '1.3.0', r.target_commitish);
  const names = new Set(r.assets.map((a) => a.name));
  validateMarker(m, 'windows', r, repo, names);
  names.delete(`${m.assets[0]}.sig`);
  assert.throws(() => validateMarker(m, 'windows', r, repo, names), /Incomplete signed build/);
  assert.throws(() => validateMarker({ ...m, sha: 'other' }, 'windows', r, repo, names), /does not match/);
  assert.throws(() => makeMarker('ubuntu', '1.3.0', 'sha', [{ name: 'x.AppImage' }], { 'x.AppImage.sig': 'sig' }, repo), /Missing ubuntu bundle/);
});
test('coalesced events reconcile every ready tag and never make an old release latest', async () => {
  const newer = release(3, '1.4.0', ['windows'], false);
  const old = release(2, '1.3.0', ['windows', 'macos']);
  const previous = { id: 1, tag_name: 'v1.2.0', target_commitish: 'old', draft: false, assets: [{ name: 'latest.json', data: legacy }] };
  const github = mockApi([newer, old, previous]);
  await publish({ github, context });
  const updates = github.calls.filter((c) => c[0] === 'update');
  assert.equal(updates.find((c) => c[1] === 'v1.3.0')[2].make_latest, 'false');
  assert.equal(updates.find((c) => c[1] === 'v1.4.0')[2].make_latest, 'true');
  const mac = newer.assets.find((a) => a.name === 'latest-darwin-aarch64.json');
  assert.equal(github.files.get(mac.id).version, '1.3.0');
  const newestLegacy = newer.assets.find((a) => a.name === 'latest.json');
  assert.equal(github.files.get(newestLegacy.id).version, '1.3.0');
  // Replaying a publisher event must not remove or rewrite unchanged manifests.
  const before = github.calls.filter((c) => c[0] === 'upload').length;
  await publish({ github, context });
  assert.equal(github.calls.filter((c) => c[0] === 'upload').length, before);
});
test('publisher seeds previous manifests before publishing first ready platform', async () => {
  const current = release(2, '1.3.0', ['windows']);
  const previous = { id: 1, tag_name: 'v1.2.0', target_commitish: 'old', draft: false, assets: [{ name: 'latest.json', data: legacy }] };
  const github = mockApi([current, previous]);
  await publish({ github, context });
  const legacyAsset = current.assets.find((a) => a.name === 'latest.json');
  assert.deepEqual(github.files.get(legacyAsset.id), legacy);
  const publishAt = github.calls.findIndex((c) => c[0] === 'update');
  assert(github.calls.findIndex((c) => c[2] === 'latest.json') < publishAt);
});
test('prepare handles creation conflict and prefers the existing completed canonical release', async () => {
  let lists = 0;
  const outputs = {};
  const version = require('../../crates/rookery-tauri/tauri.conf.json').version;
  const r = { id: 1, target_commitish: 'sha', tag_name: `v${version}`, draft: false, assets: [{ name: 'ready-windows.json' }] };
  const github = { rest: { repos: {
    listReleases: 'releases', listReleaseAssets: 'assets',
    async createRelease() { throw Object.assign(new Error(), { status: 422 }); },
  } }, async paginate(method) { return method === 'releases' ? (++lists === 1 ? [] : [r]) : r.assets; } };
  await prepare({ github, context: { repo, ref: `refs/tags/v${version}`, sha: 'sha' }, core: { setOutput: (key, val) => outputs[key] = val }, platform: 'windows' });
  assert.equal(outputs.ready, 'true');
  assert.equal(outputs['release-id'], 1);
});
test('publisher rejects external repositories', async () => {
  await assert.rejects(publish({ github: {}, context: { repo, payload: { workflow_run: { event: 'push', head_repository: { full_name: 'other/repo' } } } } }), /Untrusted/);
});

test('publisher accepts JSON assets already parsed by Octokit', async () => {
  const current = release(1, '1.3.0', ['windows']);
  const github = mockApi([current]);
  github.rest.repos.getReleaseAsset = async ({ asset_id }) => ({ data: github.files.get(asset_id) });
  await publish({ github, context });
  assert(current.assets.some((a) => a.name === 'latest-windows-x86_64.json'));
  assert.equal(current.draft, false);
});

function addPlatform(github, target, platform) {
  const completed = release(999, target.tag_name.slice(1), [platform]);
  let next = Math.max(...github.files.keys()) + 1;
  for (const asset of completed.assets) {
    const data = asset.data;
    const copy = { id: next++, name: asset.name };
    github.files.set(copy.id, data);
    target.assets.push(copy);
  }
}
test('duplicate drafts consolidate into the already published release while active drafts remain', async () => {
  const canonical = release(1, '1.3.0', ['ubuntu'], false);
  const windows = release(2, '1.3.0', ['windows']);
  const macos = release(3, '1.3.0', []);
  const previous = { id: 4, tag_name: 'v1.2.0', target_commitish: 'old', draft: false, assets: [{ name: 'latest.json', data: legacy }] };
  const github = mockApi([macos, windows, canonical, previous]);
  await publish({ github, context });
  assert(canonical.assets.some((a) => a.name === 'ready-windows.json'));
  assert.equal(windows.draft, true);
  assert.equal(macos.draft, true);
  assert(github.calls.filter((c) => c[0] === 'update').every((c) => c[3] === canonical.id));
  assert.equal(github.files.get(canonical.assets.find((a) => a.name === 'latest.json').id).version, '1.2.0');
  // The active macOS job can finish uploading to its original draft after first publication.
  addPlatform(github, macos, 'macos');
  await publish({ github, context });
  assert(canonical.assets.some((a) => a.name === 'ready-macos.json'));
  assert.equal(github.files.get(canonical.assets.find((a) => a.name === 'latest.json').id).version, '1.3.0');
  const uploads = github.calls.filter((c) => c[0] === 'upload').length;
  await publish({ github, context });
  assert.equal(github.calls.filter((c) => c[0] === 'upload').length, uploads);
});
test('three draft race publishes only the earliest draft even when list order differs', async () => {
  const first = release(1, '1.3.0', ['ubuntu']);
  const win = release(2, '1.3.0', ['windows']);
  const mac = release(3, '1.3.0', ['macos']);
  const newer = release(4, '1.4.0', ['windows'], false);
  const github = mockApi([mac, newer, win, first]);
  await publish({ github, context });
  assert.equal(first.draft, false);
  assert.equal(win.draft, true);
  assert.equal(mac.draft, true);
  assert.equal(first.make_latest, 'false');
  assert.equal(first.assets.filter((a) => /^ready-/.test(a.name)).length, 3);
});
test('partial platform copy is idempotently completed and readiness is written last', async () => {
  const canonical = release(1, '1.3.0', ['ubuntu'], false), windows = release(2, '1.3.0', ['windows']);
  canonical.assets.push({ ...windows.assets.find((a) => a.name.endsWith('.exe')) });
  const github = mockApi([canonical, windows]);
  await publish({ github, context });
  const copied = github.calls.filter((c) => c[0] === 'upload' && c[3] === canonical.id);
  assert(copied.findIndex((c) => c[2].endsWith('.exe.sig')) < copied.findIndex((c) => c[2] === 'ready-windows.json'));
  assert.equal(canonical.assets.filter((a) => a.name.endsWith('.exe')).length, 1);
});
test('duplicate release SHA, binary payload and declared signature conflicts fail safely', async () => {
  const canonical = release(1, '1.3.0', ['ubuntu'], false), windows = release(2, '1.3.0', ['windows']);
  windows.target_commitish = 'other-sha';
  let github = mockApi([canonical, windows]);
  await assert.rejects(publish({ github, context }), /conflicting commits/);
  assert.equal(github.calls.length, 0);
  const current = release(3, '1.3.0', ['ubuntu'], false), source = release(4, '1.3.0', ['windows']);
  current.assets.push({ name: source.assets.find((a) => a.name.endsWith('.exe')).name, data: Buffer.from('different') });
  github = mockApi([current, source]);
  await assert.rejects(publish({ github, context }), /Conflicting release asset/);
  assert(!current.assets.some((a) => a.name === 'ready-windows.json'));
  const bad = release(5, '1.3.0', ['windows']);
  github = mockApi([bad]);
  const sig = bad.assets.find((a) => a.name.endsWith('.exe.sig'));
  github.files.set(sig.id, Buffer.from('wrong-signature'));
  await assert.rejects(publish({ github, context }), /Signature does not match/);
  assert.equal(bad.draft, true);
});
test('prepare prefers a published canonical release over duplicate drafts', async () => {
  const version = require('../../crates/rookery-tauri/tauri.conf.json').version;
  const first = release(1, version, []), canonical = release(2, version, ['windows'], false);
  const github = mockApi([first, canonical]), outputs = {};
  await prepare({ github, context: { repo, ref: `refs/tags/v${version}`, sha: canonical.target_commitish }, core: { setOutput: (key, value) => outputs[key] = value }, platform: 'windows' });
  assert.equal(outputs['release-id'], canonical.id);
  assert.equal(outputs.ready, 'true');
});
test('manual recovery requires the trusted default branch', async () => {
  const current = release(1, '1.3.0', ['windows']);
  const github = mockApi([current]);
  const manual = { repo, eventName: 'workflow_dispatch', ref: 'refs/heads/main', payload: { repository: { full_name: 'owner/repo', default_branch: 'main' } } };
  await publish({ github, context: manual });
  assert.equal(current.draft, false);
  await assert.rejects(publish({ github, context: { ...manual, ref: 'refs/tags/v1.3.0' } }), /trusted default branch/);
  await assert.rejects(publish({ github, context: { ...manual, payload: { repository: { full_name: 'other/repo', default_branch: 'main' } } } }), /trusted default branch/);
});
test('binary consolidation accepts ArrayBuffer responses from Octokit', async () => {
  const canonical = release(1, '1.3.0', ['ubuntu'], false), windows = release(2, '1.3.0', ['windows']);
  const github = mockApi([canonical, windows]);
  const original = github.rest.repos.getReleaseAsset;
  github.rest.repos.getReleaseAsset = async (input) => {
    const { data } = await original(input);
    return { data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) };
  };
  await publish({ github, context });
  assert(canonical.assets.some((a) => a.name === 'ready-windows.json'));
});
test('an interrupted starter upload can be retried before its platform is completed', async () => {
  const canonical = release(1, '1.3.0', ['ubuntu'], false), windows = release(2, '1.3.0', ['windows']);
  const exe = windows.assets.find((a) => a.name.endsWith('.exe')).name;
  canonical.assets.push({ name: exe, state: 'starter', data: Buffer.alloc(0) });
  const github = mockApi([canonical, windows]);
  await publish({ github, context });
  assert(canonical.assets.some((a) => a.name === 'ready-windows.json'));
  assert.equal(canonical.assets.filter((a) => a.name === exe).length, 1);
  assert.equal(canonical.assets.find((a) => a.name === exe).state, undefined);
});
