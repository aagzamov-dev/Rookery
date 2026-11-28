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
    async getReleaseAsset({ asset_id }) { return { data: Buffer.from(JSON.stringify(files.get(asset_id))) }; },
    async deleteReleaseAsset({ asset_id }) { for (const r of releases) r.assets = r.assets.filter((a) => a.id !== asset_id); files.delete(asset_id); },
    async uploadReleaseAsset({ release_id, name, data }) {
      const r = releases.find((r) => r.id === release_id), a = { id: ++id, name };
      files.set(a.id, JSON.parse(data.toString())); r.assets.push(a); calls.push(['upload', r.tag_name, name]); return { data: a };
    },
    async updateRelease({ release_id, ...input }) { const r = releases.find((r) => r.id === release_id); Object.assign(r, input); calls.push(['update', r.tag_name, input]); },
  } };
  return { rest, calls, files, async paginate(method, input) { return method === 'releases' ? releases : releases.find((r) => r.id === input.release_id).assets; } };
}
function release(id, version, platforms, draft = true) {
  const r = { id, tag_name: `v${version}`, target_commitish: `sha-${version}`, body: 'Notes', draft, prerelease: false, assets: [] };
  for (const platform of platforms) {
    const m = marker(platform, version, r.target_commitish);
    r.assets.push({ name: `ready-${platform}.json`, data: m });
    for (const name of m.assets) r.assets.push({ name, data: null }, { name: `${name}.sig`, data: null });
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
test('prepare tolerates simultaneous draft creation and skips already completed platform', async () => {
  let reads = 0;
  const outputs = {};
  const version = require('../../crates/rookery-tauri/tauri.conf.json').version;
  const r = { id: 1, target_commitish: 'sha', tag_name: `v${version}`, assets: [{ name: 'ready-windows.json' }] };
  const github = { rest: { repos: {
    listReleases: 'releases', listReleaseAssets: 'assets',
    async getReleaseByTag() { if (++reads === 1) throw Object.assign(new Error(), { status: 404 }); return { data: r }; },
    async createRelease() { throw Object.assign(new Error(), { status: 422 }); },
  } }, async paginate(method) { return method === 'releases' ? [] : r.assets; } };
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
