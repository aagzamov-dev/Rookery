const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeMarker, validateMarker, manifestsFor, prepare, upload, publish: runPublisher } = require('./release.cjs');
// The real verifier runs against signed fixtures in verify.test.cjs.
const publish = (options) => runPublisher({ verify: async (bytes, signature) => {
  assert.match(bytes.toString(), /^binary:/);
  assert.equal(signature, 'signed');
}, ...options });
const repo = { owner: 'owner', repo: 'repo' };
function marker(platform, version = '1.3.0', sha = 'commit') {
  const names = platform === 'windows' ? ['Rookery_1_x64-setup.exe'] : platform === 'macos' ? ['Rookery_universal.dmg', 'Rookery.app.tar.gz'] : ['Rookery.AppImage', 'Rookery.deb'];
  return makeMarker(platform, version, sha, names.map((name) => ({ name })), Object.fromEntries(names.map((n) => [`${n}.sig`, 'signed'])), repo);
}
function mockApi(releases) {
  let id = 100;
  const files = new Map(), calls = [];
  for (const r of releases) for (const a of r.assets || []) {
    a.id = ++id; a.state ??= 'uploaded'; files.set(a.id, a.data); delete a.data;
  }
  const rest = { repos: {
    listReleases: 'releases', listReleaseAssets: 'assets',
    async getRelease({ release_id }) { return { data: releases.find((r) => r.id === release_id) }; },
    async getReleaseAsset({ asset_id }) { const data = files.get(asset_id); return { data: Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data)) }; },
    async deleteReleaseAsset({ asset_id }) {
      for (const r of releases) {
        const asset = r.assets.find((a) => a.id === asset_id);
        if (!asset) continue;
        r.assets = r.assets.filter((a) => a.id !== asset_id);
        calls.push(['delete', r.tag_name, asset.name, r.id]);
      }
      files.delete(asset_id);
    },
    async uploadReleaseAsset({ release_id, name, data }) {
      id = Math.max(id, ...files.keys());
      const r = releases.find((r) => r.id === release_id), a = { id: ++id, name, state: 'uploaded' };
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
test('publisher replaces a starter manifest after an interrupted upload', async () => {
  const current = release(1, '1.3.0', ['windows']);
  const github = mockApi([current]);
  const name = 'latest-windows-x86_64.json';
  const uploadAsset = github.rest.repos.uploadReleaseAsset;
  github.rest.repos.uploadReleaseAsset = async (input) => {
    const response = await uploadAsset(input);
    if (input.name === name) {
      response.data.state = 'starter';
      github.files.set(response.data.id, Buffer.alloc(0));
      throw new Error('interrupted manifest upload');
    }
    return response;
  };
  await assert.rejects(publish({ github, context }), /interrupted manifest upload/);
  assert.equal(current.draft, true);
  github.rest.repos.uploadReleaseAsset = uploadAsset;
  await publish({ github, context });
  assert.equal(current.draft, false);
  const manifests = current.assets.filter((asset) => asset.name === name);
  assert.equal(manifests.length, 1);
  assert.equal(manifests[0].state, 'uploaded');
  assert.equal(github.files.get(manifests[0].id).version, '1.3.0');
});
test('publisher skips incomplete fallbacks and uses the newest complete older manifests', async () => {
  const current = release(3, '1.4.0', ['windows']);
  const incomplete = release(2, '1.3.0', [], false);
  const names = ['latest.json', 'latest-linux-x86_64.json'];
  incomplete.assets.push(...names.map((name) => ({ name, state: 'starter', data: Buffer.alloc(0) })));
  const previous = release(1, '1.2.0', [], false);
  const linux = { version: '1.2.0', platforms: { 'linux-x86_64-appimage': { url: 'old-linux', signature: 'old' } } };
  previous.assets.push({ name: names[0], data: legacy }, { name: names[1], data: linux });
  const github = mockApi([current, incomplete, previous]);
  await publish({ github, context });
  assert.equal(current.draft, false);
  assert.deepEqual(github.files.get(current.assets.find((asset) => asset.name === names[0]).id), legacy);
  assert.deepEqual(github.files.get(current.assets.find((asset) => asset.name === names[1]).id), linux);
  assert(github.calls.every((call) => call[3] === current.id));
});
test('prepare handles creation conflict and prefers the existing completed canonical release', async () => {
  let lists = 0;
  const outputs = {};
  const version = require('../../crates/rookery-tauri/tauri.conf.json').version;
  const r = release(1, version, ['windows'], false);
  const github = mockApi([r]);
  const paginate = github.paginate;
  github.paginate = async (method, input) => method === 'releases' && ++lists === 1 ? [] : paginate(method, input);
  github.rest.repos.createRelease = async () => { throw Object.assign(new Error(), { status: 422 }); };
  await prepare({ github, context: { repo, ref: `refs/tags/v${version}`, sha: r.target_commitish }, core: { setOutput: (key, val) => outputs[key] = val }, platform: 'windows' });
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
    const copy = { id: next++, name: asset.name, state: 'uploaded' };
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
test('consolidation refuses a replaced installer before copying readiness', async () => {
  const current = release(1, '1.5.0', []);
  const github = mockApi([current, release(2, '1.5.0', ['windows'])]);
  const send = github.rest.repos.uploadReleaseAsset;
  github.rest.repos.uploadReleaseAsset = async input => {
    const response = await send(input);
    if (input.name.endsWith('.sig')) {
      const installer = current.assets.shift();
      await send({ ...input, name: installer.name, data: Buffer.from('another build') });
    }
    return response;
  };
  await assert.rejects(publish({ github, context }), /Conflicting release asset before readiness/);
  assert.equal(current.draft, true);
  assert(!current.assets.some(a => a.name === 'ready-windows.json'));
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
function windowsBuilder(t) {
  const current = release(1, '1.5.0', []);
  const github = mockApi([current]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rookery-builder-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const exe = path.join(dir, 'Rookery_1_x64-setup.exe');
  fs.writeFileSync(exe, 'installer');
  fs.writeFileSync(exe + '.sig', 'signed');
  const run = () => upload({ github, context: { repo, sha: current.target_commitish, ref: 'refs/tags/v1.5.0' },
    platform: 'windows', releaseId: current.id, artifactPaths: JSON.stringify([exe]) });
  return { current, github, exe, run };
}

test('builder retries preserve accepted files after a lost binary or marker response', async (t) => {
  for (const lost of ['Rookery_1_x64-setup.exe', 'ready-windows.json']) {
    const { current, github, run } = windowsBuilder(t);
    const send = github.rest.repos.uploadReleaseAsset;
    github.rest.repos.uploadReleaseAsset = async (input) => {
      const reply = await send(input);
      if (input.name === lost) throw new Error('response lost');
      return reply;
    };
    await assert.rejects(run(), /response lost/);
    const accepted = current.assets.find((asset) => asset.name === lost);
    github.rest.repos.uploadReleaseAsset = send;
    await run();
    assert(current.assets.includes(accepted));
    assert.equal(github.calls.filter(([action]) => action === 'delete').length, 0);
    assert.equal(current.assets.length, 3);
  }
});

test('builder refuses differing installer bytes after platform completion', async (t) => {
  const { github, exe, run } = windowsBuilder(t);
  await run();
  const before = github.calls.length;
  fs.writeFileSync(exe, 'different');
  await assert.rejects(run(), /Conflicting/);
  assert.equal(github.calls.length, before);
});

test('builder preserves a competing completed platform before replacing a partial build', async (t) => {
  const { current, github, exe, run } = windowsBuilder(t);
  await run();
  const ready = current.assets.pop();
  const before = github.calls.length;
  const list = github.paginate;
  let reads = 0;
  github.paginate = async (...args) => {
    if (++reads === 2) current.assets.push(ready);
    return list(...args);
  };
  fs.writeFileSync(exe, 'different');
  await assert.rejects(run(), /Conflicting/);
  assert.equal(github.calls.length, before);
});

test('builder refuses a wrong upload digest before marking a platform ready', async (t) => {
  const { current, github, run } = windowsBuilder(t);
  const send = github.rest.repos.uploadReleaseAsset;
  github.rest.repos.uploadReleaseAsset = async input => {
    const { data } = await send(input);
    return { data: { ...data, digest: 'sha256:' + '0'.repeat(64) } };
  };
  await assert.rejects(run(), /digest mismatch/);
  assert.deepEqual(current.assets.map(a => a.name), ['Rookery_1_x64-setup.exe']);
  github.rest.repos.uploadReleaseAsset = send;
  await run();
  assert.equal(current.assets.at(-1).name, 'ready-windows.json');
});

test('builder stops before readiness when an upload response reports a starter', async (t) => {
  const { current, github, run } = windowsBuilder(t);
  const send = github.rest.repos.uploadReleaseAsset;
  github.rest.repos.uploadReleaseAsset = async (input) => {
    const response = await send(input);
    if (input.name.endsWith('.exe')) response.data.state = 'starter';
    return response;
  };
  await assert.rejects(run(), /upload|Incomplete/i);
  assert.equal(current.assets.length, 1);
  github.rest.repos.uploadReleaseAsset = send;
  await run();
  assert.equal(current.assets.at(-1).name, 'ready-windows.json');
});

test('builder never marks a same-name replacement ready after the signature is accepted', async (t) => {
  const { current, github, run } = windowsBuilder(t);
  const send = github.rest.repos.uploadReleaseAsset;
  github.rest.repos.uploadReleaseAsset = async (input) => {
    const reply = await send(input);
    if (input.name.endsWith('.sig')) {
      const installer = current.assets.shift();
      await send({ ...input, name: installer.name, data: Buffer.from('another build') });
    }
    return reply;
  };
  await assert.rejects(run(), /Conflicting/);
  assert(!current.assets.some((asset) => asset.name === 'ready-windows.json'));
  github.rest.repos.uploadReleaseAsset = send;
  await run();
  assert.equal(current.assets.at(-1).name, 'ready-windows.json');
});

test('an interrupted starter upload can be retried before its platform is completed', async () => {
  const canonical = release(1, '1.3.0', ['ubuntu'], false), windows = release(2, '1.3.0', ['windows']);
  const exe = windows.assets.find((a) => a.name.endsWith('.exe')).name;
  canonical.assets.push({ name: exe, state: 'starter', data: Buffer.alloc(0) });
  const github = mockApi([canonical, windows]);
  await publish({ github, context });
  assert(canonical.assets.some((a) => a.name === 'ready-windows.json'));
  assert.equal(canonical.assets.filter((a) => a.name === exe).length, 1);
  assert.equal(canonical.assets.find((a) => a.name === exe).state, 'uploaded');
});

test('a starter readiness marker is ignored and a platform upload can finish on retry', async (t) => {
  const version = require('../../crates/rookery-tauri/tauri.conf.json').version;
  const current = release(1, version, []);
  const github = mockApi([current]), outputs = {};
  const buildContext = { repo, ref: `refs/tags/v${version}`, sha: current.target_commitish };
  const args = { github, context: buildContext, platform: 'windows' };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rookery-release-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const exe = path.join(dir, 'Rookery_1_x64-setup.exe');
  fs.writeFileSync(exe, 'installer');
  fs.writeFileSync(`${exe}.sig`, 'signed');
  const uploadArgs = { ...args, releaseId: current.id, artifactPaths: JSON.stringify([exe]) };
  const uploadAsset = github.rest.repos.uploadReleaseAsset;
  github.rest.repos.uploadReleaseAsset = async (input) => {
    if (input.name === 'ready-windows.json') {
      const { data: markerAsset } = await uploadAsset(input);
      markerAsset.state = 'starter';
      github.files.set(markerAsset.id, Buffer.alloc(0));
      throw new Error('interrupted marker upload');
    }
    return uploadAsset(input);
  };
  await assert.rejects(upload(uploadArgs), /interrupted marker upload/);
  github.rest.repos.uploadReleaseAsset = uploadAsset;

  const start = { ...args, core: { setOutput: (key, value) => outputs[key] = value } };
  await prepare(start);
  assert.equal(outputs.ready, 'false');
  await publish({ github, context });
  assert.equal(current.draft, true);
  await upload(uploadArgs);
  assert.equal(current.assets.filter((asset) => asset.name === 'ready-windows.json').length, 1);
  assert.equal(current.assets.find((asset) => asset.name === 'ready-windows.json').state, 'uploaded');
  await prepare(start);
  assert.equal(outputs.ready, 'true');
  const uploads = github.calls.length;
  await upload(uploadArgs);
  assert.equal(github.calls.length, uploads);
});

test('a starter marker on the canonical release can be recovered from a completed duplicate', async () => {
  const canonical = release(1, '1.3.0', []), windows = release(2, '1.3.0', ['windows']);
  canonical.assets.push({ name: 'ready-windows.json', state: 'starter', data: Buffer.alloc(0) });
  const github = mockApi([canonical, windows]);
  await publish({ github, context });
  assert.equal(canonical.draft, false);
  assert.equal(canonical.assets.filter((asset) => asset.name === 'ready-windows.json').length, 1);
  assert.equal(canonical.assets.find((asset) => asset.name === 'ready-windows.json').state, 'uploaded');
});

test('consolidation preserves a matching marker another writer completed during the copy', async () => {
  const canonical = release(1, '1.3.0', []), windows = release(2, '1.3.0', ['windows']);
  const github = mockApi([canonical, windows]);
  const name = 'ready-windows.json';
  const sourceMarker = github.files.get(windows.assets.find((asset) => asset.name === name).id);
  const completed = { ...sourceMarker, pub_date: '2025-12-28T00:00:00.000Z' };
  const uploadAsset = github.rest.repos.uploadReleaseAsset;
  let completedId;
  github.rest.repos.uploadReleaseAsset = async (input) => {
    const response = await uploadAsset(input);
    if (input.release_id === canonical.id && input.name.endsWith('.exe.sig')) {
      const { data } = await uploadAsset({ release_id: canonical.id, name, data: Buffer.from(JSON.stringify(completed)) });
      completedId = data.id;
    }
    return response;
  };
  await publish({ github, context });
  assert(completedId);
  assert.equal(canonical.assets.find((asset) => asset.name === name).id, completedId);
  assert.equal(canonical.draft, false);
});

test('malformed completed markers fail without writing release assets', async () => {
  const version = require('../../crates/rookery-tauri/tauri.conf.json').version;
  const current = release(1, version, ['windows']);
  current.assets.find((asset) => asset.name === 'ready-windows.json').data = Buffer.from('{');
  const github = mockApi([current]);
  const buildContext = { repo, ref: `refs/tags/v${version}`, sha: current.target_commitish };
  const args = { github, context: buildContext, platform: 'windows' };
  await assert.rejects(prepare({ ...args, core: { setOutput: () => assert.fail('prepare reported an output for a malformed marker') } }), /Invalid release marker/);
  await assert.rejects(upload({ ...args, releaseId: current.id, artifactPaths: '[]' }), /Invalid release marker/);
  await assert.rejects(publish({ github, context }), /Invalid release marker/);
  assert.equal(current.draft, true);
  assert.equal(github.calls.length, 0);
});

test('valid JSON with inconsistent build metadata fails closed in prepare', async () => {
  const version = require('../../crates/rookery-tauri/tauri.conf.json').version;
  const current = release(1, version, ['windows']);
  current.assets.find((asset) => asset.name === 'ready-windows.json').data.sha = 'other';
  const github = mockApi([current]);
  const buildContext = { repo, ref: `refs/tags/v${version}`, sha: current.target_commitish };
  await assert.rejects(prepare({ github, context: buildContext, platform: 'windows',
    core: { setOutput: () => assert.fail('prepare reported an output for a mismatched marker') } }), /does not match tagged release/);
  assert.equal(github.calls.length, 0);
});

test('a completed marker referencing a starter signature cannot publish', async () => {
  const current = release(1, '1.3.0', ['windows']);
  current.assets.find((asset) => asset.name.endsWith('.sig')).state = 'starter';
  const github = mockApi([current]);
  await assert.rejects(publish({ github, context }), /Incomplete signed build/);
  assert.equal(current.draft, true);
  assert.equal(github.calls.length, 0);
});

test('publisher rejects wrong asset digests and sizes before writing, then accepts corrected metadata', async () => {
  for (const [platform, suffix] of [['windows', '.exe'], ['macos', '.dmg'], ['ubuntu', '.deb.sig']]) {
    const current = release(1, '1.5.0', [platform]);
    const github = mockApi([current]);
    const asset = current.assets.find(a => a.name.endsWith(suffix));
    const bytes = github.files.get(asset.id);
    asset.digest = 'sha256:' + '0'.repeat(64);
    await assert.rejects(publish({ github, context }), /digest mismatch/);
    asset.digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
    asset.size = bytes.length + 1;
    await assert.rejects(publish({ github, context }), /size mismatch/);
    assert.deepEqual(github.calls, []);
    assert.equal(current.draft, true);
    asset.size = bytes.length;
    await publish({ github, context });
    assert.equal(current.draft, false);
  }
});

test('publisher checks actual update bytes before mutating a release', async () => {
  const current = release(1, '1.5.0', ['windows']);
  const github = mockApi([current]);
  await assert.rejects(publish({ github, context, verify: async (bytes, signature, version) => {
    assert.equal(bytes.toString(), 'binary:Rookery_1_x64-setup.exe');
    assert.equal(signature, 'signed');
    assert.equal(version, '1.5.0');
    throw new Error('Bad installer signature');
  } }), /Bad installer signature/);
  assert.deepEqual(github.calls, []);
  assert.equal(current.draft, true);
});

test('a valid signed installer cannot be swapped into a different target', () => {
  const r = release(1, '1.3.0', ['ubuntu']);
  const m = marker('ubuntu', '1.3.0', r.target_commitish);
  m.platforms['linux-x86_64-deb'] = m.platforms['linux-x86_64-appimage'];
  assert.throws(() => validateMarker(m, 'ubuntu', r, repo, new Set(r.assets.map(a => a.name))), /target/);
});

test('new Mac builds require one signed universal disk image before upload', () => {
  const bundles = [{ name: 'Rookery_universal.dmg' }, { name: 'Rookery.app.tar.gz' }];
  const signatures = { 'Rookery.app.tar.gz.sig': 'signed' };
  assert.throws(() => makeMarker('macos', '1.4.2', 'sha', bundles, signatures, repo), /Missing signature/);
  assert.doesNotThrow(() => makeMarker('macos', '1.4.1', 'sha', bundles, signatures, repo));
});

test('publication verifies first-install Mac bytes and refuses missing signatures or extra images', async () => {
  for (const problem of ['missing', 'changed', 'extra']) {
    const mac = release(1, '1.4.2', ['macos']);
    if (problem === 'missing') mac.assets = mac.assets.filter(a => !a.name.endsWith('.dmg.sig'));
    if (problem === 'changed') mac.assets.find(a => a.name.endsWith('.dmg')).data = Buffer.from('changed');
    if (problem === 'extra') {
      mac.assets[0].data.assets.push('other_universal.dmg');
      mac.assets.push({ name: 'other_universal.dmg', data: Buffer.from('other') });
    }
    const github = mockApi([mac]);
    await assert.rejects(publish({ github, context }), /DMG|binary:/);
    assert.equal(mac.draft, true);
    assert.deepEqual(github.calls, []);
  }
});

test('a second installer outside the verified marker blocks publication', async () => {
  for (const [platform, extra] of [['macos', 'other.DMG'], ['windows', 'other_x64-setup.exe'], ['ubuntu', 'other.deb'], ['ubuntu', 'other.AppImage']]) {
    const build = release(1, '1.4.2', [platform]);
    build.assets.unshift({ name: extra, data: Buffer.from('unverified') });
    const github = mockApi([build]);
    await assert.rejects(publish({ github, context }), /ambiguous installer/i);
    assert.deepEqual(github.calls, []);
    assert.equal(build.draft, true);
  }
});

test('the website waits for the publisher to verify a late platform on a public release', async () => {
  const { selectDownloads } = require('../../site/downloads.js');
  const current = release(1, '1.4.2', ['windows'], false);
  const previous = release(2, '1.4.1', ['macos'], false);
  const github = mockApi([current, previous]);
  const downloads = () => selectDownloads([current, previous]).downloads;
  await publish({ github, context });
  assert.equal(downloads().windows.version, '1.4.2');
  addPlatform(github, current, 'macos');
  const image = current.assets.find(a => a.name.endsWith('.dmg'));
  const signature = current.assets.find(a => a.name.endsWith('.dmg.sig'));
  github.files.set(signature.id, Buffer.from('invalid'));
  await assert.rejects(publish({ github, context }), /signed/);
  assert.equal(downloads().mac.version, '1.4.1');
  github.files.set(signature.id, Buffer.from('signed'));
  await publish({ github, context });
  assert.equal(downloads().mac.version, '1.4.2');
  for (const asset of [image, signature]) {
    const saved = asset.id;
    asset.id = 99999;
    assert.equal(downloads().mac.version, '1.4.1');
    asset.id = saved;
  }
});

test('a disappearing platform cannot publish an empty release or regress to a fallback', async () => {
  for (const platforms of [['windows'], ['windows', 'macos']]) {
    const current = release(1, '1.5.0', platforms);
    const github = mockApi([current]);
    const list = github.paginate;
    let reads = 0;
    github.paginate = async (method, input) => {
      const result = await list(method, input);
      return method === 'assets' && ++reads === 2 ? result.filter(a => a.name !== 'ready-windows.json') : result;
    };
    await assert.rejects(publish({ github, context }), /platform not visible/);
    assert.deepEqual(github.calls, []);
    assert.equal(current.draft, true);
    await publish({ github, context });
    assert.equal(current.draft, false);
    assert.ok(assetIds(current).has('latest-windows-x86_64.json'));
  }
});

test('publication refuses changed release files while writing manifests', async () => {
  for (const suffix of ['.dmg', '.app.tar.gz', '.dmg.sig', 'ready-macos.json']) {
    const current = release(1, '1.5.0', ['macos']);
    const github = mockApi([current]);
    const upload = github.rest.repos.uploadReleaseAsset;
    github.rest.repos.uploadReleaseAsset = async input => {
      const response = await upload(input);
      if (input.name === 'latest-darwin-aarch64.json') {
        const file = current.assets.find(a => a.name.endsWith(suffix));
        current.assets = current.assets.map(a => a === file ? { ...a, id: 999 } : a);
      }
      return response;
    };
    await assert.rejects(publish({ github, context }), /changed before publication/);
    assert.equal(current.draft, true);
    assert(!github.calls.some(([action, , name]) => action === 'upload' && !name.startsWith('latest')));
  }
});

test('publication waits for visible manifests before enabling installers and retries safely', async () => {
  const current = release(1, '1.4.2', ['windows']);
  const github = mockApi([current]);
  const upload = github.rest.repos.uploadReleaseAsset;
  const name = 'latest-windows-x86_64.json';
  github.rest.repos.uploadReleaseAsset = async input => {
    const response = await upload(input);
    if (input.name === name) current.assets = current.assets.filter(asset => asset.name !== name);
    return response;
  };
  await assert.rejects(publish({ github, context }), /not visible/);
  assert.equal(current.draft, true);
  github.rest.repos.uploadReleaseAsset = upload;
  await publish({ github, context });
  assert.equal(current.draft, false);
  assert.equal(current.assets.filter(asset => asset.name === name).length, 1);
});

function assetIds(r) {
  const ids = new Map(r.assets.map(asset => [asset.name, asset.id]));
  assert.equal(ids.size, r.assets.length, 'duplicate asset names');
  return ids;
}

test('lost publication response retries without promoting the older tag', async () => {
  const current = release(1, '1.4.2', ['windows']);
  const newer = release(2, '1.4.3', ['windows']);
  const github = mockApi([current, newer]);
  const update = github.rest.repos.updateRelease;
  github.rest.repos.updateRelease = async input => {
    await update(input);
    throw new Error('lost publication response');
  };
  await assert.rejects(publish({ github, context }), /lost publication response/);
  assert.equal(current.draft, false);
  const before = assetIds(current);
  newer.draft = false;
  github.rest.repos.updateRelease = update;
  await publish({ github, context });
  assert.equal(current.make_latest, 'false');
  assert.equal(newer.make_latest, 'true');
  assert.deepEqual(assetIds(current), before);
});

for (const state of ['absent', 'starter']) test(`a late platform restores the fallback when the manifest is ${state}`, async () => {
  const current = release(2, '1.4.2', ['windows'], false);
  const previous = release(1, '1.4.1', ['windows', 'macos'], false);
  const github = mockApi([current, previous]);
  await publish({ github, context });
  addPlatform(github, current, 'macos');
  const before = assetIds(current);
  const name = 'latest-darwin-aarch64.json';
  const fallback = github.files.get(before.get(name));
  assert.equal(fallback.version, '1.4.1');
  const upload = github.rest.repos.uploadReleaseAsset;
  github.rest.repos.uploadReleaseAsset = async input => {
    if (input.release_id === current.id && input.name === name && JSON.parse(input.data).version === '1.4.2') {
      if (state === 'starter') {
        const { data } = await upload(input);
        data.state = 'starter';
        github.files.delete(data.id);
      }
      throw new Error('replacement interrupted');
    }
    return upload(input);
  };
  await assert.rejects(publish({ github, context }), /replacement interrupted/);
  assert.equal(current.draft, false);
  assert.deepEqual(github.files.get(assetIds(current).get(name)), fallback);
  assert.deepEqual(current.assets.filter(a => !before.has(a.name)), []);
  github.rest.repos.uploadReleaseAsset = upload;
  await publish({ github, context });
  const after = assetIds(current);
  for (const [file, id] of before) {
    if (!file.startsWith('latest-darwin') && file !== 'latest.json') assert.equal(after.get(file), id);
  }
  const combined = github.files.get(after.get('latest.json'));
  assert.equal(combined.version, '1.4.2');
  for (const target of ['windows-x86_64', 'darwin-aarch64', 'darwin-x86_64']) {
    const manifest = github.files.get(after.get(`latest-${target}.json`));
    assert.equal(manifest.version, combined.version);
    assert.deepEqual(manifest.platforms[target], combined.platforms[target]);
  }
  assert.ok(after.size > before.size);
});

for (const state of ['uploaded', 'starter']) test(`a lost response preserves an accepted manifest first seen as ${state}`, async () => {
  const current = release(2, '1.4.2', ['windows'], false);
  const github = mockApi([current, release(1, '1.4.1', ['macos'], false)]);
  await publish({ github, context });
  addPlatform(github, current, 'macos');
  const name = 'latest-darwin-aarch64.json';
  const upload = github.rest.repos.uploadReleaseAsset;
  let acceptedId;
  github.rest.repos.uploadReleaseAsset = async input => {
    const response = await upload(input);
    if (input.release_id === current.id && input.name === name) {
      acceptedId = response.data.id;
      throw new Error('lost manifest response');
    }
    return response;
  };
  const list = github.paginate;
  let pending = state === 'starter';
  github.paginate = async (method, input) => {
    const result = await list(method, input);
    if (!pending || !acceptedId || method !== 'assets') return result;
    pending = false;
    return result.map(a => a.id === acceptedId ? { ...a, state: 'starter' } : a);
  };
  await assert.rejects(publish({ github, context }), /lost manifest response/);
  const accepted = assetIds(current).get(name);
  assert.equal(accepted, acceptedId);
  assert.equal(github.files.get(accepted).version, '1.4.2');
  github.rest.repos.uploadReleaseAsset = upload;
  await publish({ github, context });
  assert.equal(assetIds(current).get(name), accepted);
});

test('a signature replaced during the receipt write blocks draft promotion', async () => {
  const current = release(1, '1.5.0', ['windows']);
  const github = mockApi([current]);
  const upload = github.rest.repos.uploadReleaseAsset;
  github.rest.repos.uploadReleaseAsset = async input => {
    const response = await upload(input);
    if (github.files.get(response.data.id).installer) {
      current.assets = current.assets.map(a => a.name.endsWith('.sig') ? { ...a, id: 999 } : a);
    }
    return response;
  };
  await assert.rejects(publish({ github, context }), /changed before publication/);
  assert.equal(current.draft, true);
  assert(!github.calls.some(([action]) => action === 'update'));
});

test('a lost installer receipt response reuses the accepted receipt on retry', async () => {
  const current = release(1, '1.4.2', ['windows']);
  const github = mockApi([current]);
  const upload = github.rest.repos.uploadReleaseAsset;
  github.rest.repos.uploadReleaseAsset = async input => {
    const response = await upload(input);
    if (github.files.get(response.data.id).installer) throw new Error('lost receipt response');
    return response;
  };
  await assert.rejects(publish({ github, context }), /lost receipt response/);
  assert.equal(current.draft, true);
  const before = assetIds(current);
  github.rest.repos.uploadReleaseAsset = upload;
  await publish({ github, context });
  assert.deepEqual(assetIds(current), before);
  assert.equal(current.draft, false);
});
