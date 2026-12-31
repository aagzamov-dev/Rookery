const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { verifyUpdate } = require('./verify.cjs');
const { receiptName } = require('../../site/downloads.js');
const path = require('node:path');

const TARGETS = {
  windows: ['windows-x86_64'],
  macos: ['darwin-aarch64', 'darwin-x86_64'],
  ubuntu: ['linux-x86_64'],
};
const markerName = (platform) => `ready-${platform}.json`;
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
function checkAssetBytes(asset, bytes) {
  if (asset.size != null && asset.size !== bytes.length) throw new Error(`Release asset size mismatch: ${asset.name}`);
  // Older assets may lack a digest. The publisher still verifies their signatures.
  if (asset.digest != null && asset.digest !== 'sha256:' + createHash('sha256').update(bytes).digest('hex')) {
    throw new Error(`Release asset digest mismatch: ${asset.name}`);
  }
}
async function readBytes(github, repo, asset) {
  const { data } = await github.rest.repos.getReleaseAsset({ ...repo, asset_id: asset.id, headers: { accept: 'application/octet-stream' } });
  let bytes;
  if (typeof data === 'string' || data instanceof ArrayBuffer) bytes = Buffer.from(data);
  else if (ArrayBuffer.isView(data)) bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  else throw new Error(`Invalid binary release asset response: ${asset.name}`);
  checkAssetBytes(asset, bytes);
  return bytes;
}
function canonicalRelease(group) {
  if (!group.length) return undefined;
  if (new Set(group.map((r) => r.target_commitish)).size !== 1) throw new Error('Same release tag has conflicting commits');
  const published = group.filter((r) => !r.draft);
  if (published.length > 1) throw new Error('Same release tag has multiple public releases');
  return published[0] || [...group].sort((a, b) => a.id - b.id)[0];
}
async function putAsset(github, repo, release, name, data, marker) {
  const list = await assets(github, repo, release);
  const existing = list.find((a) => a.name === name);
  // Another builder may have completed this platform since the previous upload.
  const completed = await readReadyMarker(github, repo, release, marker.platform, list);
  if (completed) requireMatchingMarker(completed, marker);
  if (existing?.state === 'uploaded' && (await readBytes(github, repo, existing)).equals(data)) return existing;
  if (completed) throw new Error(`Conflicting release asset: ${name}`);
  if (existing) {
    if (!['starter', 'uploaded'].includes(existing.state)) throw new Error(`Unexpected release asset state for ${name}`);
    // Comparing an installer can take time. Recheck readiness immediately before deletion.
    const latest = await assets(github, repo, release);
    if (await readReadyMarker(github, repo, release, marker.platform, latest)) throw new Error(`Conflicting release asset: ${name}`);
    await github.rest.repos.deleteReleaseAsset({ ...repo, asset_id: existing.id });
  }
  return uploadAsset(github, repo, release, name, data);
}
async function uploadAsset(github, repo, release, name, data) {
  const { data: asset } = await github.rest.repos.uploadReleaseAsset({ ...repo, release_id: release.id, name, data,
    headers: { 'content-type': name.endsWith('.json') ? 'application/json' : 'application/octet-stream', 'content-length': data.length } });
  if (asset?.state !== 'uploaded' || asset.name !== name) throw new Error(`Incomplete upload: ${name}`);
  checkAssetBytes(asset, data);
  return asset;
}
async function putJson(github, repo, release, name, data) {
  const lookup = async () => (await assets(github, repo, release)).find(a => a.name === name);
  const existing = await lookup();
  // A failed upload can leave a starter asset with no JSON payload.
  const previous = existing?.state === 'uploaded' ? await readJson(github, repo, existing) : undefined;
  if (JSON.stringify(previous) === JSON.stringify(data)) return existing;
  const send = value => uploadAsset(github, repo, release, name, Buffer.from(JSON.stringify(value, null, 2)));
  try {
    if (existing) await github.rest.repos.deleteReleaseAsset({ ...repo, asset_id: existing.id });
    return await send(data);
  } catch (error) {
    // A public platform may still be serving the fallback. Never overwrite a successful
    // replacement whose response was lost, or a competing writer's asset.
    if (!release.draft && previous && name.startsWith('latest')) {
      try {
        let current = await lookup();
        if (current?.state === 'starter') {
          const id = current.id;
          current = await lookup();
          if (current?.id === id && current.state === 'starter') {
            await github.rest.repos.deleteReleaseAsset({ ...repo, asset_id: id });
            current = await lookup();
          }
        }
        if (!current) await send(previous);
      } catch (recovery) {
        throw new AggregateError([error, recovery], `Replacement and fallback recovery failed for ${name}`);
      }
    }
    throw error;
  }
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
  let releases = await allReleases(github, repo);
  let release = canonicalRelease(releases.filter((r) => r.tag_name === tag));
  if (!release) {
    const previous = releases.filter((r) => !r.draft && !r.prerelease && versionOf(r.tag_name) && compareVersions(versionOf(r.tag_name), version) < 0)
      .sort((a, b) => compareVersions(versionOf(b.tag_name), versionOf(a.tag_name)))[0];
    let created;
    try {
      created = (await github.rest.repos.createRelease({ ...repo, tag_name: tag, target_commitish: context.sha,
        name: `Rookery ${tag}`, body: releaseNotes(version, previous && versionOf(previous.tag_name)), draft: true, prerelease: false })).data;
    } catch (e) {
      if (e.status !== 422) throw e;
    }
    // GitHub can successfully create duplicate drafts for one tag. Prefer a published
    // release, otherwise the earliest draft; the publisher consolidates any unavoidable race.
    releases = await allReleases(github, repo);
    if (created && !releases.some((r) => r.id === created.id)) releases.push(created);
    release = canonicalRelease(releases.filter((r) => r.tag_name === tag));
    if (!release) throw new Error('Release was not visible after creation; retry this platform.');
  }
  if (release.target_commitish !== context.sha) throw new Error('Release commit does not match this tagged build.');
  const list = await assets(github, repo, release);
  const ready = Boolean(await readReadyMarker(github, repo, release, platform, list));
  core.setOutput('release-id', release.id);
  core.setOutput('version', version);
  core.setOutput('ready', String(ready));
}
// Already published builds through 1.4.1 shipped without detached DMG signatures.
const requiresSignedInstallers = (version) => compareVersions(version, '1.4.1') > 0;
function universalDmg(names) {
  const images = names.filter((name) => name.endsWith('.dmg'));
  if (images.length !== 1 || !images[0].endsWith('_universal.dmg')) throw new Error('Expected one universal DMG');
  return images[0];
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
    const image = universalDmg(uploaded.map(a => a.name));
    if (requiresSignedInstallers(version) && !signatures[image + '.sig']?.trim()) throw new Error('Missing signature for DMG');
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
  const list = await assets(github, repo, release);
  const completed = await readReadyMarker(github, repo, release, platform, list);
  const paths = JSON.parse(artifactPaths);
  const bundles = paths.filter((p) => /\.(exe|dmg|AppImage|deb|app\.tar\.gz)$/.test(p));
  const signatures = {}, uploaded = [];
  const files = new Map();
  // Validate every bundle/signature before uploading. A marker is written LAST, so interrupted uploads are never advertised.
  for (const file of bundles) {
    const name = path.basename(file);
    if (files.has(name)) throw new Error(`Conflicting local bundles: ${name}`);
    uploaded.push({ name });
    files.set(name, file);
    if (fs.existsSync(file + '.sig')) {
      signatures[name + '.sig'] = fs.readFileSync(file + '.sig', 'utf8');
      files.set(name + '.sig', file + '.sig');
    }
  }
  const marker = makeMarker(platform, version, context.sha, uploaded, signatures, repo);
  validateMarker(marker, platform, release, repo, new Set(files.keys()));
  if (completed) requireMatchingMarker(completed, marker);
  const accepted = new Map();
  for (const [name, file] of files) {
    const data = name.endsWith('.sig') ? Buffer.from(signatures[name]) : fs.readFileSync(file);
    if (completed) {
      const asset = list.find((a) => a.name === name && a.state === 'uploaded');
      if (!asset || !(await readBytes(github, repo, asset)).equals(data)) throw new Error(`Conflicting release asset: ${name}`);
    } else {
      const asset = await putAsset(github, repo, release, name, data, marker);
      accepted.set(name, asset.id);
    }
  }
  if (!completed) await putReadyMarker(github, repo, release, marker, accepted);
}
function validateMarker(marker, platform, release, repo, assetNames) {
  if (!marker || typeof marker !== 'object' || Array.isArray(marker)) throw new Error('Invalid release marker payload');
  if (marker.platform !== platform || marker.version !== versionOf(release.tag_name) || marker.tag !== release.tag_name || marker.sha !== release.target_commitish) throw new Error('Build marker does not match tagged release');
  if (typeof marker.pub_date !== 'string' || !Number.isFinite(Date.parse(marker.pub_date))) throw new Error('Invalid release marker date');
  const expected = platform === 'ubuntu' ? ['linux-x86_64-appimage', 'linux-x86_64-deb'] : TARGETS[platform];
  if (!marker.platforms || Object.keys(marker.platforms).sort().join() !== [...expected].sort().join()) throw new Error('Unexpected updater targets');
  for (const [target, entry] of Object.entries(marker.platforms)) {
    const prefix = `https://github.com/${repo.owner}/${repo.repo}/releases/download/${release.tag_name}/`;
    if (!entry || typeof entry.url !== 'string' || !entry.url.startsWith(prefix) || typeof entry.signature !== 'string' || !entry.signature.trim()) throw new Error('Invalid updater entry');
    const name = decodeURIComponent(entry.url.slice(prefix.length));
    const suffix = platform === 'windows' ? '_x64-setup.exe' : platform === 'macos' ? '.app.tar.gz'
      : target.endsWith('-deb') ? '.deb' : '.AppImage';
    if (!name.endsWith(suffix) || !Array.isArray(marker.assets) || !marker.assets.includes(name)
      || entry.url !== prefix + encodeURIComponent(name)) throw new Error('Unexpected installer for updater target');
    if (!assetNames.has(name) || !assetNames.has(`${name}.sig`)) throw new Error('Incomplete signed build');
  }
  if (!Array.isArray(marker.assets) || !marker.assets.length || marker.assets.some((name) => !assetNames.has(name))) throw new Error('Incomplete installer assets');
  if (platform === 'macos' && requiresSignedInstallers(marker.version) && !assetNames.has(universalDmg(marker.assets) + '.sig')) {
    throw new Error('Missing DMG signature');
  }
  const bundle = platform === 'windows' ? /\.exe$/ : platform === 'macos' ? /\.(dmg|app\.tar\.gz)$/ : /\.(deb|AppImage)$/;
  if (marker.assets.some((name) => typeof name !== 'string' || /[\\/]/.test(name) || !bundle.test(name))) throw new Error('Unexpected installer asset name');
}
// The website selects by suffix from the full release, including assets
// outside the marker. For each download there must be only one choice.
function installerChoices(marker, list) {
  if (!requiresSignedInstallers(marker.version)) return [];
  const patterns = {
    windows: [/_x64-setup\.exe$/i],
    macos: [/\.dmg$/i],
    ubuntu: [/\.deb$/i, /\.AppImage$/i],
  };
  return patterns[marker.platform].map(pattern => {
    const matches = list.filter(asset => pattern.test(asset.name));
    if (matches.length !== 1 || !marker.assets.includes(matches[0].name)) {
      throw new Error(`Ambiguous installer for ${marker.platform}`);
    }
    return matches[0];
  });
}
function uploadedAssetNames(list) {
  return new Set(list.filter((asset) => asset.state === 'uploaded').map((asset) => asset.name));
}
async function readReadyMarker(github, repo, release, platform, list) {
  const name = markerName(platform);
  const asset = list.find((entry) => entry.name === name);
  // GitHub can leave a starter record when an upload fails. It has no marker to read.
  if (!asset || asset.state === 'starter') return;
  if (asset.state !== 'uploaded') throw new Error(`Unexpected release asset state for ${name}: ${asset.state}`);
  let marker;
  try {
    marker = await readJson(github, repo, asset);
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(`Invalid release marker JSON: ${name}`, { cause: error });
    throw error;
  }
  validateMarker(marker, platform, release, repo, uploadedAssetNames(list));
  return marker;
}
function requireMatchingMarker(existing, marker) {
  if (JSON.stringify(existing.platforms) !== JSON.stringify(marker.platforms)
    || JSON.stringify(existing.assets) !== JSON.stringify(marker.assets)
    || existing.sha !== marker.sha || existing.version !== marker.version) throw new Error(`Conflicting completed platform: ${marker.platform}`);
}
async function putReadyMarker(github, repo, release, marker, accepted) {
  const list = await assets(github, repo, release);
  // Never endorse a same-name replacement that appeared between binary and signature uploads.
  for (const [name, id] of accepted) {
    if (!list.some(asset => asset.name === name && asset.id === id && asset.state === 'uploaded')) {
      throw new Error(`Conflicting release asset before readiness: ${name}`);
    }
  }
  const existing = await readReadyMarker(github, repo, release, marker.platform, list);
  if (existing) {
    requireMatchingMarker(existing, marker);
    return;
  }
  validateMarker(marker, marker.platform, release, repo, uploadedAssetNames(list));
  const name = markerName(marker.platform);
  const starter = list.find((asset) => asset.name === name && asset.state === 'starter');
  if (starter) await github.rest.repos.deleteReleaseAsset({ ...repo, asset_id: starter.id });
  await uploadAsset(github, repo, release, name, Buffer.from(JSON.stringify(marker, null, 2)));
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
async function completedPlatforms(github, repo, source, verifyAsset) {
  const assetsOnRelease = await assets(github, repo, source);
  const list = assetsOnRelease.filter((asset) => asset.state === 'uploaded');
  const result = [];
  for (const platform of Object.keys(TARGETS)) {
    const marker = await readReadyMarker(github, repo, source, platform, assetsOnRelease);
    if (!marker) continue;
    const installers = installerChoices(marker, list);
    if (platform === 'macos' && requiresSignedInstallers(marker.version)) {
      const image = universalDmg(marker.assets);
      const signature = await readBytes(github, repo, list.find(a => a.name === image + '.sig'));
      await verifyAsset(list.find(a => a.name === image), signature.toString('utf8').trim(), marker.version);
    }
    for (const entry of Object.values(marker.platforms)) {
      const name = decodeURIComponent(new URL(entry.url).pathname.split('/').pop());
      const signature = await readBytes(github, repo, list.find((a) => a.name === `${name}.sig`));
      if (signature.toString('utf8').trim() !== entry.signature.trim()) throw new Error(`Signature does not match marker: ${name}`);
      await verifyAsset(list.find((asset) => asset.name === name), entry.signature.trim(), marker.version);
    }
    result.push({ marker, list, source, installers });
  }
  return result;
}
async function consolidatePlatform(github, repo, canonical, completed) {
  const { marker, list, source } = completed;
  if (source.id === canonical.id) return;
  const canonicalAssets = await assets(github, repo, canonical);
  const existingMarker = await readReadyMarker(github, repo, canonical, marker.platform, canonicalAssets);
  if (existingMarker) requireMatchingMarker(existingMarker, marker);
  const names = new Set(marker.assets);
  const accepted = new Map();
  for (const entry of Object.values(marker.platforms)) {
    const name = decodeURIComponent(new URL(entry.url).pathname.split('/').pop());
    names.add(name); names.add(`${name}.sig`);
  }
  for (const name of marker.assets) if (list.some((a) => a.name === `${name}.sig`)) names.add(`${name}.sig`);
  for (const name of names) {
    const original = list.find((a) => a.name === name);
    const data = await readBytes(github, repo, original);
    let existing = canonicalAssets.find((a) => a.name === name);
    if (existing?.state === 'starter' && !existingMarker) {
      // GitHub leaves an empty starter asset after some failed uploads. It is not a completed binary.
      await github.rest.repos.deleteReleaseAsset({ ...repo, asset_id: existing.id });
      existing = undefined;
    }
    if (existing) {
      const current = await readBytes(github, repo, existing);
      if (!current.equals(data)) throw new Error(`Conflicting release asset: ${name}`);
      accepted.set(name, existing.id);
      continue;
    }
    // Never replace completed binaries. A partially completed copy is safe to retry
    // because existing bytes are compared before reusing them; readiness is copied last.
    const asset = await uploadAsset(github, repo, canonical, name, data);
    accepted.set(name, asset.id);
  }
  if (!existingMarker) await putReadyMarker(github, repo, canonical, marker, accepted);
}
function checkPublicationAssets(visible, verifiedPlatforms, expected) {
  const uploaded = visible.filter(a => a.state === 'uploaded');
  const ids = new Map(uploaded.map(a => [a.name, a.id]));
  for (const { marker } of verifiedPlatforms) installerChoices(marker, uploaded);
  for (const [name, id] of expected) {
    if (ids.get(name) !== id) throw new Error(`Release asset changed before publication: ${name}`);
  }
}
async function publish({ github, context, verify = verifyUpdate }) {
  const repo = context.repo;
  const event = context.payload.workflow_run;
  if (context.eventName === 'workflow_dispatch') {
    const repository = context.payload.repository;
    if (repository?.full_name !== `${repo.owner}/${repo.repo}` || context.ref !== `refs/heads/${repository.default_branch}`) throw new Error('Manual publication must run on the trusted default branch');
  } else {
    if (!event || (event.event !== 'push' && event.event !== 'workflow_dispatch')) return;
    if (event.head_repository?.full_name !== `${repo.owner}/${repo.repo}`) throw new Error('Untrusted build repository');
  }
  const releases = await allReleases(github, repo);
  // One asset can appear under both Mac architectures and again after consolidation.
  // Cache only within this run. Replacing an asset gives it a new GitHub ID.
  const verified = new Set();
  const verifyAsset = async (asset, signature, version) => {
    const key = JSON.stringify([asset.id, signature, version]);
    if (verified.has(key)) return;
    await verify(await readBytes(github, repo, asset), signature, version);
    verified.add(key);
  };
  // Reconcile ALL tags: GitHub coalesces pending publisher runs. Within each tag,
  // builders can race and create separate drafts, so only the canonical release publishes.
  const tags = [...new Set(releases.filter((r) => !r.prerelease && versionOf(r.tag_name)).map((r) => r.tag_name))]
    .sort((a, b) => compareVersions(versionOf(a), versionOf(b)));
  for (const tag of tags) {
    const group = releases.filter((r) => !r.prerelease && r.tag_name === tag);
    const release = canonicalRelease(group);
    const completed = [];
    for (const source of group) completed.push(...await completedPlatforms(github, repo, source, verifyAsset));
    if (!completed.length) continue;
    for (const platform of completed) await consolidatePlatform(github, repo, release, platform);
    // Consolidation assigns new asset IDs. Only the verified canonical copies
    // should enable first installs, even when a late build is already public.
    const verifiedPlatforms = await completedPlatforms(github, repo, release, verifyAsset);
    for (const { marker } of completed) {
      const copy = verifiedPlatforms.find(p => p.marker.platform === marker.platform);
      if (!copy) throw new Error(`Completed platform not visible: ${marker.platform}`);
      requireMatchingMarker(copy.marker, marker);
    }
    const expected = new Map();
    for (const { marker, list } of verifiedPlatforms) {
      const names = new Set([markerName(marker.platform), ...marker.assets, ...marker.assets.map(name => name + '.sig')]);
      for (const asset of list) if (names.has(asset.name)) expected.set(asset.name, asset.id);
    }
    const markers = verifiedPlatforms.map(({ marker }) => ({ ...marker, notes: release.body }));
    const version = versionOf(release.tag_name);
    const older = releases.filter((r) => !r.draft && !r.prerelease && versionOf(r.tag_name) && compareVersions(versionOf(r.tag_name), version) < 0)
      .sort((a, b) => compareVersions(versionOf(b.tag_name), versionOf(a.tag_name)));
    const previous = {};
    // Seed pending platforms with genuine previous versions. Legacy releases only have latest.json.
    for (const old of older) {
      const oldAssets = await assets(github, repo, old);
      for (const asset of oldAssets.filter((a) => /^latest(?:-(windows-x86_64|darwin-aarch64|darwin-x86_64|linux-x86_64))?\.json$/.test(a.name))) {
        if (asset.state === 'uploaded' && !previous[asset.name]) previous[asset.name] = await readJson(github, repo, asset);
      }
      const legacy = previous['latest.json'];
      if (legacy) for (const target of Object.values(TARGETS).flat()) {
        if (!previous[manifestName(target)] && legacy.platforms?.[target]) previous[manifestName(target)] = { ...legacy, platforms: { [target]: legacy.platforms[target] } };
      }
      if (Object.values(TARGETS).flat().every((t) => previous[manifestName(t)]) && previous['latest.json']) break;
    }
    const manifests = manifestsFor(markers, previous);
    for (const [name, manifest] of Object.entries(manifests)) await putJson(github, repo, release, name, manifest);
    // GitHub can acknowledge a write before it appears in the release asset list.
    const visible = await assets(github, repo, release);
    checkPublicationAssets(visible, verifiedPlatforms, expected);
    for (const [name, manifest] of Object.entries(manifests)) {
      const asset = visible.find(a => a.name === name && a.state === 'uploaded');
      if (!asset || JSON.stringify(await readJson(github, repo, asset)) !== JSON.stringify(manifest)) {
        throw new Error(`Expected release manifest not visible: ${name}`);
      }
      expected.set(name, asset.id);
    }
    for (const { installers, list } of verifiedPlatforms) {
      for (const file of installers) {
        const signature = list.find(a => a.name === file.name + '.sig');
        const receipt = receiptName(version, file, signature);
        if (!receipt) throw new Error('Missing verified installer asset IDs');
        const asset = await putJson(github, repo, release, receipt, { version, installer: file.id, signature: signature.id });
        expected.set(receipt, asset.id);
      }
    }
    checkPublicationAssets(await assets(github, repo, release), verifiedPlatforms, expected);
    const newerPublished = releases.some((r) => !r.draft && !r.prerelease && versionOf(r.tag_name) && compareVersions(versionOf(r.tag_name), version) > 0);
    await github.rest.repos.updateRelease({ ...repo, release_id: release.id, draft: false, make_latest: newerPublished ? 'false' : 'true' });
    release.draft = false;
  }
}
module.exports = { TARGETS, manifestName, versionOf, compareVersions, releaseNotes, makeMarker, validateMarker, manifestsFor, prepare, upload, publish };
