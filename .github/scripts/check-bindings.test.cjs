const assert = require("node:assert/strict");
const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const test = require("node:test");
const { checkBindings } = require("./check-bindings.cjs");

test("rejects new, obsolete and changed bindings together", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ipc-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tracked = join(root, "tracked");
  const generated = join(root, "generated");
  mkdirSync(tracked);
  mkdirSync(generated);
  writeFileSync(join(tracked, "Host.ts"), "type Host = string; \t\r\n");
  writeFileSync(join(generated, "Host.ts"), "type Host = string;\n");
  checkBindings(tracked, generated);

  writeFileSync(join(tracked, "Old.ts"), "");
  writeFileSync(join(generated, "New.ts"), "");
  writeFileSync(join(generated, "Host.ts"), "type Host = number;\n");
  assert.throws(() => checkBindings(tracked, generated), /changed Host.ts\nadded New.ts\nremoved Old.ts/);
});
