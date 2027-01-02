import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import assert from "node:assert/strict";

const config = JSON.parse(
  readFileSync("crates/rookery-tauri/tauri.android.conf.json", "utf8"),
);
const version = config.version;
assert.match(version, /^\d{1,3}\.\d{1,3}\.\d{1,3}-beta$/);
const tag = "android-v" + version;
const file = "target/android/Rookery-arm64.apk";
const tools = join(process.env.ANDROID_HOME, "build-tools", "36.0.0");
const info = execFileSync(join(tools, "aapt"), ["dump", "badging", file], {
  encoding: "utf8",
});
assert(
  info.startsWith(
    `package: name='app.rookery.mobile.release' versionCode='${config.bundle.android.versionCode}' versionName='${version}'`,
  ),
);
assert(
  info.includes("application-label:'Rookery'") &&
    info.includes("native-code: 'arm64-v8a'") &&
    !info.includes("application-debuggable"),
);
const cert = execFileSync(
  join(tools, "apksigner"),
  ["verify", "--print-certs", file],
  { encoding: "utf8" },
);
assert(
  cert.includes(
    "Signer #1 certificate SHA-256 digest: a520f6a36d8e5a235af05e83eb1ead9676afa71f554a45f250a413543285cfb9",
  ),
);
const hash = createHash("sha256").update(readFileSync(file)).digest("hex");
assert.equal(
  readFileSync(file + ".sha256", "utf8"),
  hash + "  Rookery-arm64.apk\n",
);
const notes = "docs/android/" + version + ".md";
readFileSync(notes);
if (process.argv.includes("--check")) {
  console.log("Verified", tag, hash);
} else {
  execFileSync(
    "gh",
    [
      "release",
      "create",
      tag,
      file,
      file + ".sha256",
      "--repo",
      "aagzamov-dev/Rookery",
      "--verify-tag",
      "--prerelease",
      "--latest=false",
      "--title",
      "Rookery for Android " + version,
      "--notes-file",
      notes,
    ],
    { stdio: "inherit" },
  );
}
