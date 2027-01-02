import { expect, it } from "vitest";
import {
  keySequence,
  pauseReason,
  safeInsertion,
  defaults,
  readPreferences,
} from "./controls";

it("maps terminal keys and one-shot modifiers", () => {
  expect(keySequence("←", false, false)).toBe("\x1b[D");
  expect(keySequence("c", true, false)).toBe("\x03");
  expect(keySequence("b", false, true)).toBe("\x1bb");
  expect(keySequence("^Z", false, false)).toBe("\x1a");
  expect(keySequence("Tab", false, false)).toBe("\t");
});
it("rejects line breaks, escape and control sequences in insertions", () => {
  expect(safeInsertion("docker ps")).toBe(true);
  for (const s of ["ls\r", "id\necho hi", "a\t", "\x1b[201~", "a\x03", ""])
    expect(safeInsertion(s)).toBe(false);
});
it("gates opt-in refresh on Android battery and Wi-Fi with an exact boundary", () => {
  const prefs = { ...defaults, auto: true, threshold: 35 };
  expect(pauseReason(prefs, { battery: 34, wifi: true })).toBeTruthy();
  expect(pauseReason(prefs, { battery: 35, wifi: true })).toBe("");
  expect(pauseReason(prefs, { battery: 80, wifi: false })).toBeTruthy();
  expect(pauseReason(prefs, { battery: null, wifi: true })).toBeTruthy();
  expect(
    pauseReason(
      { ...prefs, saver: false, wifiOnly: false },
      { battery: null, wifi: false },
    ),
  ).toBe("");
  expect(readPreferences({ threshold: 101, auto: "true" })).toEqual(defaults);
  expect(readPreferences({ threshold: 50 }).threshold).toBe(50);
});
