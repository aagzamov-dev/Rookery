import { useContext, useEffect, useId, useRef, useState } from "react";
import {
  open as openDialog,
  save as saveDialog,
} from "@tauri-apps/plugin-dialog";
import {
  Palette,
  Check,
  Download,
  Upload,
  SlidersHorizontal,
  Trash2,
  Copy,
} from "lucide-react";
import { api, asCoreError } from "../../ipc/api";
import { useTabs } from "../../stores/tabs";
import { ModalsSuspended } from "../../ui/primitives";
import {
  choose,
  contrast,
  display,
  hexPattern,
  labels,
  parseTheme,
  presets,
  tokens,
  usePalette,
  type Theme,
  type Token,
} from "./palette";
import "./appearance.css";

export function ThemeMenu() {
  return useContext(ModalsSuspended) ? null : <ThemePicker />;
}

function ThemePicker() {
  const { current, draft, saved, loaded } = usePalette();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    const item =
      menu.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]') ??
      menu.current?.querySelector<HTMLButtonElement>("button");
    item?.focus();
    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target))
        setOpen(false);
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [open]);

  function close() {
    setOpen(false);
    trigger.current?.focus();
  }

  return (
    <div
      className="themePicker"
      ref={root}
      onBlur={(event) => {
        if (
          event.relatedTarget &&
          !event.currentTarget.contains(event.relatedTarget)
        )
          setOpen(false);
      }}
      onKeyDown={(event) => {
        if (!open || event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
    >
      <button
        type="button"
        ref={trigger}
        aria-label="Workspace theme"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        className="themeTrigger"
        disabled={!loaded}
        onClick={() => setOpen(!open)}
      >
        <Palette size={16} aria-hidden />
        <span>Theme</span>
      </button>
      {open && (
        <div
          id={menuId}
          ref={menu}
          className="quickThemes"
          role="group"
          aria-label="Workspace theme"
        >
          <strong>Workspace theme</strong>
          {[...presets, ...saved].map((theme) => (
            <button
              type="button"
              key={theme.name}
              aria-pressed={theme === current && !draft}
              onClick={() => {
                choose(theme);
                close();
              }}
            >
              <span className="swatches" aria-hidden>
                {[
                  theme.colors.bg,
                  theme.colors.panel2,
                  theme.colors.accent,
                ].map((color, i) => (
                  <i key={i} style={{ background: color }} />
                ))}
              </span>
              <span>{theme.name}</span>
              {theme === current && !draft && <Check size={14} aria-hidden />}
            </button>
          ))}
          <button
            type="button"
            onClick={() => {
              close();
              useTabs.getState().openPage("settings");
              requestAnimationFrame(() =>
                document
                  .getElementById("workspaceColors")
                  ?.scrollIntoView({ block: "nearest" }),
              );
            }}
          >
            <SlidersHorizontal size={14} aria-hidden />
            Customize appearance
          </button>
        </div>
      )}
    </div>
  );
}

function miniature({ colors: c }: Theme) {
  return (
    <span
      aria-hidden
      className="miniApp"
      style={{ background: c.bg, borderColor: c.line }}
    >
      <span style={{ background: c.sidebar, borderColor: c.line }}>
        <i style={{ background: c.accent }} />
        <i style={{ background: c.muted }} />
        <i style={{ background: c.muted }} />
      </span>
      <span>
        <i style={{ background: c.text }} />
        <b style={{ background: c["accent-bg"] }}>
          <i style={{ background: c.accent }} />
        </b>
        <i style={{ background: c.muted }} />
      </span>
    </span>
  );
}
function ColorField({
  token,
  value,
  update,
}: {
  token: Token;
  value: string;
  update: (value: string) => void;
}) {
  const [typing, setTyping] = useState<string | null>(null);
  return (
    <div className="colorField">
      <span>{labels[token]}</span>
      <span>
        <input
          aria-label={labels[token] + " picker"}
          type="color"
          value={value}
          onChange={(e) => {
            setTyping(null);
            update(e.target.value);
          }}
        />
        <input
          aria-label={labels[token] + " hex"}
          spellCheck={false}
          value={typing ?? value}
          maxLength={7}
          aria-invalid={typing !== null && !hexPattern.test(typing)}
          onBlur={() => setTyping(null)}
          onChange={(e) => {
            const v = e.target.value;
            setTyping(v);
            if (hexPattern.test(v)) update(v);
          }}
        />
      </span>
    </div>
  );
}

const JSON_FILTER = [{ name: "JSON", extensions: ["json"] }];
const MAX_THEME_BYTES = 32 * 1024;

export function WorkspaceColors() {
  return useContext(ModalsSuspended) ? null : <WorkspaceStudio />;
}

function WorkspaceStudio() {
  const s = usePalette();
  const { current, draft, saved, loaded } = s;
  const active = display(s);
  const [error, setError] = useState("");
  const [deleting, setDeleting] = useState<Theme | null>(null);
  const [original, setOriginal] = useState<Theme | null>(null);
  const [fileBusy, setFileBusy] = useState(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (usePalette.getState().draft) usePalette.setState({ draft: null });
    };
  }, []);
  const all = [...presets, ...saved];
  const named = (name: string) =>
    all.find((theme) => theme.name.toLowerCase() === name.toLowerCase());

  function edit(theme: Theme, original: Theme | null = null) {
    let name = theme.name;
    let suffix = 1;
    let existing = named(name);
    while (existing && existing !== original) {
      name = theme.name.slice(0, 36) + " copy " + suffix++;
      existing = named(name);
    }
    setOriginal(original);
    setDeleting(null);
    setError("");
    usePalette.setState({ draft: { ...theme, name } });
  }

  async function importTheme() {
    setFileBusy(true);
    setError("");
    try {
      const path = await openDialog({
        multiple: false,
        title: "Import workspace theme",
        filters: JSON_FILTER,
      });
      if (!mounted.current || !path || Array.isArray(path)) return;
      const contents = await api.fileReadText(path);
      if (!mounted.current) return;
      if (new TextEncoder().encode(contents).byteLength > MAX_THEME_BYTES)
        throw new Error("Theme is too large");
      edit(parseTheme(JSON.parse(contents)));
    } catch {
      if (mounted.current)
        setError("Choose a valid Rookery theme JSON file up to 32 KB.");
    } finally {
      if (mounted.current) setFileBusy(false);
    }
  }

  async function exportTheme() {
    setFileBusy(true);
    setError("");
    try {
      const defaultPath = active.name.replace(/[^a-z0-9_-]+/gi, "-") + ".json";
      const path = await saveDialog({
        defaultPath,
        title: "Export workspace theme",
        filters: JSON_FILTER,
      });
      if (mounted.current && path)
        await api.fileWriteText(path, JSON.stringify(active, null, 2));
    } catch (cause) {
      if (mounted.current)
        setError("Could not export theme. " + asCoreError(cause).message);
    } finally {
      if (mounted.current) setFileBusy(false);
    }
  }

  function save() {
    if (!draft) return;
    const name = draft.name.trim();
    const existing = named(name);
    if (!name || (existing && existing !== original)) {
      setError("Choose a unique theme name.");
      return;
    }
    const t = parseTheme({ ...draft, name });
    usePalette.setState({
      saved:
        original && saved.includes(original)
          ? saved.map((v) => (v === original ? t : v))
          : [...saved, t],
      current: t,
      draft: null,
    });
    setError("");
    setOriginal(null);
  }
  const c = active.colors;
  const low = draft
    ? (["text", "muted", "accent"] as const).filter((k) =>
        [c.bg, c.sidebar, c.panel, c.term, c["accent-bg"]].some(
          (bg) => contrast(c[k], bg) < 4.5,
        ),
      )
    : [];
  return (
    <section id="workspaceColors" className="themeStudio" aria-busy={!loaded}>
      <div className="themeBar">
        <h2>Appearance</h2>
        <span>{draft ? "Live preview" : current.name}</span>
        <button
          type="button"
          disabled={!loaded || fileBusy}
          onClick={() => {
            choose(presets[0]);
            setError("");
            setDeleting(null);
          }}
        >
          Reset to default
        </button>
      </div>
      <div className="themeTiles">
        {all.map((t) => (
          <button
            key={t.name}
            type="button"
            disabled={!loaded || fileBusy || !!draft}
            aria-pressed={current === t}
            onClick={() => {
              choose(t);
              setDeleting(null);
              setError("");
            }}
          >
            {miniature(t)}
            <span>
              {t.name}
              {current === t && <Check size={14} aria-hidden />}
            </span>
          </button>
        ))}
      </div>
      {draft ? (
        <div className="colorEditor">
          <div className="themeBar">
            <input
              aria-label="Theme name"
              maxLength={48}
              placeholder="Theme name"
              value={draft.name}
              onChange={(e) => {
                usePalette.setState({
                  draft: { ...draft, name: e.target.value },
                });
                setError("");
              }}
            />
            <button
              type="button"
              onClick={() => {
                choose(current);
                setError("");
              }}
            >
              Cancel
            </button>
            <button type="button" className="paintPrimary" onClick={save}>
              Save theme
            </button>
          </div>
          <div className="colorGrid">
            {tokens.map((k) => (
              <ColorField
                key={k}
                token={k}
                value={c[k]}
                update={(v) =>
                  usePalette.setState({
                    draft: { ...draft, colors: { ...c, [k]: v } },
                  })
                }
              />
            ))}
          </div>
          {low.length > 0 && (
            <p role="status">
              Low contrast on some surfaces for{" "}
              {low.map((k) => labels[k]).join(", ")}. Aim for 4.5:1 or higher.
            </p>
          )}
        </div>
      ) : (
        <div className="themeBar">
          <button
            type="button"
            className="paintPrimary"
            disabled={!loaded || fileBusy}
            onClick={() =>
              edit(current, saved.includes(current) ? current : null)
            }
          >
            <Palette size={14} aria-hidden />
            {saved.includes(current)
              ? "Edit colors & name"
              : "Customize colors"}
          </button>
          {saved.includes(current) && (
            <>
              <button
                type="button"
                disabled={fileBusy}
                onClick={() => edit(current)}
              >
                <Copy size={13} aria-hidden />
                Duplicate
              </button>
              {deleting === current ? (
                <>
                  <button
                    type="button"
                    disabled={fileBusy}
                    onClick={() => setDeleting(null)}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={fileBusy}
                    onClick={() => {
                      usePalette.setState({
                        saved: saved.filter((t) => t !== current),
                        current: presets[0],
                      });
                      setDeleting(null);
                    }}
                  >
                    Confirm delete
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  disabled={fileBusy}
                  onClick={() => setDeleting(current)}
                >
                  <Trash2 size={13} aria-hidden />
                  Delete
                </button>
              )}
            </>
          )}
          <span />
          <button
            type="button"
            disabled={!loaded || fileBusy}
            onClick={() => void importTheme()}
          >
            <Upload size={13} aria-hidden />
            Import JSON
          </button>
          <button
            type="button"
            disabled={!loaded || fileBusy}
            onClick={() => void exportTheme()}
          >
            <Download size={13} aria-hidden />
            Export JSON
          </button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      {s.temporary && (
        <p role="status">
          Theme storage is unavailable. Changes may be lost when you close
          Rookery.
        </p>
      )}
      <div className="themeLinks">
        <label>
          <input
            type="checkbox"
            disabled={!loaded}
            checked={s.match}
            onChange={(e) => usePalette.setState({ match: e.target.checked })}
          />
          Match terminal to workspace
        </label>
        <label>
          <input
            type="checkbox"
            disabled={!loaded}
            checked={s.editor}
            onChange={(e) => usePalette.setState({ editor: e.target.checked })}
          />
          Match editor to workspace
        </label>
        <span>Server-specific terminal themes take priority.</span>
      </div>
    </section>
  );
}
