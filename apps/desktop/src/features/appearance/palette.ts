import { create } from "zustand";
import type { ITheme } from "@xterm/xterm";
import { api } from "../../ipc/api";
export const labels = {
  bg: "Background",
  sidebar: "Sidebar",
  panel: "Panel",
  panel2: "Raised panel",
  term: "Work area",
  line: "Border",
  text: "Text",
  muted: "Secondary text",
  accent: "Accent",
  "accent-bg": "Selection",
  "accent-line": "Focus border",
};
export type Token = keyof typeof labels;
export const tokens = Object.keys(labels) as Token[];
export type Colors = Record<Token, string>;
export type Theme = { name: string; colors: Colors };
function preset(name: string, values: string): Theme {
  const hex = values.split(" ");
  return {
    name,
    colors: Object.fromEntries(
      tokens.map((key, i) => [key, "#" + hex[i]]),
    ) as Colors,
  };
}
export const presets = [
  preset(
    "Rookery Default",
    "10141b 151a23 171c25 222b38 0e1219 2b3442 e4ebf3 a4b0c3 89b8ff 213857 456a9d",
  ),
  preset(
    "Rookery Classic",
    "1b2230 222a3a 222a3a 2a3345 171d29 364056 e6eaf2 a3adc2 8ab4ff 2b3f66 4d6699",
  ),
  preset(
    "Midnight",
    "090e1c 0d1426 111a31 1b2744 080d19 2c3958 e2ebff a1b3d7 78dcf6 133950 377d99",
  ),
  preset(
    "Graphite",
    "161616 1b1b1b 202020 2c2c2c 111111 383838 f0f0f0 b3b3b3 f4c47c 49341e 977249",
  ),
  preset(
    "One Dark",
    "21252b 252930 282c34 333944 1e2127 414854 abb2bf a3adbd 79bfff 243e58 497da9",
  ),
  preset(
    "Dracula",
    "21222c 252631 282a36 363949 1d1e27 47495c f8f8f2 b6b8d0 cba6ff 413263 8066a5",
  ),
  preset(
    "Nord",
    "2e3440 333a48 3b4252 434c5e 272d38 515e73 eceff4 c1ccdd 97e3ea 284758 628c9c",
  ),
  preset(
    "Light",
    "f3f5f9 eef1f6 ffffff e7ecf3 fafbfd cbd3df 192337 506079 1357b4 dbeaff 5985bd",
  ),
];
export const hexPattern = /^#[0-9a-f]{6}$/i;
export function parseTheme(raw: unknown): Theme {
  if (
    !raw ||
    typeof raw !== "object" ||
    !("name" in raw) ||
    typeof raw.name !== "string" ||
    !raw.name.trim() ||
    raw.name.length > 48 ||
    !("colors" in raw) ||
    !raw.colors ||
    typeof raw.colors !== "object"
  )
    throw Error("Invalid theme");
  const colors = {} as Colors;
  for (const key of tokens) {
    const value = Reflect.get(raw.colors, key);
    if (typeof value !== "string" || !hexPattern.test(value))
      throw Error("Invalid color");
    colors[key] = value;
  }
  return { name: raw.name.trim(), colors };
}
function lum(hex: string) {
  const [r, g, b] = [1, 3, 5]
    .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return r * 0.2126 + g * 0.7152 + b * 0.0722;
}
export function contrast(a: string, b: string) {
  const x = lum(a) + 0.05,
    y = lum(b) + 0.05;
  return Math.max(x, y) / Math.min(x, y);
}
const APPEARANCE_KEY = "ui.appearance";

type State = {
  current: Theme;
  saved: Theme[];
  match: boolean;
  editor: boolean;
  draft: Theme | null;
  loaded: boolean;
  temporary: boolean;
};

type Preferences = Pick<State, "current" | "saved" | "match" | "editor">;

function readPreferences(raw: unknown, existing: Theme[]): Preferences {
  const settings = raw && typeof raw === "object" ? raw : {};
  const saved: Theme[] = [];
  const existingByName = new Map(existing.map((theme) => [theme.name, theme]));
  const names = new Set(presets.map((theme) => theme.name.toLowerCase()));
  if ("saved" in settings && Array.isArray(settings.saved)) {
    for (const entry of settings.saved) {
      try {
        const theme = parseTheme(entry);
        const name = theme.name.toLowerCase();
        if (names.has(name)) continue;
        const previous = existingByName.get(theme.name);
        const unchanged =
          previous &&
          tokens.every((key) => previous.colors[key] === theme.colors[key]);
        saved.push(unchanged ? previous : theme);
        names.add(name);
      } catch {
        // Keep the remaining themes when one stored entry is invalid.
      }
    }
  }
  const name =
    "name" in settings && typeof settings.name === "string"
      ? settings.name.trim().toLowerCase()
      : "";
  return {
    current:
      [...presets, ...saved].find(
        (theme) => theme.name.toLowerCase() === name,
      ) ?? presets[0],
    saved,
    match: "match" in settings && settings.match === true,
    editor: !("editor" in settings) || settings.editor !== false,
  };
}

