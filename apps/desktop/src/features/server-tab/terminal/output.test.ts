// @vitest-environment happy-dom
import { Terminal } from "@xterm/xterm";
import { expect, it } from "vitest";
import { commandBlocks, formatMarkdown, MAX_OUTPUT_PARTS, readOutputLines, splitOutput, stripLogTimes } from "./output";

it("joins soft wraps, preserves hard breaks and avoids padding after content", async () => {
  const terminal = new Terminal({ cols: 5, rows: 5, allowProposedApi: true });
  try {
    await new Promise<void>((resolve) => terminal.write("abcd Z\r\n\r\nend", resolve));
    expect(readOutputLines(terminal.buffer.active, terminal.cols).lines).toEqual(["abcd Z", "", "end"]);
    expect(readOutputLines(terminal.buffer.active, terminal.cols, 1, 4).lines).toEqual(["Z", "", "end"]);
  } finally {
    terminal.dispose();
  }
});

it("copies the actual xterm render, including soft wraps and Unicode, with escape sequences applied", async () => {
  const terminal = new Terminal({ cols: 5, rows: 3, allowProposedApi: true });
  try {
    await new Promise<void>((resolve) => terminal.write("\x1b[31mabcd🌱ef\x1b[0m\r\nend", resolve));
    expect(readOutputLines(terminal.buffer.active, terminal.cols).lines).toEqual(["abcd🌱ef", "end"]);
  } finally {
    terminal.dispose();
  }
});

it("keeps concealed terminal cells out of copyable output", async () => {
  const terminal = new Terminal({ cols: 20, rows: 2, allowProposedApi: true });
  try {
    await new Promise<void>((resolve) => terminal.write("visible \x1b[8msecret\x1b[0m end", resolve));
    expect(readOutputLines(terminal.buffer.active, terminal.cols)).toMatchObject({ lines: ["visible        end"], concealedRows: [0] });
  } finally {
    terminal.dispose();
  }
});

it("uses visible prompts to group completed or running commands and their output", () => {
  expect(commandBlocks([
    "login message",
    "dev@server:/srv$ cd /tmp",
    "dev@server:/tmp$ cat app.log",
    "[07:24:28] Starting",
    "worker status $42",
    "dev@server:/tmp$",
    "separate stream output",
    "dev@mac ~ % ls",
    "abc",
    "dev@mac ~ % just-typed",
  ])).toEqual([
    { command: "cd /tmp", output: "" },
    { command: "cat app.log", output: "[07:24:28] Starting\nworker status $42" },
    { command: "ls", output: "abc" },
  ]);
  expect(commandBlocks(["custom prompt ❯ cli", "output"])).toEqual([]);
});

it.each(["df -h /", "df -h /a/long/path"])("skips the prompt draft %j above the tmux status line", async (draft) => {
  const terminal = new Terminal({ cols: 24, rows: 6, allowProposedApi: true });
  try {
    const transcript = `dev@host:~$ ls\r\nfile.txt\r\ndev@host:~$ ${draft}`;
    await new Promise<void>((resolve) => terminal.write(`${transcript}\x1b7\x1b[6;1H[tmux] 0:shell*\x1b8`, resolve));
    const { lines, cursorLine } = readOutputLines(terminal.buffer.active, terminal.cols);
    expect(lines[cursorLine!]).toBe(`dev@host:~$ ${draft}`);
    expect(lines.at(-1)).toBe("[tmux] 0:shell*");
    expect(commandBlocks(lines, cursorLine)).toEqual([{ command: "ls", output: "file.txt" }]);
  } finally {
    terminal.dispose();
  }
});

it("keeps a running command when the cursor has moved to its output", async () => {
  const terminal = new Terminal({ cols: 24, rows: 2, allowProposedApi: true });
  try {
    await new Promise<void>((resolve) => terminal.write("welcome\r\ndev@host:~$ tail -f log\r\nwaiting", resolve));
    const { lines, cursorLine } = readOutputLines(terminal.buffer.active, terminal.cols);
    expect(lines[cursorLine!]).toBe("waiting");
    expect(commandBlocks(lines, cursorLine)).toEqual([{ command: "tail -f log", output: "waiting" }]);
  } finally {
    terminal.dispose();
  }
});

it("preserves visible log times unless explicitly removed", () => {
  expect(stripLogTimes("[07:24:28] Starting\n[29:10:10] invalid\n17:05:55 other\n  [13:00:00] indented"))
    .toBe("Starting\n[29:10:10] invalid\n17:05:55 other\n  [13:00:00] indented");
});

it("splits logical lines and Unicode characters without losing their separators", () => {
  expect(splitOutput("a\n\nb\n", "lines", 2)).toEqual(["a\n\n", "b\n"]);
  expect(splitOutput("a🌱b", "characters", 2)).toEqual(["a🌱", "b"]);
});

it("accepts the split limit and declines excessive part counts", () => {
  expect(splitOutput("a".repeat(MAX_OUTPUT_PARTS), "characters", 1)).toHaveLength(MAX_OUTPUT_PARTS);
  expect(splitOutput("a".repeat(MAX_OUTPUT_PARTS + 1), "characters", 1)).toBeNull();
});

it("encloses arbitrary terminal text in a longer fence without interpreting it as Markdown", () => {
  expect(formatMarkdown([{ number: 2, text: "```\n[link](https://example.com)\n````\n<script>" }])).toBe(
    "# Terminal output\n\n## Part 2\n\n`````text\n```\n[link](https://example.com)\n````\n<script>\n`````\n",
  );
});
