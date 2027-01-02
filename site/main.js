"use strict";
const $ = (s) => document.querySelector(s),
  $$ = (s) => Array.from(document.querySelectorAll(s));
const icons = window.RookeryIcons;
const reduced = matchMedia("(prefers-reduced-motion:reduce)");
const icon = (name) => icons[name] || "";
$$("[data-i]").forEach((el) => (el.innerHTML = icon(el.dataset.i)));
const gallery = [
  [
    "Dashboard",
    "dashboard",
    "Check CPU, memory and disk usage across your servers.",
  ],
  [
    "Terminal",
    "terminal",
    "Keep multiple SSH shells and tmux sessions in one workspace.",
  ],
  [
    "Files",
    "files",
    "Move files with SFTP and follow your terminal’s working directory.",
  ],
  [
    "Editor",
    "editor",
    "Open remote files, edit them in place and review changes.",
  ],
  ["Docker", "docker", "Compare container health, resource use and logs."],
  [
    "Databases",
    "sql-table",
    "Filter rows and pin tables in PostgreSQL, MySQL or MariaDB.",
  ],
  [
    "Logins",
    "server-login",
    "Manage a private login or share an identity across servers.",
  ],
  [
    "Settings",
    "settings",
    "Choose a theme and adjust the density of your workspace.",
  ],
];
const desktop = [
  [
    "Dashboard",
    "dashboard",
    "Select a server to inspect its health, or search by name in the sidebar.",
  ],
  [
    "Overview",
    "overview",
    "Compare CPU, memory and disk activity for the selected server.",
  ],
  [
    "Terminal",
    "terminal",
    "Click the shell and type help, uptime or docker ps. Commands use sample data.",
  ],
  ["Files", "files", "Browse the sample folders and open a text file."],
  [
    "Editor",
    "editor",
    "Try editing the sample Compose file. Reset clears your changes.",
  ],
  [
    "Search",
    "search",
    "Search the sample files for shop or 8080. Select a match to open that line in the editor.",
  ],
  [
    "Git",
    "git",
    "Review a diff, stage a file or try a local commit in the sample repository.",
  ],
  ["Docker", "docker", "Select a container to inspect its status and logs."],
  [
    "Database",
    "sql-table",
    "Run the sample query and inspect the result rows.",
  ],
  [
    "Appearance",
    "settings",
    "Select a theme to change colors across the workspace.",
  ],
];
const android = [
  [
    "Server health",
    "Overview",
    "Check CPU, memory and disk usage before opening a shell.",
  ],
  [
    "Servers",
    "Servers",
    "Find a host by group and refresh its saved snapshot.",
  ],
  [
    "Terminal",
    "Terminal",
    "Use Ctrl, Esc and arrow keys above the phone keyboard.",
  ],
  ["Docker", "Docker", "Check running containers and review their logs."],
  ["Logs", "Logs", "Search the system journal from your phone."],
  [
    "Snippets",
    "Snippets",
    "Preview a saved command before sending it to a shell.",
  ],
  [
    "Settings",
    "Settings",
    "Choose a battery threshold and set the refresh interval.",
  ],
];
const frame = $(".bezel iframe"),
  tour = $("#tour"),
  light = $("#light"),
  play = $("#play");
frame.src = "demos/android.html";
function fitPhone() {
  const box = $(".bezel");
  frame.style.transform =
    "scale(" +
    Math.min((box.clientWidth * 0.958) / 382, (box.clientHeight * 0.98) / 808) +
    ")";
}
new ResizeObserver(fitPhone).observe($(".bezel"));
fitPhone();
let mobile = false,
  slide = 0,
  timer,
  fullIndex = 0;
function animate(el, cls = "pop") {
  if (reduced.matches) return;
  el.classList.remove(cls);
  void el.offsetWidth;
  el.classList.add(cls);
}
const desk = $("#desk"),
  box = $(".deskbox");
let ready = false,
  loading = false,
  requested,
  desktopPage = 0,
  phonePage = 0;
