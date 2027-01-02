// Rookery website: download links from the latest GitHub release, install steps after a download,
// the screen tour, copy buttons and the phone menu. No libraries, no tracking.
(() => {
  "use strict";

  const REPO = "aagzamov-dev/Rookery";
  const RELEASES = `https://github.com/${REPO}/releases/latest`;
  const ANDROID = `https://github.com/${REPO}/releases?q=android-v`;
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
    $$("[data-version]").forEach(s => (s.textContent = latest ? `Desktop v${latest}` : "Desktop releases"));
    const apk = downloads.android;
    const androidVersion = apk && apk.version + (apk.beta ? "-beta" : "");
    $$("[data-android-version]").forEach(s => (s.textContent = apk ? `Android v${androidVersion}` : "Android releases"));
    $$("[data-android-notes]").forEach(a => (a.href = apk?.notes || ANDROID));
    $$("[data-beta]").forEach(b => (b.hidden = apk?.beta === false));
    $$("[data-download-status]").forEach(s => {
      const download = downloads[s.dataset.downloadStatus];
      if (s.dataset.downloadStatus === "android") {
        s.textContent = apk ? `Version ${androidVersion} · ARM64 APK` : "See available APKs on GitHub";
        return;
      }
      s.textContent = download
        ? `Version ${download.version}${download.version !== latest ? ` · ${latest} is building` : ""}`
        : "Download will appear when the build is ready";
    });
  }

  // GitHub reuses download URLs when an asset is replaced. Leave the HTML
  // links pointing to Releases and resolve direct downloads only on click.
  async function refreshDownloads(platform) {
    const id = ++requestId;
    const releases = [];
    let selection = { latest: "", downloads: {} };
    try {
      const signal = AbortSignal.timeout(10000);
      for (let page = 1; ; page++) {
        const response = await fetch(`https://api.github.com/repos/${REPO}/releases?per_page=100&page=${page}`, {
          headers: { Accept: "application/vnd.github+json" }, cache: "no-store", signal,
        });
        if (!response.ok || id !== requestId) break;
        const batch = await response.json();
        if (!Array.isArray(batch) || id !== requestId) break;
        releases.push(...batch);
        selection = globalThis.RookeryDownloads.selectDownloads(releases);
        if (batch.length < 100 || (selection.latest && selection.downloads.android)) break;
      }
    } catch { /* Keep results from completed pages if GitHub becomes unavailable. */ }
    if (id !== requestId) return;
    showVersions(selection);
    if (platform) location.assign(selection.downloads[platform]?.url || (platform === "android" ? ANDROID : RELEASES));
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
  const phone = /iPhone|iPod|iPad/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  if (phone) $$(".phone-note").forEach((n) => (n.hidden = false));

  const preferred = /Android/i.test(ua) ? "android" : phone ? "" :
    /Macintosh/i.test(ua) ? "mac" : /Linux/i.test(ua) ? "ubuntu" : "windows";
  $$(".dl-buttons").forEach(group => {
    const button = $(`[data-dl="${preferred}"]`, group);
    if (!button) return;
    button.classList.replace("btn-outline", "btn-primary");
    $$(".sr-only", button).forEach(span => span.classList.remove("sr-only"));
    group.prepend(button);
  });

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
  const tabList = $(".tour-tabs");
  const tabs = $$("[role='tab']", tabList);
  let current = 0;

  function show(i) {
    const next = (i + slides.length) % slides.length;
    track.scrollLeft = next * track.clientWidth;
    mark(next);
  }

  function mark(i) {
    if (i === current) return;
    tabs[current].setAttribute("aria-selected", "false");
    tabs[current].tabIndex = -1;
    slides[current].setAttribute("aria-hidden", "true");

    current = i;
    const tab = tabs[i];
    tab.setAttribute("aria-selected", "true");
    tab.tabIndex = 0;
    slides[i].removeAttribute("aria-hidden");
    if (viewer.open) renderPreview();

    const bounds = tabList.getBoundingClientRect();
    const tabBounds = tab.getBoundingClientRect();
    if (tabBounds.left < bounds.left + 4 || tabBounds.right > bounds.right - 4) {
      tabList.scrollLeft += tabBounds.left - bounds.left - (bounds.width - tabBounds.width) / 2;
    }
  }

  tabs.forEach((tab, i) => {
    tab.addEventListener("click", () => show(i));
    tab.addEventListener("keydown", (e) => {
      let next;
      switch (e.key) {
        case "ArrowRight": next = i + 1; break;
        case "ArrowLeft": next = i - 1; break;
        case "Home": next = 0; break;
        case "End": next = tabs.length - 1; break;
        default: return;
      }
      e.preventDefault();
      show(next);
      tabs[current].focus({ preventScroll: true });
    });
  });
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

  // Keep one full-size image in the dialog, even when opening it from a feature.
  const viewer = $(".viewer");
  const imageBox = $(".viewer-image", viewer);
  const expand = $(".expand");
  function renderPreview() {
    const image = $("img", slides[current]).cloneNode();
    image.loading = "eager";
    imageBox.replaceChildren(image);
    imageBox.classList.remove("zoomed");
    $("#viewer-title").textContent = `${tabs[current].textContent} · ${current + 1} / ${slides.length}`;
  }
  function openPreview() {
    renderPreview();
    viewer.showModal();
  }
  if (typeof viewer.showModal === "function" && $("img", track)) {
    expand.hidden = false;
    expand.addEventListener("click", openPreview);
    track.addEventListener("click", e => {
      if (e.target.matches("img")) openPreview();
    });
    const play = $("[data-play]", viewer);
    let timer;
    function stopTour() {
      window.clearInterval(timer);
      timer = undefined;
      play.textContent = "▶";
      play.setAttribute("aria-label", "Play tour");
    }
    play.addEventListener("click", () => {
      if (timer) return stopTour();
      imageBox.classList.remove("zoomed");
      play.textContent = "Ⅱ";
      play.setAttribute("aria-label", "Pause tour");
      timer = window.setInterval(() => show(current + 1), 4000);
    });
    viewer.addEventListener("close", stopTour);
    viewer.addEventListener("click", e => { if (e.target !== play) stopTour(); });
    document.addEventListener("visibilitychange", () => { if (document.hidden) stopTour(); });
    $("[data-prev]", viewer).addEventListener("click", () => show(current - 1));
    $("[data-next]", viewer).addEventListener("click", () => show(current + 1));
    $("[data-close]", viewer).addEventListener("click", () => viewer.close());
    viewer.addEventListener("click", e => {
      if (e.target === viewer) viewer.close();
    });
    viewer.addEventListener("keydown", e => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      stopTour();
      show(current + (e.key === "ArrowRight" ? 1 : -1));
    });
    imageBox.addEventListener("click", () => imageBox.classList.toggle("zoomed"));
    $$(".card h3").forEach(heading => {
      const name = heading.textContent;
      const index = tabs.findIndex(tab => tab.textContent === (name === "Server logins" ? "Server login" : name));
      if (index < 0) return;
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = name;
      button.setAttribute("aria-label", `Preview ${name}`);
      button.addEventListener("click", () => {
        show(index);
        openPreview();
      });
      heading.replaceChildren(button);
    });
  }

  // Swiping (touch or trackpad) moves the selected tab along.
  let raf = 0;
  track.addEventListener("scroll", () => {
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => {
      const i = Math.round(track.scrollLeft / track.clientWidth);
      if (slides[i]) mark(i);
    });
  });
  window.addEventListener("resize", () => show(current));
})();
