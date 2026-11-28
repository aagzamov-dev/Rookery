// Pure download selection shared by the page and its regression tests.
(function (root) {
  "use strict";
  const platforms = { windows: /_x64-setup\.exe$/i, mac: /\.dmg$/i, ubuntu: /\.deb$/i, appimage: /\.AppImage$/i };
  const marker = { windows: "windows", mac: "macos", ubuntu: "ubuntu", appimage: "ubuntu" };
  function selectDownloads(releases) {
    const stable = releases.filter((r) => !r.draft && !r.prerelease && /^v?\d+\.\d+\.\d+$/.test(r.tag_name || ""))
      .sort((a, b) => {
        const aa = a.tag_name.replace(/^v/, "").split(".").map(Number), bb = b.tag_name.replace(/^v/, "").split(".").map(Number);
        for (let i = 0; i < 3; i++) if (aa[i] !== bb[i]) return bb[i] - aa[i];
        return 0;
      });
    const latest = stable[0]?.tag_name.replace(/^v/, "") || "";
    const downloads = {};
    for (const [platform, pattern] of Object.entries(platforms)) {
      for (const release of stable) {
        const assets = release.assets || [];
        if (assets.some((a) => /^ready-.*\.json$/.test(a.name)) && !assets.some((a) => a.name === `ready-${marker[platform]}.json`)) continue;
        const file = assets.find((a) => pattern.test(a.name) && (!a.state || a.state === "uploaded"));
        if (!file) continue;
        downloads[platform] = { url: file.browser_download_url, name: file.name, version: release.tag_name.replace(/^v/, "") };
        break;
      }
    }
    return { latest, downloads };
  }
  if (typeof module !== "undefined" && module.exports) module.exports = { selectDownloads };
  else root.RookeryDownloads = { selectDownloads };
})(globalThis);