let launchTimeout;
function launch() {
  tour.classList.add("live");
  if (ready || loading) return;
  loading = true;
  box.classList.add("loading");
  $(".deskbox span").textContent = "Opening sample workspace…";
  desk.src = "demos/desktop.html";
  launchTimeout = setTimeout(() => {
    loading = false;
    stop();
    $(".deskbox span").textContent =
      "Couldn’t load the demo. Select Reset to try again.";
  }, 30000);
}
function controls() {
  play.innerHTML = icon(timer ? "Pause" : "Play");
  play.setAttribute("aria-label", timer ? "Pause tour" : "Play tour");
  const guide = $("#guidedTour");
  guide.setAttribute("aria-pressed", !!timer);
  guide.innerHTML = timer
    ? icon("Pause") + "Pause tour"
    : icon("Play") + "Guided tour";
  $("#explore").setAttribute(
    "aria-pressed",
    !timer && (mobile || tour.classList.contains("live")),
  );
}
function stop() {
  clearInterval(timer);
  timer = 0;
  controls();
}
function autoplay() {
  if (timer) return stop();
  if (slide === (mobile ? android : desktop).length - 1) slide = 0;
  show(slide);
  timer = setInterval(() => {
    if (!mobile && !ready) return;
    if (slide + 1 === (mobile ? android : desktop).length) return stop();
    show(slide + 1);
  }, 6000);
  controls();
}
function expand(wide) {
  tour.classList.toggle("wide", wide);
  const b = $("#wide");
  b.innerHTML = icon(wide ? "Shrink" : "Expand");
  b.title = wide ? "Exit expanded preview" : "Expand preview";
  b.setAttribute("aria-label", b.title);
  if (wide && !mobile) launch();
  controls();
}
window.addEventListener("message", (e) => {
  const data = e.data;
  if (e.source === desk.contentWindow && data?.ready) {
    clearTimeout(launchTimeout);
    ready = true;
    loading = false;
    box.classList.remove("loading");
    desk.contentWindow.postMessage(requested || desktop[desktopPage][1], "*");
    return;
  }
  if (e.source !== (mobile ? frame : desk).contentWindow) return;
  if (data?.escape) expand(false);
  if (data?.interact || data?.touched) {
    requested = null;
    stop();
  }
  if (!data?.screen) return;
  if (!mobile && requested && data.screen !== requested) return;
  if (!mobile) requested = null;
  const index = (mobile ? android : desktop).findIndex(
    (item) => item[1] === data.screen,
  );
  if (index >= 0 && index !== slide) show(index, true);
});
function show(i, fromApp = false) {
  const items = mobile ? android : desktop;
  slide = (i + items.length) % items.length;
  const [title, key, desc] = items[slide];
  if (mobile) {
    phonePage = slide;
    $("#mobile-title").textContent = title;
    $("#mobile-desc").textContent = desc;
    if (!fromApp) frame.contentWindow.postMessage(key, "*");
  } else {
    desktopPage = slide;
    if (!fromApp) {
      requested = key;
      launch();
      box.scrollLeft = 0;
      if (ready) desk.contentWindow.postMessage(key, "*");
    }
  }
  controls();
  $("#slide-title").textContent = title;
  $("#slide-text").textContent = desc;
  $("#count").textContent =
    String(slide + 1).padStart(2, "0") +
    " / " +
    String(items.length).padStart(2, "0");
  $(".progress div").style.width = ((slide + 1) * 100) / items.length + "%";
  const tabs = mobile ? $("#mobile-tabs") : $("#tabs");
  Array.from(tabs.children).forEach((t, j) =>
    t.setAttribute("aria-pressed", j === slide),
  );
  const selected = tabs.children[slide];
  tabs.scrollLeft =
    selected.offsetLeft -
    tabs.offsetLeft -
    (tabs.clientWidth - selected.offsetWidth) / 2;
}
function mode(isPhone) {
  stop();
  mobile = isPhone;
  frame.inert = !mobile;
  tour.classList.toggle("android", mobile);
  $$("[data-mode]").forEach((b) =>
    b.setAttribute("aria-pressed", (b.dataset.mode === "android") === mobile),
  );

  fitPhone();
  show(mobile ? phonePage : desktopPage, true);
  animate($("#stage"), "enter");
}
for (const [items, selector] of [
  [desktop, "#tabs"],
  [android, "#mobile-tabs"],
]) {
  items.forEach(([title], i) => {
    const b = document.createElement("button");
    b.textContent = title;
    b.onclick = () => {
      stop();
      show(i);
    };
    $(selector).append(b);
  });
}
$$("[data-mode]").forEach(
  (b) => (b.onclick = () => mode(b.dataset.mode === "android")),
);
$$("[data-mobile]").forEach(
  (a) =>
    (a.onclick = (e) => {
      e.preventDefault();
      mode(true);
      tour.scrollIntoView();
    }),
);
$("#start").onclick = (e) => {
  e.preventDefault();
  stop();
  slide = 0;
  autoplay();
  tour.scrollIntoView();
};
$("#guidedTour").onclick = () => {
  if (timer) return stop();
  slide = 0;
  autoplay();
  tour.scrollIntoView();
};
$("#explore").onclick = $(".monitor button").onclick = () => {
  stop();
  if (!mobile && !ready) show(slide);
  tour.scrollIntoView();
};
$("#wide").onclick = () => expand(!tour.classList.contains("wide"));
$("#reset").onclick = () => {
  stop();
  if (mobile) {
    frame.src = "demos/android.html";
    show(0, true);
  } else if (!loading) {
    ready = false;
    show(0);
  }
};

