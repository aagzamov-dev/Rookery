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
    return { latest, downloads };
  }
  if (typeof module !== "undefined" && module.exports) module.exports = { selectDownloads, receiptName };
  else root.RookeryDownloads = { selectDownloads };
})(globalThis);
