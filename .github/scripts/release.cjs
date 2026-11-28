const fs = require('node:fs');
const path = require('node:path');

const TARGETS = {
  windows: ['windows-x86_64'],
  macos: ['darwin-aarch64', 'darwin-x86_64'],
  ubuntu: ['linux-x86_64'],
};
const MARKER = /^ready-(windows|macos|ubuntu)\.json$/;
const manifestName = (target) => `latest-${target}.json`;
const versionOf = (tag) => /^v(\d+\.\d+\.\d+)$/.exec(tag)?.[1];
function compareVersions(a, b) {
  const aa = a.split('.').map(Number), bb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (aa[i] !== bb[i]) return aa[i] - bb[i];
  return 0;
}
function releaseNotes(version, since) {
  const changelog = fs.readFileSync('docs/CHANGELOG.md', 'utf8');
  const sections = changelog.split(/^## /m).slice(1);
  const start = sections.findIndex((s) => s.split('\n')[0].trim() === version);
  const changes = [];
  for (const section of sections.slice(start < 0 ? sections.length : start)) {
    const [heading, ...body] = section.split('\n');
    if (heading.trim() === since) break;
    if (changes.length && !since) break;
    changes.push(`${changes.length ? `### ${heading}\n` : ''}${body.join('\n').trim()}`);
  }
  return fs.readFileSync('.github/release-notes.md', 'utf8')
    .replaceAll('{{VERSION}}', version).replaceAll('{{TAG}}', `v${version}`)
    .replace('{{CHANGES}}', changes.join('\n\n') || 'See docs/CHANGELOG.md.');
}
async function assets(github, repo, release) {
  return github.paginate(github.rest.repos.listReleaseAssets, { ...repo, release_id: release.id, per_page: 100 });
}
async function readJson(github, repo, asset) {
  const { data } = await github.rest.repos.getReleaseAsset({ ...repo, asset_id: asset.id, headers: { accept: 'application/octet-stream' } });
  // Octokit parses application/json assets even when octet-stream was requested.
  if (typeof data === 'string') return JSON.parse(data);
  if (data instanceof ArrayBuffer) return JSON.parse(Buffer.from(data).toString('utf8'));
  if (ArrayBuffer.isView(data)) return JSON.parse(Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8'));
  if (data && typeof data === 'object') return data;
  throw new Error('Invalid JSON release asset response');
}
async function putAsset(github, repo, release, name, data) {
  const existing = (await assets(github, repo, release)).find((a) => a.name === name);
  // Shared JSON files are written by the serialized publisher only. Completed binaries are immutable.
  if (existing) await github.rest.repos.deleteReleaseAsset({ ...repo, asset_id: existing.id });
  await github.rest.repos.uploadReleaseAsset({ ...repo, release_id: release.id, name, data,
    headers: { 'content-type': name.endsWith('.json') ? 'application/json' : 'application/octet-stream', 'content-length': data.length } });
}
async function putJson(github, repo, release, name, data) {
  const existing = (await assets(github, repo, release)).find((a) => a.name === name);
  if (existing && JSON.stringify(await readJson(github, repo, existing)) === JSON.stringify(data)) return;
  await putAsset(github, repo, release, name, Buffer.from(JSON.stringify(data, null, 2)));
}
async function allReleases(github, repo) {
  return github.paginate(github.rest.repos.listReleases, { ...repo, per_page: 100 });
}
async function prepare({ github, context, core, platform }) {
  if (!TARGETS[platform]) throw new Error('Unknown platform');
  const version = JSON.parse(fs.readFileSync('crates/rookery-tauri/tauri.conf.json', 'utf8')).version;
  const tag = `v${version}`;
  if (!versionOf(tag) || context.ref !== `refs/tags/${tag}`) throw new Error('Run this workflow on the tag matching the app version (vX.Y.Z).');
  const repo = context.repo;
  let release;
  try { release = (await github.rest.repos.getReleaseByTag({ ...repo, tag })).data; }
  catch (e) {
    if (e.status !== 404) throw e;
    const previous = (await allReleases(github, repo)).filter((r) => !r.draft && !r.prerelease && versionOf(r.tag_name) && compareVersions(versionOf(r.tag_name), version) < 0)
      .sort((a, b) => compareVersions(versionOf(b.tag_name), versionOf(a.tag_name)))[0];
    try {
      release = (await github.rest.repos.createRelease({ ...repo, tag_name: tag, target_commitish: context.sha,
        name: `Rookery ${tag}`, body: releaseNotes(version, previous && versionOf(previous.tag_name)), draft: true, prerelease: false })).data;
    } catch (e) {
      // Another platform may have created the shared draft while this one was preparing.
      if (e.status !== 422) throw e;
      release = (await github.rest.repos.getReleaseByTag({ ...repo, tag })).data;
    }
  }
  if (release.target_commitish !== context.sha) throw new Error('Release commit does not match this tagged build.');
  const ready = (await assets(github, repo, release)).some((a) => a.name === `ready-${platform}.json`);
  core.setOutput('release-id', release.id);
  core.setOutput('version', version);
  core.setOutput('ready', String(ready));
}
function makeMarker(platform, version, sha, uploaded, signatures, repo) {
  const pick = (pattern) => {
    const asset = uploaded.find((a) => pattern.test(a.name));
    if (!asset) throw new Error(`Missing ${platform} bundle: ${pattern}`);
    const signature = signatures[`${asset.name}.sig`]?.trim();
    if (!signature) throw new Error(`Missing signature for ${asset.name}`);
    return { url: `https://github.com/${repo.owner}/${repo.repo}/releases/download/v${version}/${encodeURIComponent(asset.name)}`, signature };
  };
  let platforms;
  if (platform === 'windows') platforms = { 'windows-x86_64': pick(/_x64-setup\.exe$/) };
  else if (platform === 'macos') {
    if (!uploaded.some((a) => /_universal\.dmg$/.test(a.name))) throw new Error('Missing universal DMG');
    const update = pick(/\.app\.tar\.gz$/);
    platforms = { 'darwin-aarch64': update, 'darwin-x86_64': update };
  } else if (platform === 'ubuntu') platforms = {
    'linux-x86_64-appimage': pick(/\.AppImage$/),
    'linux-x86_64-deb': pick(/\.deb$/),
  };
  else throw new Error('Unknown platform');
  return { version, tag: `v${version}`, sha, platform, platforms, assets: uploaded.map((a) => a.name), pub_date: new Date().toISOString() };
}
async function upload({ github, context, platform, releaseId, artifactPaths }) {
  const repo = context.repo;
  const release = (await github.rest.repos.getRelease({ ...repo, release_id: Number(releaseId) })).data;
  const version = versionOf(release.tag_name);
  if (!version || release.target_commitish !== context.sha) throw new Error('Invalid build release');
  if ((await assets(github, repo, release)).some((a) => a.name === `ready-${platform}.json`)) return;
  const paths = JSON.parse(artifactPaths);
  const bundles = paths.filter((p) => /\.(exe|dmg|AppImage|deb|app\.tar\.gz)(\.sig)?$/.test(p));
  const signatures = {}, uploaded = [];
  // Validate every bundle/signature before uploading. A marker is written LAST, so interrupted uploads are never advertised.
  for (const file of bundles.filter((p) => !p.endsWith('.sig'))) {
    uploaded.push({ name: path.basename(file) });
    const sig = `${file}.sig`;
    if (fs.existsSync(sig)) signatures[path.basename(sig)] = fs.readFileSync(sig, 'utf8');
  }
  const marker = makeMarker(platform, version, context.sha, uploaded, signatures, repo);
  const files = new Map();
  for (const file of bundles) files.set(path.basename(file), file);
  for (const file of bundles.filter((p) => !p.endsWith('.sig'))) if (fs.existsSync(`${file}.sig`)) files.set(path.basename(`${file}.sig`), `${file}.sig`);
  for (const [name, file] of files) await putAsset(github, repo, release, name, fs.readFileSync(file));
  await putJson(github, repo, release, `ready-${platform}.json`, marker);
}
function validateMarker(marker, platform, release, repo, assetNames) {
  if (marker.platform !== platform || marker.version !== versionOf(release.tag_name) || marker.tag !== release.tag_name || marker.sha !== release.target_commitish) throw new Error('Build marker does not match tagged release');
  const expected = platform === 'ubuntu' ? ['linux-x86_64-appimage', 'linux-x86_64-deb'] : TARGETS[platform];
  if (!marker.platforms || Object.keys(marker.platforms).sort().join() !== [...expected].sort().join()) throw new Error('Unexpected updater targets');
  for (const entry of Object.values(marker.platforms)) {
    const prefix = `https://github.com/${repo.owner}/${repo.repo}/releases/download/${release.tag_name}/`;
    if (typeof entry.url !== 'string' || !entry.url.startsWith(prefix) || typeof entry.signature !== 'string' || !entry.signature.trim()) throw new Error('Invalid updater entry');
    const name = decodeURIComponent(entry.url.slice(prefix.length));
    if (!assetNames.has(name) || !assetNames.has(`${name}.sig`)) throw new Error('Incomplete signed build');
  }
  if (!Array.isArray(marker.assets) || !marker.assets.length || marker.assets.some((name) => !assetNames.has(name))) throw new Error('Incomplete installer assets');
}
function manifestsFor(markers, previous = {}) {
  const result = { ...previous };
  for (const marker of markers) {
    const manifest = { version: marker.version, notes: marker.notes || '', pub_date: marker.pub_date, platforms: marker.platforms };
    for (const target of TARGETS[marker.platform]) result[manifestName(target)] = manifest;
  }
  const windows = markers.find((m) => m.platform === 'windows');
  const macos = markers.find((m) => m.platform === 'macos');
  // Old clients have a single-version endpoint: do not announce old binaries as a new version.
  if (windows && macos) result['latest.json'] = { version: windows.version, notes: windows.notes || '', pub_date: windows.pub_date,
    platforms: Object.assign({}, ...markers.map((m) => m.platforms)) };
  return result;
}
async function publish({ github, context }) {
  const repo = context.repo;
  const event = context.payload.workflow_run;
  if (event.event !== 'push' && event.event !== 'workflow_dispatch') return;
  if (event.head_repository?.full_name !== `${repo.owner}/${repo.repo}`) throw new Error('Untrusted build repository');
  const releases = await allReleases(github, repo);
  // Reconcile ALL tags, not just this event: GitHub coalesces pending publisher runs.
  // Old-to-new order also refreshes pending-platform fallbacks when an older slow build arrives.
  const current = releases.filter((r) => !r.prerelease && versionOf(r.tag_name))
    .sort((a, b) => compareVersions(versionOf(a.tag_name), versionOf(b.tag_name)));
  for (const release of current) {
    const list = await assets(github, repo, release), names = new Set(list.map((a) => a.name));
    const markers = [];
    for (const asset of list) {
      const match = MARKER.exec(asset.name);
      if (!match) continue;
      const marker = await readJson(github, repo, asset);
      validateMarker(marker, match[1], release, repo, names);
      markers.push({ ...marker, notes: release.body });
    }
    if (!markers.length) continue;
    const version = versionOf(release.tag_name);
    const older = releases.filter((r) => !r.draft && !r.prerelease && versionOf(r.tag_name) && compareVersions(versionOf(r.tag_name), version) < 0)
      .sort((a, b) => compareVersions(versionOf(b.tag_name), versionOf(a.tag_name)));
    const previous = {};
    // Seed pending platforms with genuine previous versions. Legacy releases only have latest.json.
    for (const old of older) {
      const oldAssets = await assets(github, repo, old);
      for (const asset of oldAssets.filter((a) => /^latest(?:-(windows-x86_64|darwin-aarch64|darwin-x86_64|linux-x86_64))?\.json$/.test(a.name))) {
        if (!previous[asset.name]) previous[asset.name] = await readJson(github, repo, asset);
      }
      const legacy = previous['latest.json'];
      if (legacy) for (const target of Object.values(TARGETS).flat()) {
        if (!previous[manifestName(target)] && legacy.platforms?.[target]) previous[manifestName(target)] = { ...legacy, platforms: { [target]: legacy.platforms[target] } };
      }
      if (Object.values(TARGETS).flat().every((t) => previous[manifestName(t)]) && previous['latest.json']) break;
    }
    const manifests = manifestsFor(markers, previous);
    for (const [name, manifest] of Object.entries(manifests)) await putJson(github, repo, release, name, manifest);
    const newerPublished = releases.some((r) => !r.draft && !r.prerelease && versionOf(r.tag_name) && compareVersions(versionOf(r.tag_name), version) > 0);
    await github.rest.repos.updateRelease({ ...repo, release_id: release.id, draft: false, make_latest: newerPublished ? 'false' : 'true' });
    release.draft = false;
  }
}
module.exports = { TARGETS, manifestName, versionOf, compareVersions, releaseNotes, makeMarker, validateMarker, manifestsFor, prepare, upload, publish };
