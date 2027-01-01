import type { IBuffer, Terminal } from "@xterm/xterm";

export interface TerminalCommandBlock {
  command: string;
  output: string;
}

export type OutputSplit = "none" | "lines" | "characters";
export const MAX_OUTPUT_PARTS = 10_000;

export function isValidPartSize(size: number) {
  return Number.isSafeInteger(size) && size >= 1;
}

export function readOutputLines(buffer: IBuffer, cols: number, start = 0, end = buffer.length) {
  const lines: string[] = [];
  const concealedRows: number[] = [];
  const cell = buffer.getNullCell();
  const cursorRow = buffer.baseY + buffer.cursorY;
  let cursorLine: number | undefined;
  for (let row = start; row < Math.min(end, buffer.length); row++) {
    const line = buffer.getLine(row);
    if (!line) break;
    let text = "";
    let startColumn = 0;
    // xterm's string translation includes cells hidden by the renderer (SGR 8).
    for (let column = 0; column < Math.min(cols, line.length); column++) {
      const current = line.getCell(column, cell);
      if (!current?.isInvisible() || !current.getChars()) continue;
      const width = current.getWidth();
      text += line.translateToString(false, startColumn, column) + " ".repeat(width);
      startColumn = column + width;
    }
    if (startColumn) concealedRows.push(row);
    text += line.translateToString(true, startColumn, cols);
    if (line.isWrapped && lines.length) lines[lines.length - 1] += text;
    else lines.push(text);
    if (row === cursorRow) cursorLine = lines.length - 1;
  }
  while (lines.at(-1) === "") lines.pop();
  if (cursorLine !== undefined && cursorLine >= lines.length) cursorLine = undefined;
  return { lines, concealedRows, cursorLine };
}

/** null means the selection overlaps concealed text. xterm 5.5 uses zero-based rows. */
export function readSelection(term: Terminal): string | null {
  const range = term.getSelectionPosition();
  if (!range) return "";
  const { concealedRows } = readOutputLines(term.buffer.active, term.cols, range.start.y, range.end.y + 1);
  return concealedRows.length ? null : term.getSelection();
}

// The shell integration's exit notification has no start marker or command text.
// Recognize common printed prompts and leave other layouts to the raw output views.
const PROMPT = /^(?:[\w.-]+@[\w.-]+:[^\n]*?[#$]|[\w.-]+@[\w.-]+(?: [^\n]*?)? %)(?: +|$)(.*)$/;

export function commandBlocks(lines: string[], cursorLine?: number): TerminalCommandBlock[] {
  const blocks: TerminalCommandBlock[] = [];
  let command = "";
  let start = 0;
  for (const [index, line] of lines.entries()) {
    const prompt = PROMPT.exec(line);
    if (!prompt) continue;
    if (command) blocks.push({ command, output: lines.slice(start, index).join("\n") });
    // The cursor can be on a draft even when a status line appears below it.
    command = index !== cursorLine && index < lines.length - 1 ? prompt[1] : "";
    start = index + 1;
  }
  if (command) blocks.push({ command, output: lines.slice(start).join("\n") });
  return blocks;
}

const LOG_TIME = /^\[(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\][ \t]+/m;

export function hasLogTimes(text: string) {
  return LOG_TIME.test(text);
}

export function stripLogTimes(text: string) {
  return text.replace(new RegExp(LOG_TIME, "gm"), "");
}

export function splitOutput(text: string, mode: OutputSplit, size: number) {
  if (mode !== "none" && !isValidPartSize(size)) return null;
  if (!text) return [];
  if (mode === "none") return [text];
  const parts: string[] = [];
  const units = mode === "lines" ? text.matchAll(/[^\n]*\n|[^\n]+$/g) : text;
  let part = "";
  let count = 0;
  for (const unit of units) {
    if (parts.length === MAX_OUTPUT_PARTS) return null;
    part += typeof unit === "string" ? unit : unit[0];
    if (++count === size) {
      parts.push(part);
      part = "";
      count = 0;
    }
  }
  if (part) parts.push(part);
  return parts;
}

export function formatMarkdown(parts: { number: number; text: string }[]) {
  return "# Terminal output\n\n" + parts.map(({ number, text }) => {
    let length = 3;
    for (const match of text.matchAll(/`+/g)) length = Math.max(length, match[0].length + 1);
    const fence = "`".repeat(length);
    return `## Part ${number}\n\n${fence}text\n${text}${text.endsWith("\n") ? "" : "\n"}${fence}\n`;
  }).join("\n");
}