export const usePalette = create<State>(() => ({
  current: presets[0],
  saved: [],
  match: false,
  editor: true,
  draft: null,
  loaded: false,
  temporary: false,
}));

let loading: Promise<void> | undefined;
let writes = Promise.resolve();
let canWrite = false;
let unsaved = false;
let revision = 0;
let applyingRead = false;

export function loadAppearance(): Promise<void> {
  if (usePalette.getState().loaded) return Promise.resolve();
  loading ??= refreshAppearance();
  return loading;
}

export async function refreshAppearance(): Promise<void> {
  const request = ++revision;
  // Finish earlier writes and preserve any local choices that failed to save.
  await writes;
  if (request !== revision || unsaved) return;
  let raw: unknown;
  try {
    raw = await api.settingGet<unknown>(APPEARANCE_KEY);
  } catch {
    if (request === revision && !usePalette.getState().loaded) {
      // A failed initial read leaves the old settings unknown. Preserve them on disk.
      usePalette.setState({ loaded: true, temporary: true });
    }
    return;
  }
  if (request !== revision) return;

  canWrite = true;
  applyingRead = true;
  try {
    usePalette.setState({
      ...readPreferences(raw, usePalette.getState().saved),
      loaded: true,
      temporary: false,
    });
  } finally {
    applyingRead = false;
  }
}

export function choose(current: Theme) {
  usePalette.setState({ current, draft: null });
}

export function display(s: State) {
  return s.draft ?? s.current;
}

function apply(s: State) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const t = display(s),
    c = t.colors,
    light = lum(c.bg) > 0.35;
  for (const key of tokens) root.style.setProperty("--color-" + key, c[key]);
  root.style.colorScheme = light ? "light" : "dark";
  root.dataset.tone = light ? "light" : "dark";
  root.dataset.editor = s.editor ? "match" : "separate";
  root.dataset.palette = t.name;
  const status = light
    ? ["#08734b", "#895200", "#b62537", "#ffe2e5", "#9a182c"]
    : t === presets[1]
      ? ["#57c994", "#f2ba45", "#ff7a7a", "#4a2329", "#ffa8a8"]
      : ["#61d5ad", "#f0bb72", "#ff8486", "#4a2329", "#ffa8a8"];
  ["ok", "warn", "bad", "prod-bg", "prod-fg"].forEach((key, i) =>
    root.style.setProperty("--color-" + key, status[i]),
  );
  window.dispatchEvent(new Event("workspace-theme"));
}
usePalette.subscribe((state, previous) => {
  if (
    display(state) !== display(previous) ||
    state.match !== previous.match ||
    state.editor !== previous.editor
  ) {
    apply(state);
  }
  if (
    !previous.loaded ||
    applyingRead ||
    (state.current === previous.current &&
      state.saved === previous.saved &&
      state.match === previous.match &&
      state.editor === previous.editor)
  ) {
    return;
  }
  revision++;
  unsaved = true;
  if (!canWrite) return;
  const preferences = {
    name: state.current.name,
    saved: state.saved,
    match: state.match,
    editor: state.editor,
  };
  // Apply choices immediately and write in the order the user made them.
  const write = writes.then(async () => {
    try {
      await api.settingSet(APPEARANCE_KEY, preferences);
      if (writes === write) {
        unsaved = false;
        if (usePalette.getState().temporary)
          usePalette.setState({ temporary: false });
      }
    } catch {
      usePalette.setState({ temporary: true });
    }
  });
  writes = write;
});
apply(usePalette.getState());

export function terminalPalette(): ITheme | undefined {
  const s = usePalette.getState();
  if (!s.match) return;
  const c = display(s).colors;
  const light = lum(c.term) > 0.35;
  const colors = light
    ? [
        "#202b3c",
        "#ac263b",
        "#08734b",
        "#8a5200",
        c.accent,
        "#8342a4",
        "#006d7b",
        "#566276",
      ]
    : [
        "#343d4b",
        "#ff8486",
        "#61d5ad",
        "#f0bb72",
        c.accent,
        "#d0a1ff",
        "#78dadc",
        c.text,
      ];
  const [black, red, green, yellow, blue, magenta, cyan, white] = colors;
  return {
    background: c.term,
    foreground: c.text,
    cursor: c.accent,
    cursorAccent: c.term,
    selectionBackground: c["accent-bg"],
    black,
    red,
    green,
    yellow,
    blue,
    magenta,
    cyan,
    white,
    brightBlack: c.muted,
    brightRed: red,
    brightGreen: green,
    brightYellow: yellow,
    brightBlue: blue,
    brightMagenta: magenta,
    brightCyan: cyan,
    brightWhite: c.text,
  };
}
