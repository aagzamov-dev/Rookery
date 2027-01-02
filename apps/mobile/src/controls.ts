export const defaults = {
  utf8Hosts: [] as string[],
  auto: false,
  checkUpdates: true,
  wifiOnly: true,
  saver: true,
  threshold: 15,
  interval: 5,
  layout: "Standard",
  font: 13,
  extra: true,
  light: false,
};
export type Preferences = typeof defaults;
export type Conditions = { battery: number | null; wifi: boolean };
export const layouts = ["Compact", "Standard", "Advanced"];
export function readPreferences(raw: unknown): Preferences {
  const prefs = { ...defaults };
  if (!raw || typeof raw !== "object") return prefs;
  if ("utf8Hosts" in raw && Array.isArray(raw.utf8Hosts))
    prefs.utf8Hosts = raw.utf8Hosts.filter(
      (id): id is string => typeof id === "string",
    );
  for (const key of [
    "auto",
    "checkUpdates",
    "wifiOnly",
    "saver",
    "extra",
    "light",
  ] as const) {
    const v = Reflect.get(raw, key);
    if (typeof v === "boolean") prefs[key] = v;
  }
  if (
    "threshold" in raw &&
    typeof raw.threshold === "number" &&
    Number.isInteger(raw.threshold) &&
    raw.threshold >= 1 &&
    raw.threshold <= 100
  )
    prefs.threshold = raw.threshold;
  if (
    "interval" in raw &&
    typeof raw.interval === "number" &&
    [5, 10, 30].includes(raw.interval)
  )
    prefs.interval = raw.interval;
  if (
    "layout" in raw &&
    typeof raw.layout === "string" &&
    layouts.includes(raw.layout)
  )
    prefs.layout = raw.layout;
  if (
    "font" in raw &&
    typeof raw.font === "number" &&
    Number.isInteger(raw.font) &&
    raw.font >= 11 &&
    raw.font <= 18
  )
    prefs.font = raw.font;
  return prefs;
}
export function pauseReason(p: Preferences, device: Conditions) {
  if (p.wifiOnly && !device.wifi) return "Waiting for Wi-Fi";
  if (p.saver) {
    if (device.battery == null) return "Battery level unavailable";
    if (device.battery < p.threshold)
      return "Paused below " + p.threshold + "%";
  }
  return "";
}
export const rows = [
  ["Esc", "Tab", "Ctrl", "Alt", "←", "↑", "↓", "→"],
  ["^C", "^D", "^Z", "/", "-", "|", "~", ":"],
  ["Home", "End", "PgUp", "PgDn", "_", ";"],
];
const codes: Record<string, string> = {
  Esc: "\x1b",
  Tab: "\t",
  "←": "\x1b[D",
  "↑": "\x1b[A",
  "↓": "\x1b[B",
  "→": "\x1b[C",
  Home: "\x1b[H",
  End: "\x1b[F",
  PgUp: "\x1b[5~",
  PgDn: "\x1b[6~",
  "^C": "\x03",
  "^D": "\x04",
  "^Z": "\x1a",
};
export function keySequence(
  key: string,
  ctrl: boolean,
  alt: boolean,
  application = false,
) {
  let data = codes[key] ?? key;
  if (application && /^\x1b\[[ABCDHF]$/.test(data))
    data = data.replace("[", "O");
  if (ctrl && /^[A-Za-z@\[\\\]\^_ ]$/.test(data))
    data = String.fromCharCode(data.toUpperCase().charCodeAt(0) & 31);
  return alt ? "\x1b" + data : data;
}
// No enter, terminal escapes or literal tabs can bypass the insertion preview.
export const safeInsertion = (text: string) =>
  text.length > 0 && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(text);
