const { execFileSync } = require("node:child_process");
const { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, relative } = require("node:path");

const bindings = "apps/desktop/src/ipc/bindings";

function checkBindings(tracked, generated) {
  const files = (dir) => new Set(readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name))));
  const expected = files(tracked);
  const actual = files(generated);
  const read = (dir, file) => readFileSync(join(dir, file), "utf8")
    .replaceAll("\r\n", "\n")
    .replace(/[ \t]+$/gm, "");
  const differences = [];
  for (const file of [...new Set([...expected, ...actual])].sort()) {
    if (!expected.has(file)) differences.push("added " + file);
    else if (!actual.has(file)) differences.push("removed " + file);
    else if (read(tracked, file) !== read(generated, file)) differences.push("changed " + file);
  }
  if (differences.length) throw new Error("IPC bindings differ:\n" + differences.join("\n"));
}

if (require.main === module) {
  const root = mkdtempSync(join(tmpdir(), "rookery-ipc-"));
  try {
    // ts-rs resolves ../../../apps/desktop/... relative to its export directory.
    const exportDir = join(root, "crates/rookery-core/bindings");
    mkdirSync(exportDir, { recursive: true });
    execFileSync("cargo", ["test", "--locked", "-p", "rookery-core", ...process.argv.slice(2)], {
      stdio: "inherit",
      env: { ...process.env, TS_RS_EXPORT_DIR: exportDir },
    });
    checkBindings(bindings, join(root, bindings));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

module.exports = { checkBindings };