play.onclick = autoplay;
document.addEventListener("visibilitychange", () => {
  if (document.hidden) stop();
});
new IntersectionObserver(([entry]) => {
  if (!entry.isIntersecting) stop();
}).observe(tour);
function zoomAt(i) {
  stop();
  fullIndex = (i + gallery.length) % gallery.length;
  const [name, key] = gallery[fullIndex];
  $("#light strong").textContent = name;
  $(".zoom").classList.remove("big");
  $(".zoom img").src = `screenshots/${key}.png`;
  $(".zoom img").alt = name;
  if (!light.open) light.showModal();
}

$(".zoom").onclick = () => $(".zoom").classList.toggle("big");
function step(n) {
  if (light.open) zoomAt(fullIndex + n);
  else {
    stop();
    show(slide + n);
  }
}
$$("[data-step]").forEach((b) => (b.onclick = () => step(+b.dataset.step)));
document.addEventListener("keydown", (e) => {
  if (
    (light.open || tour.contains(e.target)) &&
    ["ArrowLeft", "ArrowRight"].includes(e.key)
  ) {
    e.preventDefault();
    step(e.key === "ArrowLeft" ? -1 : 1);
  }
  if (e.key === "Escape") {
    expand(false);
    menu(false);
    choices(false);
  }
});
let touch;
$("#stage").addEventListener("touchstart", (e) => (touch = e.touches[0]), {
  passive: true,
});
$("#stage").addEventListener(
  "touchend",
  (e) => {
    if (!touch || mobile || ready) return;
    const dx = touch.clientX - e.changedTouches[0].clientX;
    if (
      Math.abs(dx) > 65 &&
      Math.abs(touch.clientY - e.changedTouches[0].clientY) < 40
    )
      step(dx > 0 ? 1 : -1);
  },
  { passive: true },
);
mode(false);

// Scripted examples only. The interactive shell lives in the desktop tour.
const samples = {
  "docker ps":
    "NAME          STATUS       PORT\nshop-api      Up 3 hours   8080\nshop-nginx    Up 3 hours    443\nshop-redis    Up 2 days    6379",
  uptime: "14:32:08 up 41 days, 3 users\nload average: 0.23, 0.18, 0.16",
  "df -h /":
    "Filesystem  Size  Used  Avail  Use%\n/dev/vda1    80G   32G    48G   40%",
  "git status -sb":
    "## main...origin/main\n M docker-compose.yml\n M nginx/shop.conf",
  "ls -1": "app\nconfig\ndocker-compose.yml\nnginx\npublic",
  "free -h":
    "       total  used  available\nMem:   8 GiB  3 GiB     5 GiB\nSwap:  2 GiB    0 B     2 GiB",
  "curl -s localhost:8080/health": '{"status":"ok","uptime":10842}',
  "git log -3 --oneline":
    "a77ef21 Update shop image\n5c91a03 Add health check\n7ef35ba Tune proxy timeouts",
  "systemctl is-active nginx": "active",
  "docker logs --tail 3 shop-api":
    "14:32:01 GET /health  200  2ms\n14:32:04 GET /orders  200  8ms\n14:32:08 GET /shop    200  6ms",
};
const output = $("#output"),
  typed = $("#typed"),
  result = $("#result"),
  nextPrompt = $("#next-prompt"),
  clearCommand = $("#clear-command");
