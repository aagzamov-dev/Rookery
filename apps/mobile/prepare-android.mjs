import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

// Tauri regenerates the native project on android init. Keep the app's local
// profile out of Android backup and protect release windows.
const shell = fileURLToPath(
  new URL("../../crates/rookery-tauri/", import.meta.url),
);
const main = join(shell, "gen/android/app/src/main");

function insert(file, anchor, addition) {
  const path = join(main, file);
  const source = readFileSync(path, "utf8");
  if (source.includes(addition)) return;
  if (!source.includes(anchor))
    throw Error("Unexpected Tauri template in " + path);
  writeFileSync(path, source.replace(anchor, anchor + addition));
}

insert(
  "AndroidManifest.xml",
  "<application",
  '\n        android:allowBackup="false"',
);
const activityFile = "java/app/rookery/mobile/MainActivity.kt";
const activityPath = join(main, activityFile);
const secure =
  "window.addFlags(android.view.WindowManager.LayoutParams.FLAG_SECURE)";
const activity = readFileSync(activityPath, "utf8");
// Upgrade previously prepared checkouts as well as fresh Tauri templates.
if (activity.includes("\n    " + secure)) {
  writeFileSync(activityPath, activity.replace("\n    " + secure, ""));
}
insert(
  activityFile,
  "enableEdgeToEdge()",
  `
    if ((applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) == 0) {
      ${secure}
    }
    if (android.os.Build.VERSION.SDK_INT >= 33) setRecentsScreenshotEnabled(false)`,
);
insert(
  "AndroidManifest.xml",
  'android:name=".MainActivity"',
  '\n            android:windowSoftInputMode="adjustResize"',
);
cpSync(join(shell, "icons/android"), join(main, "res"), { recursive: true });
insert(
  "AndroidManifest.xml",
  '<uses-permission android:name="android.permission.INTERNET" />',
  '\n    <uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />',
);
cpSync(
  new URL("./DevicePlugin.kt", import.meta.url),
  join(main, "java/app/rookery/mobile/DevicePlugin.kt"),
);
insert(
  "AndroidManifest.xml",
  '<uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />',
  '\n    <uses-permission android:name="android.permission.USE_BIOMETRIC" />',
);

// Keep the signed distribution separate from previously installed development vaults.
insert(
  "../../build.gradle.kts",
  'getByName("release") {',
  '\n            applicationIdSuffix = ".release"',
);
insert(
  "AndroidManifest.xml",
  '<uses-permission android:name="android.permission.INTERNET" />',
  '\n    <uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES" />',
);
