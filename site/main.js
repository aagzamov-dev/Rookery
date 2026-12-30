// Rookery website: download links from the latest GitHub release, install steps after a download,
// the screen tour, copy buttons and the phone menu. No libraries, no tracking.
(() => {
  "use strict";

  const REPO = "aagzamov-dev/Rookery";
  const RELEASES = `https://github.com/${REPO}/releases/latest`;
  const $ = (s, root = document) => root.querySelector(s);
  const $$ = (s, root = document) => [...root.querySelectorAll(s)];

  // ------------------------------------------------------------ toast + copy

  const toast = $(".toast");
  let toastTimer = 0;
  function say(text) {
    toast.textContent = text;
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toast.hidden = true), 1800);
  }

  async function copy(text, done) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const t = document.createElement("textarea");
      t.value = text;
      t.setAttribute("readonly", "");
      t.style.position = "fixed";
      t.style.opacity = "0";
      document.body.append(t);
      t.select();
      document.execCommand("copy");
      t.remove();
    }
    say(done);
  }

  $$("[data-copy-link]").forEach((b) => b.addEventListener("click", () => copy(location.href.split("#")[0], "Link copied.")));

  // ------------------------------------------------------------ latest release

  const dialogs = { mac: $("#dlg-mac"), windows: $("#dlg-windows") };
  const fileLabels = $$("[data-file]").map(label => [label, label.textContent]);
  let requestId = 0;

  function showVersions({ latest, downloads }) {
    for (const [label, original] of fileLabels) {
      label.textContent = downloads[label.dataset.file]?.name || original;
    }
    $$("[data-version]").forEach(s => (s.textContent = latest ? `Latest version ${latest}` : "Latest version"));
    $$("[data-download-status]").forEach(s => {
      const download = downloads[s.dataset.downloadStatus];
      s.textContent = download
        ? `Version ${download.version}${download.version !== latest ? ` · ${latest} is building` : ""}`
        : "Download will appear when the build is ready";
    });
  }

  // GitHub reuses download URLs when an asset is replaced. Leave the HTML
  // links pointing to Releases and resolve direct downloads only on click.
  async function refreshDownloads(platform) {
    const id = ++requestId;
    let releases = [];
    try {
      const response = await fetch(`https://api.github.com/repos/${REPO}/releases?per_page=100`, {
        headers: { Accept: "application/vnd.github+json" },
        cache: "no-store",
        signal: AbortSignal.timeout(10000),
      });
      if (response.ok) releases = await response.json();
    } catch { /* Offline and rate-limited visitors can still open Releases. */ }
    if (id !== requestId) return;
    const selection = globalThis.RookeryDownloads.selectDownloads(Array.isArray(releases) ? releases : []);
    showVersions(selection);
    if (platform) location.assign(selection.downloads[platform]?.url || RELEASES);
  }

  refreshDownloads();
  window.addEventListener("pagehide", () => { requestId++; });
  window.addEventListener("pageshow", event => {
    if (event.persisted) refreshDownloads();
  });

  $$("[data-dl], [data-dl-again]").forEach(a =>
    a.addEventListener("click", event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      const dialog = dialogs[a.dataset.dl];
      if (dialog && !dialog.open && typeof dialog.showModal === "function") dialog.showModal();
      refreshDownloads(a.dataset.dl || a.dataset.dlAgain);
    }),
  );

  Object.values(dialogs).forEach((d) => {
    if (!d) return;
    $$("[data-close]", d).forEach((b) => b.addEventListener("click", () => d.close()));
    // A click on the dimmed area closes it.
    d.addEventListener("click", (e) => e.target === d && d.close());
  });

  // ------------------------------------------------------------ phones

  const ua = navigator.userAgent;
  // iPads report themselves as a Mac with a touch screen.
  const phone = /Android|iPhone|iPod|iPad/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  if (phone) $$(".phone-note").forEach((n) => (n.hidden = false));

  const menu = $(".nav-menu");
  const navLinks = $("#nav-links");
  menu.addEventListener("click", () => {
    const open = navLinks.classList.toggle("open");
    menu.setAttribute("aria-expanded", String(open));
  });
  $$("a", navLinks).forEach((a) =>
    a.addEventListener("click", () => {
      navLinks.classList.remove("open");
      menu.setAttribute("aria-expanded", "false");
    }),
  );

  // ------------------------------------------------------------ the tour (slider)

  const track = $(".tour-track");
  const slides = $$(".slide", track);
  const tabs = $$(".tour-tabs [data-slide]");
  let current = 0;

  function show(i, smooth = true) {
    current = (i + slides.length) % slides.length;
    track.scrollTo({ left: current * track.clientWidth, behavior: smooth ? "smooth" : "auto" });
    mark(current);
  }
  function mark(i) {
    tabs.forEach((t, j) => t.setAttribute("aria-selected", String(j === i)));
    const tab = tabs[i];
    if (tab && tab.parentElement.scrollWidth > tab.parentElement.clientWidth) {
      tab.scrollIntoView({ block: "nearest", inline: "center", behavior: "smooth" });
    }
  }

  tabs.forEach((t) => t.addEventListener("click", () => show(Number(t.dataset.slide))));
  $(".tour-arrow.prev").addEventListener("click", () => show(current - 1));
  $(".tour-arrow.next").addEventListener("click", () => show(current + 1));
  track.addEventListener("keydown", (e) => {
    if (e.key === "ArrowRight") {
      e.preventDefault();
      show(current + 1);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      show(current - 1);
    }
  });

  // Swiping (touch or trackpad) moves the selected tab along.
  let raf = 0;
  track.addEventListener("scroll", () => {
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => {
      const i = Math.round(track.scrollLeft / track.clientWidth);
      if (i !== current) {
        current = i;
        mark(i);
      }
    });
  });
  window.addEventListener("resize", () => show(current, false));
})();