let remaining = [],
  previous,
  timeout,
  inView = false;
function typeCommand(el, text, done) {
  el.classList.add("cursor");
  function tick() {
    if (el.textContent.length === text.length) {
      timeout = setTimeout(done, 280);
      return;
    }
    el.textContent += text[el.textContent.length];
    timeout = setTimeout(tick, 55 + Math.random() * 60);
  }
  tick();
}
function playSample() {
  if (!remaining.length) remaining = Object.keys(samples);
  let index = Math.floor(Math.random() * remaining.length);
  if (remaining[index] === previous) index = (index + 1) % remaining.length;
  const [command] = remaining.splice(index, 1);
  previous = command;
  output.classList.remove("clearing");
  nextPrompt.hidden = true;
  clearCommand.classList.remove("cursor");
  typed.textContent = result.textContent = clearCommand.textContent = "";
  typeCommand(typed, command, () => {
    typed.classList.remove("cursor");
    result.textContent = samples[command];
    nextPrompt.hidden = false;
    clearCommand.classList.add("cursor");
    timeout = setTimeout(
      () =>
        typeCommand(clearCommand, "clear", () => {
          output.classList.add("clearing");
          timeout = setTimeout(playSample, 260);
        }),
      2500,
    );
  });
}
function syncTerminal() {
  clearTimeout(timeout);
  if (reduced.matches) {
    output.classList.remove("clearing");
    typed.textContent = "docker ps";
    result.textContent = samples["docker ps"];
    nextPrompt.hidden = true;
  } else if (inView && !document.hidden) playSample();
}
new IntersectionObserver(
  ([entry]) => {
    inView = entry.intersectionRatio >= 0.25;
    syncTerminal();
  },
  { threshold: 0.25 },
).observe($("#terminal"));
document.addEventListener("visibilitychange", syncTerminal);
reduced.addEventListener("change", syncTerminal);
const features = [
  [
    "Terminal",
    "SSH & terminal",
    "Open multiple shells, keep tmux sessions alive and reuse commands with snippets.",
    "terminal",
  ],
  [
    "FolderOpen",
    "Files & editor",
    "Transfer files over SFTP and edit remote code without leaving the server tab.",
    "files",
  ],
  [
    "Container",
    "Docker & monitoring",
    "View running containers, compare memory use and follow logs alongside your shell.",
    "docker",
  ],
  [
    "Database",
    "Databases",
    "Browse PostgreSQL, MySQL and MariaDB through an SSH tunnel or a direct connection.",
    "sql-table",
  ],
  [
    "LockKeyhole",
    "Encrypted vault",
    "Save a separate login for each host or reuse an identity across a group.",
    "server-login",
  ],
  [
    "Smartphone",
    "Android companion",
    "Open the interactive phone demo to try server health, SSH, logs and Docker.",
    "android",
  ],
];
function feature(i) {
  const key = features[i][3],
    name = features[i][1];
  if (key === "android") {
    mode(true);
    tour.scrollIntoView();
    return;
  }
  $$("#feature-list button").forEach((b, j) => {
    b.setAttribute("aria-expanded", j === i);
    b.querySelector("em").hidden = j !== i;
  });
  $("#terminal").hidden = i !== 0;
  $("#feature-shot").hidden = i === 0;
  if (i) {
    const image = $("#feature-shot img");
    image.src = `screenshots/${key}.png`;
    image.alt = name;
    $("#feature-shot").onclick = () =>
      zoomAt(gallery.findIndex((d) => d[1] === key));
    animate(image);
  }
  $("#demo-note").textContent = i
    ? "Select the screenshot to enlarge it."
    : "Sample SSH session · No server connection.";
}
features.forEach(([glyph, name, desc], i) => {
  const b = document.createElement("button");
  b.innerHTML =
    "<span>" +
    icon(glyph) +
    name +
    icon(i === 5 ? "ArrowUpRight" : "ChevronRight") +
    "</span><em>" +
    desc +
    "</em>";
  b.onclick = () => feature(i);
  $("#feature-list").append(b);
});
feature(0);
const windows =
  '<svg width="18" height="18" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path d="M1 3 9 2v7H1zm9-1L19 1v8h-9zM1 10h8v8l-8-1zm9 0h9v9l-9-1z"/></svg>';
