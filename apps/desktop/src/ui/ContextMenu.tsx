import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { Check } from "lucide-react";
import { useVault } from "../stores/vault";
import { ModalsSuspended } from "./primitives";

export type MenuItem =
  | { kind?: "item"; label: string; icon?: ReactNode; onClick: () => void; checked?: boolean; disabled?: boolean; danger?: boolean }
  | { kind: "separator" }
  | { kind: "label"; label: string };

type MenuProps = { x: number; y: number; items: MenuItem[]; onClose: () => void; className?: string; label?: string; trigger?: HTMLElement };

/** Portals live outside the hidden shell. Unmount their global handlers on lock too. */
export function ContextMenu(props: MenuProps) {
  return useContext(ModalsSuspended) ? null : <VisibleMenu {...props} />;
}

/** Right-click menu at the pointer. Closes on outside click, Esc, scroll or blur. */
function VisibleMenu({ x, y, items, onClose, className, label, trigger }: MenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const [pos, setPos] = useState({ x, y });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && !el.contains(active)) opener.current ??= active;
    const r = el.getBoundingClientRect();
    setPos({ x: Math.max(8, Math.min(x, window.innerWidth - r.width - 8)), y: Math.max(8, Math.min(y, window.innerHeight - r.height - 8)) });
    if (active === el || !el.contains(active)) (el.querySelector<HTMLButtonElement>("button:not([disabled])") ?? el).focus();
  }, [x, y, items]);

  const closeWithFocus = useCallback(() => {
    const previous = trigger ?? opener.current;
    if (previous?.isConnected && !previous.closest("[hidden], [inert]")) previous.focus();
    onClose();
  }, [onClose, trigger]);

  useEffect(() => {
    const outside = (e: Event) => {
      if (!(e.target instanceof Node) || ref.current?.contains(e.target)) return;
      if (e.type === "mousedown" && trigger?.contains(e.target)) return;
      onClose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeWithFocus();
      } else if (e.key === "Tab") {
        closeWithFocus();
      } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
        e.preventDefault();
        const list = [...(ref.current?.querySelectorAll<HTMLButtonElement>("button:not([disabled])") ?? [])];
        if (!list.length) return;
        const index = list.findIndex((item) => item === document.activeElement);
        if (e.key === "Home" || (index < 0 && e.key === "ArrowDown")) list[0].focus();
        else if (e.key === "End" || index < 0) list.at(-1)?.focus();
        else list[(index + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length].focus();
      }
    };
    window.addEventListener("mousedown", outside, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("blur", onClose);
    window.addEventListener("wheel", outside, { passive: true });
    return () => {
      window.removeEventListener("mousedown", outside, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", onClose);
      window.removeEventListener("wheel", outside);
    };
  }, [closeWithFocus, onClose, trigger]);

  return createPortal(
    <div
      ref={ref}
      role="menu"
      aria-label={label}
      tabIndex={-1}
      className={clsx("fixed z-50 max-h-[calc(100vh-16px)] min-w-[min(200px,calc(100vw-16px))] max-w-[calc(100vw-16px)] overflow-auto rounded-lg border border-line bg-panel p-1 shadow-xl", className)}
      style={{ left: pos.x, top: pos.y }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {items.map((it, i) =>
        it.kind === "separator" ? (
          <div key={i} role="separator" className="my-1 h-px bg-line" />
        ) : it.kind === "label" ? (
          <div key={i} className="px-2.5 pt-1.5 pb-1 text-[11px] font-semibold text-muted">
            {it.label}
          </div>
        ) : (
          <button
            key={i}
            role={it.checked === undefined ? "menuitem" : "menuitemcheckbox"}
            aria-checked={it.checked}
            tabIndex={-1}
            disabled={it.disabled}
            onClick={() => {
              closeWithFocus();
              it.onClick();
            }}
            className={clsx(
              "flex min-h-8 w-full items-center gap-2 rounded-md px-2.5 text-left text-[13px] outline-none disabled:opacity-40",
              it.danger ? "text-prod-fg hover:bg-[#33232A] focus:bg-[#33232A]" : "hover:bg-panel2 focus:bg-panel2",
            )}
          >
            <span className="grid w-4 place-items-center text-muted">{it.checked ? <Check size={13} className="text-accent" /> : it.icon}</span>
            <span className="flex-1 [overflow-wrap:anywhere]">{it.label}</span>
          </button>
        ),
      )}
    </div>,
    document.body,
  );
}

/** `const menu = useContextMenu(); <div onContextMenu={menu.open(items)}>…{menu.node}` */
export function useContextMenu(className?: string) {
  const [state, setState] = useState<{ x: number; y: number; items: MenuItem[]; trigger?: HTMLElement } | null>(null);
  const unlocked = useVault((s) => !!s.status?.unlocked);
  const close = useCallback(() => setState(null), []);
  useEffect(() => { if (!unlocked) setState(null); }, [unlocked]);
  return {
    close,
    isOpen: state !== null && unlocked,
    open: (items: MenuItem[] | (() => MenuItem[])) => (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setState({ x: e.clientX, y: e.clientY, items: typeof items === "function" ? items() : items });
    },
    /** For a ⋮ button: opens under the button (also when pressed with the keyboard). */
    below: (items: MenuItem[] | (() => MenuItem[])) => (e: React.MouseEvent<HTMLElement>) => {
      e.preventDefault();
      e.stopPropagation();
      const r = e.currentTarget.getBoundingClientRect();
      const trigger = e.currentTarget;
      const nextItems = typeof items === "function" ? items() : items;
      setState((current) => current?.trigger === trigger ? null : { x: r.left, y: r.bottom + 2, items: nextItems, trigger });
    },
    node: state && unlocked && <ContextMenu {...state} onClose={close} className={className} />,
  };
}
