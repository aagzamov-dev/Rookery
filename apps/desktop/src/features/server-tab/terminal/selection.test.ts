// @vitest-environment happy-dom
import { Terminal } from "@xterm/xterm";
import { expect, it, vi } from "vitest";
import { readOutputLines, readSelection } from "./output";

it("scans only selected rows and never requests raw concealed text", async () => {
  const term = new Terminal({ cols: 32, rows: 4, allowProposedApi: true });
  try {
    await new Promise<void>((resolve) => term.write("first\r\nselected\r\n\x1b[8mconcealed\x1b[0m", resolve));
    const read = vi.spyOn(term.buffer.active, "getLine");
    const raw = vi.spyOn(term, "getSelection").mockReturnValue("selected");
    const position = vi.spyOn(term, "getSelectionPosition");
    position.mockReturnValue({ start: { x: 0, y: 1 }, end: { x: 8, y: 1 } });
    expect(readSelection(term)).toBe("selected");
    expect(read.mock.calls).toEqual([[1]]);
    position.mockReturnValue({ start: { x: 0, y: 2 }, end: { x: 9, y: 2 } });
    expect(readSelection(term)).toBeNull();
    expect(raw).toHaveBeenCalledTimes(1);
  } finally {
    term.dispose();
  }
});

it("reads a full retained terminal without leaking discarded or hidden rows", async () => {
  const term = new Terminal({ cols: 100, rows: 24, scrollback: 10_000, allowProposedApi: true });
  try {
    const data = Array.from({ length: 10_100 }, (_, i) => `row ${i} \x1b[8mhidden\x1b[0mvisible`).join("\r\n");
    await new Promise<void>((resolve) => term.write(data, resolve));
    const { lines } = readOutputLines(term.buffer.active, term.cols);
    expect(lines).toHaveLength(10_024);
    expect(lines[0]).toBe("row 76       visible");
    expect(lines.at(-1)).toBe("row 10099       visible");
    expect(lines.join("\n")).not.toContain("hidden");
  } finally {
    term.dispose();
  }
});