const apple =
  '<svg width="19" height="19" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M16.5 12.6c0-2.4 2-3.5 2.1-3.6-1.1-1.7-2.9-1.9-3.5-1.9-1.5-.2-2.9.9-3.7.9-.7 0-1.9-.9-3.2-.8-1.6 0-3.2 1-4 2.4-1.8 3-.5 7.6 1.2 10C6.2 20.8 7 22 8.3 22c1.1 0 1.6-.7 3.1-.7s2 .7 3.2.7c1.4 0 2.2-1.2 3-2.4 1-1.4 1.4-2.8 1.4-2.9-.1 0-2.5-1-2.5-4.1Z M14.5 5.5c.7-.9 1.3-2.1 1.1-3.4-1.1.1-2.4.7-3.1 1.6-.7.8-1.3 2-1.2 3.2 1.2.1 2.5-.6 3.2-1.4"/></svg>';
const platforms = {
  windows: [
    windows,
    "Windows",
    "Windows 10 or 11 · x64",
    "Windows installer (.exe)",
    [
      "Get the unsigned Windows installer from the official desktop release.",
      "Verify its source before opening it. Follow the setup prompts.",
    ],
  ],
  mac: [
    apple,
    "macOS",
    "Apple Silicon and Intel",
    "macOS disk image (.dmg)",
    [
      "Open the disk image and drag Rookery to Applications.",
      "This build is not notarized. If macOS reports damage, stop and verify the download.",
    ],
  ],
  ubuntu: [
    icon("Monitor"),
    "Ubuntu",
    "Ubuntu 22.04 or newer · x64",
    "Ubuntu package (.deb)",
    [
      "Download the Debian package and open it in your software installer.",
      "Choose Install, then launch Rookery from Applications.",
    ],
  ],
  appimage: [
    icon("Monitor"),
    "AppImage",
    "Ubuntu 22.04 or newer · x64",
    "AppImage",
    [
      "Save the AppImage and allow execution in its file properties.",
      "Open the AppImage to start Rookery.",
    ],
  ],
  android: [
    icon("Smartphone"),
    "Android",
    "Android 7 or newer · ARM64",
    "Android APK",
    [
      "Open the signed APK and confirm the source in Android.",
      "Create a vault or restore an encrypted backup. Keep your debug app until the restore is verified.",
    ],
  ],
};
const ua = navigator.userAgent;
const ios =
  /iPhone|iPad|iPod/i.test(ua) ||
  (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
const os = /Android/i.test(ua)
  ? "android"
  : /Macintosh/i.test(ua)
    ? "mac"
    : /Linux/i.test(ua)
      ? "ubuntu"
      : "windows";
const primary = $("#primary");
if (ios) {
  primary.removeAttribute("data-install");
  primary.textContent = "Choose a platform";
  primary.onclick = () => $("#download").scrollIntoView();
} else {
  primary.dataset.install = os;
  primary.innerHTML =
    platforms[os][0] +
    "Download " +
    (os === "android" ? "APK" : "for " + platforms[os][1]);
}
function menu(on) {
  $("#links").classList.toggle("open", on);
  $("#hamburger").setAttribute("aria-expanded", on);
}
function choices(on) {
  $("#choices").hidden = !on;
  $("#toggle").setAttribute("aria-expanded", on);
}
$("#toggle").onclick = () => choices($("#choices").hidden);
$("#hamburger").onclick = () => menu(!$("#links").classList.contains("open"));
document.addEventListener("click", (e) => {
  if (!e.target.closest(".split")) choices(false);
  if (!e.target.closest("#hamburger")) menu(false);
});
for (const [key, [logo, name]] of Object.entries(platforms)) {
  const badge = key === "android" ? "<small data-beta hidden>Beta</small>" : "";
  $("#choices").insertAdjacentHTML(
    "beforeend",
    '<button data-install="' +
      key +
      '">' +
      logo +
      name +
      badge +
      icon("Download") +
      "</button>",
  );
  if ((ios || os !== key) && key !== "appimage")
    $(".oslinks").insertAdjacentHTML(
      "beforeend",
      '<button data-install="' + key + '">' + logo + name + badge + "</button>",
    );
  $("#systems").insertAdjacentHTML(
    "beforeend",
    '<button data-os="' +
      key +
      '">' +
      logo +
      name +
      '<span data-version="' +
      key +
      '"></span>' +
      icon("ChevronRight") +
      "</button>",
  );
}
const releases = "https://github.com/aagzamov-dev/Rookery/releases";
const fallback = (key) =>
  releases + (key === "android" ? "?q=android-v" : "/latest");
const version = (asset) =>
  asset ? "v" + asset.version + (asset.beta ? "-beta" : "") : "";
let downloads = {};
let requestId = 0;
function displayVersions(selection) {
  downloads = selection.downloads;
  const apk = downloads.android;
  const desktopNotes = $("[data-desktop-notes]");
  desktopNotes.textContent = selection.latest
    ? "Desktop v" + selection.latest
    : "Desktop releases";
  const androidNotes = $("[data-android-notes]");
  androidNotes.textContent = apk
    ? "Android " + version(apk)
    : "Android releases";
  androidNotes.href = apk?.notes || fallback("android");
  $("[data-android-label]").textContent = apk?.beta
    ? "Android beta is here"
    : "Explore Android";
  $$("[data-install]").forEach((button) => {
    const key = button.dataset.install;
    const asset = downloads[key];
    button.title = asset
      ? `Download ${platforms[key][1]} ${version(asset)}`
      : "Check GitHub for downloads";
  });
  $$("[data-beta]").forEach((el) => (el.hidden = !apk?.beta));
  $$("[data-version]").forEach(
    (el) => (el.textContent = version(downloads[el.dataset.version])),
  );
}
function system(key) {
  const [, name, req, file, steps] = platforms[key];
  $$("[data-os]").forEach((b) =>
    b.setAttribute("aria-pressed", b.dataset.os === key),
  );
  $("#instructions").innerHTML =
    `<h3>${name} <small data-version="${key}">${version(downloads[key])}</small></h3>
    <p>${req}</p><ol>${steps.map((s) => "<li>" + s + "</li>").join("")}</ol>
    <button class="button" data-install="${key}">${icon("Download")} Download ${file}</button>` +
    (key === "ubuntu"
      ? '<button class="textlink" data-install="appimage">Download AppImage instead</button>'
      : "");
  animate($("#instructions"));
}
system(os);
const installer = $("#installer");
async function refreshDownloads(key) {
  const id = ++requestId;
  const selection = await window.RookeryDownloads.fetchDownloads();
  if (id !== requestId) return;
  displayVersions(selection);
  if (!key || !installer.open) return;
  $("#guide").disabled = false;
  const asset = downloads[key];
  const link = $("#release-link");
  link.href =
    asset?.notes ||
    (asset ? releases + "/tag/v" + asset.version : fallback(key));
  if (!asset) {
    $("#download-status").textContent =
      "No verified download is available right now. Check the releases on GitHub.";
    link.textContent = "Find releases on GitHub ↗";
    return;
  }
  $("#download-status").textContent = version(asset) + " · " + asset.name;
  window.location.assign(asset.url);
}
refreshDownloads();
window.addEventListener("pagehide", () => {
  requestId++;
});
window.addEventListener("pageshow", (e) => {
  if (e.persisted) refreshDownloads();
});
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-os],[data-install],[data-close]");
  if (!b) return;
  if (b.hasAttribute("data-close")) return b.closest("dialog").close();
  if (b.dataset.os) return system(b.dataset.os);
  choices(false);
  stop();
  const key = b.dataset.install;
  const [logo, name, req] = platforms[key];
  $("#confirm").innerHTML = `<div class="eyebrow">${logo} Download</div>
 <h3>Rookery for ${name}</h3><p>${req}</p>
 <p id="download-status" role="status">Checking GitHub for the latest installer…</p>
 <button class="button" id="guide" disabled>See installation steps ${icon("ArrowRight")}</button>
 <a class="textlink" target="_blank" rel="noopener" id="release-link" href="${fallback(key)}">View release on GitHub ${icon("ArrowUpRight")}</a>`;
  $("#guide").onclick = () => {
    installer.close();
    system(key);
    $("#download").scrollIntoView();
  };
  installer.showModal();
  refreshDownloads(key);
});
$$("dialog").forEach(
  (d) =>
    (d.onclick = (e) => {
      if (e.target === d) d.close();
    }),
);
const reveal = new IntersectionObserver((entries) =>
  entries.forEach((e) => {
    if (e.isIntersecting) {
      e.target.classList.remove("wait");
      reveal.unobserve(e.target);
    }
  }),
);
$$(".reveal").forEach((el) => {
  el.classList.add("wait");
  reveal.observe(el);
});

