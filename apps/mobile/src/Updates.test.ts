import { expect, it } from "vitest";
import { latestAndroid } from "./Updates";
import { version } from "../../../crates/rookery-tauri/tauri.android.conf.json";

function release(v: string, digest = "sha256:" + "b".repeat(64)) {
  return {
    tag_name: "android-v" + v,
    draft: false,
    assets: [{ name: "Rookery-arm64.apk", digest }],
  };
}
it("ignores current, older, malformed and unrelated tags", () => {
  expect(
    latestAndroid([
      release(version),
      release("0.0.9-beta"),
      release("3.0.0/other"),
      release("2.0.0-rc"),
    ]),
  ).toBeUndefined();
});
it("offers a stable release over the same beta", () => {
  expect(
    latestAndroid([release("2.0.0-beta"), release("2.0.0")])?.version,
  ).toBe("2.0.0");
});
it("fails closed for missing assets and bad checksums", () => {
  expect(() => latestAndroid([{ ...release("2.0.0"), assets: [] }])).toThrow();
  expect(() => latestAndroid([release("2.0.0", "sha256:123")])).toThrow();
  expect(() => latestAndroid({ message: "rate limited" })).toThrow();
});

it("checks only the highest eligible version for a valid APK", () => {
  expect(
    latestAndroid([release("1.0.0", "bad"), release("2.0.0")])?.version,
  ).toBe("2.0.0");
});
