const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const test = require("node:test");

const read = (file) => readFileSync(file, "utf8");

test("Tauri command declarations, handler and desktop wrappers agree", () => {
  const rust = "crates/rookery-tauri/src/";
  const declarations = ["commands", "notifications", "lib"].flatMap((module) => {
    const source = read(rust + module + ".rs");
    return Array.from(source.matchAll(/#\[tauri::command\]\s*(?:#\[[^\]]+\]\s*)*(?:pub )?(?:async )?fn (\w+)/g),
      ([, name]) => module === "lib" ? name : module + "::" + name);
  });
  const handler = read(rust + "lib.rs").match(/tauri::generate_handler!\[([^\]]+)\]/);
  assert.ok(handler, "missing Tauri handler");
  const registered = handler[1].split(",").map((entry) => entry.trim()).filter(Boolean);
  assert.ok(registered.length > 0);
  assert.deepEqual(registered.sort(), declarations.sort());

  const calls = ["api", "notifications"].flatMap((module) => {
    const source = read("apps/desktop/src/ipc/" + module + ".ts");
    return Array.from(source.matchAll(/\b(?:invoke|remoteChange)(?:<[^\n]*?>)?\(\s*"(\w+)"/g),
      ([, name]) => name);
  });
  assert.deepEqual([...new Set(calls)].sort(), registered.map((entry) => entry.split("::").pop()).sort());
});
