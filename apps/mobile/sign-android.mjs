import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

const out = "target/android";
const apk = "Rookery-arm64.apk";
const keys = join(homedir(), ".android", "rookery-release");
const signer = join(
  process.env.ANDROID_HOME,
  "build-tools",
  "36.0.0",
  "apksigner",
);
const input =
  "crates/rookery-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release-unsigned.apk";
mkdirSync(out, { recursive: true });
const file = join(out, apk);
execFileSync(
  signer,
  [
    "sign",
    "--ks",
    join(keys, "rookery.p12"),
    "--ks-key-alias",
    "rookery",
    "--ks-pass",
    "file:" + join(keys, "password"),
    "--out",
    file,
    input,
  ],
  { stdio: "inherit" },
);
execFileSync(signer, ["verify", "--print-certs", file], { stdio: "inherit" });
const sha = createHash("sha256").update(readFileSync(file)).digest("hex");
writeFileSync(file + ".sha256", sha + "  " + apk + "\n");
console.log(file, sha);
