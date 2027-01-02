// Pure download selection shared by the page and its regression tests.
(function (root) {
  "use strict";
  const platforms = { windows: /_x64-setup\.exe$/i, mac: /\.dmg$/i, ubuntu: /\.deb$/i, appimage: /\.AppImage$/i };
  const marker = { windows: "windows", mac: "macos", ubuntu: "ubuntu", appimage: "ubuntu" };
  function compareVersions(left, right) {
    const a = left.replace(/^v/, "").split(".").map(Number);
    const b = right.replace(/^v/, "").split(".").map(Number);
    return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  }
  // The publisher uses the same name after verifying the exact GitHub assets.
  function receiptName(version, file, signature) {
    if (!Number.isSafeInteger(file.id) || !Number.isSafeInteger(signature?.id)) return null;
    return `verified-${version}-${file.id}-${signature.id}-${file.name}.json`;
  }
  // Android publishes separately, including beta tags that GitHub excludes from Latest.
  function selectAndroid(releases) {
    let best;
    for (const release of releases) {
      const match = /^android-v(\d{1,3}\.\d{1,3}\.\d{1,3})(-beta)?$/.exec(release?.tag_name);
      if (!match || release.draft !== false || !Array.isArray(release.assets)) continue;
      const version = match[1];
      const beta = !!match[2];
      if (beta !== release.prerelease) continue;
      const order = best ? compareVersions(version, best.version) : 1;
      if (order < 0 || (order === 0 && beta)) continue;
      const files = release.assets.filter(a => a?.name === "Rookery-arm64.apk");
      const file = files[0];
      if (files.length !== 1 || file.state !== "uploaded" || !/^sha256:[a-f0-9]{64}$/.test(file.digest)) continue;
      const base = "https://github.com/aagzamov-dev/Rookery/releases/";
      best = { version, beta, name: file.name, notes: base + "tag/" + release.tag_name,
        url: base + "download/" + release.tag_name + "/" + file.name };
    }
    return best;
  }
  function selectDownloads(releases) {
    const stable = releases.filter((r) => !r.draft && !r.prerelease && /^v?\d+\.\d+\.\d+$/.test(r.tag_name || ""))
      .sort((a, b) => compareVersions(b.tag_name, a.tag_name));
    const latest = stable[0]?.tag_name.replace(/^v/, "") || "";
    const downloads = {};
    for (const [platform, pattern] of Object.entries(platforms)) {
      for (const release of stable) {
        const assets = release.assets || [];
        const complete = assets.filter(a => !a.state || a.state === "uploaded");
        const signed = compareVersions(release.tag_name, "1.4.1") > 0;
        const ready = complete.some(a => a.name === `ready-${marker[platform]}.json`);
        if (!ready && (signed || assets.some(a => /^ready-.*\.json$/.test(a.name)))) continue;
        const candidates = complete.filter(a => pattern.test(a.name));
        if (candidates.length !== 1) continue;
        const [file] = candidates;
        const version = release.tag_name.replace(/^v/, "");
        if (signed) {
          const receipt = receiptName(version, file, complete.find(a => a.name === file.name + ".sig"));
          if (!receipt || !complete.some(a => a.name === receipt)) continue;
        }
        downloads[platform] = { url: file.browser_download_url, name: file.name, version };
        break;
      }
    }
    const android = selectAndroid(releases);
    if (android) downloads.android = android;
    return { latest, downloads };
  }
  // Recheck on every download. GitHub can replace an asset at the same URL.
  async function fetchDownloads(fetchPage = fetch) {
    const releases = [];
    let selection = selectDownloads(releases);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
      for (let page = 1; ; page++) {
        const response = await fetchPage(`https://api.github.com/repos/aagzamov-dev/Rookery/releases?per_page=100&page=${page}`, {
          headers: { Accept: "application/vnd.github+json" }, cache: "no-store", signal: controller.signal,
        });
        if (!response.ok) break;
        const batch = await response.json();
        if (!Array.isArray(batch)) break;
        releases.push(...batch);
        selection = selectDownloads(releases);
        const { downloads } = selection;
        if (batch.length < 100 || (downloads.android && Object.keys(platforms).every(key => downloads[key]))) break;
      }
    } catch {
      // Use only completed pages. Missing platforms link to GitHub Releases.
    } finally {
      clearTimeout(timeout);
    }
    return selection;
  }
  if (typeof module !== "undefined" && module.exports) module.exports = { selectDownloads, receiptName, fetchDownloads };
  else root.RookeryDownloads = { selectDownloads, fetchDownloads };
})(globalThis);