// Project a fine wire landscape onto the two outer edges of the hero.
const canvas = $("#waves"),
  ctx = canvas.getContext("2d");
function landscape() {
  const w = canvas.clientWidth,
    h = canvas.clientHeight,
    dpr = Math.min(2, devicePixelRatio);
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  ctx.scale(dpr, dpr);
  const small = w < 760;
  let seed = 53;
  function rand() {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  }
  for (let i = 0; i < w * 0.42; i++) {
    const x = rand() * w,
      y = rand() * h * 0.83;
    ctx.fillStyle = "rgba(166,203,255," + (rand() * 0.36 + 0.03) + ")";
    ctx.fillRect(x, y, 1.25, 1.25);
  }
  for (const side of [0, 1]) {
    ctx.save();
    if (side) {
      ctx.translate(w, 0);
      ctx.scale(-1, 1);
    }
    const reach = w * (small ? 0.41 : 0.46);
    const fade = ctx.createLinearGradient(0, 0, reach, 0);
    fade.addColorStop(0, "#548aff");
    fade.addColorStop(0.42, "#367cfe");
    fade.addColorStop(0.76, "#2c6eef25");
    fade.addColorStop(1, "#2566ff00");
    ctx.strokeStyle = fade;
    function point(t, z) {
      const x = t * reach;
      const a = t * 7 + z * 3.5 + side * 1.25;
      const ridge =
        72 * Math.sin(a) +
        26 * Math.sin(a * 1.7 + 0.8) +
        22 * Math.cos(z * 6 + t * 12);
      const y =
        (small ? 323 : 316) +
        t * (small ? 210 : 370) +
        z * (small ? 236 : 400) -
        ridge * (small ? 0.42 : 1) * (1 - z * 0.42) -
        62 * Math.sin(3 * z);
      return [x, y];
    }
    for (let r = 0; r <= 78; r++) {
      const z = r / 78;
      ctx.globalAlpha = (small ? 0.37 : 0.81) * (1 - z) ** 1.4;
      ctx.lineWidth = r % 8 === 0 ? 1.15 : 0.65;
      ctx.beginPath();
      for (let n = 0; n <= 184; n++) ctx.lineTo(...point(n / 184, z));
      ctx.stroke();
    }
    ctx.lineWidth = 0.65;
    ctx.globalAlpha = small ? 0.09 : 0.24;
    for (let n = 0; n < 80; n++) {
      ctx.beginPath();
      for (let r = 0; r < 69; r++) ctx.lineTo(...point(n / 79, r / 78));
      ctx.stroke();
    }
    if (!small)
      for (const [t, z] of [
        [0.12, 0.3],
        [0.35, 0.1],
        [0.46, 0.47],
        [0.23, 0.62],
      ]) {
        const [x, y] = point(t, z);
        ctx.globalAlpha = 0.9;
        const glow = ctx.createRadialGradient(x, y, 1, x, y, 34);
        glow.addColorStop(0, "#66ccff");
        glow.addColorStop(0.14, "#368aff88");
        glow.addColorStop(1, "#1a64fc00");
        ctx.fillStyle = glow;
        ctx.fillRect(x - 35, y - 35, 70, 70);
        ctx.beginPath();
        ctx.arc(x, y, 2.4, 0, Math.PI * 2);
        ctx.fillStyle = "#edfaff";
        ctx.fill();
      }
    ctx.restore();
  }
}
new ResizeObserver(landscape).observe(canvas);
