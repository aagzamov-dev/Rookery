import { useContext, useLayoutEffect } from "react";
import { ModalsSuspended } from "./primitives";

/** Delegate icon hints so buttons in menus and portal dialogs share one tooltip. */
export function useButtonHints() {
  const suspended = useContext(ModalsSuspended);
  useLayoutEffect(() => {
    if (suspended) return;
    const hint = document.createElement("div");
    hint.className = "buttonHint";
    hint.setAttribute("role", "tooltip");
    let owner: HTMLElement | null = null;
    let title = "";
    let timer = 0;

    function hide() {
      window.clearTimeout(timer);
      if (owner && title && !owner.hasAttribute("title")) owner.title = title;
      owner = null;
      hint.remove();
    }

    function show(event: Event) {
      if (!(event.target instanceof Element)) return;
      const button = event.target.closest<HTMLElement>("button,[role=button]");
      if (!button || button === owner || button.textContent?.trim()) return;
      if (event.type === "focusin" && !button.matches(":focus-visible")) return;
      hide();
      const accessibleLabel = button.getAttribute("aria-label");
      const label = accessibleLabel || button.title;
      if (!label) return;
      owner = button;
      // A title-only control still needs its accessible name while the hint is open.
      title = accessibleLabel ? button.title : "";
      if (title) button.removeAttribute("title");
      timer = window.setTimeout(() => {
        if (!button.isConnected) return hide();
        const box = button.getBoundingClientRect();
        hint.textContent = label;
        document.body.append(hint);
        const center = box.left + (box.width - hint.offsetWidth) / 2;
        hint.style.left = Math.max(6, Math.min(innerWidth - hint.offsetWidth - 6, center)) + "px";
        hint.style.top = (box.top > hint.offsetHeight + 12 ? box.top - hint.offsetHeight - 6 : box.bottom + 6) + "px";
      }, event.type === "focusin" ? 0 : 220);
    }

    const controller = new AbortController();
    const { signal } = controller;
    document.addEventListener("pointerover", show, { signal });
    document.addEventListener("focusin", show, { signal });
    document.addEventListener("pointerout", (e) => {
      if (owner && !(e.relatedTarget instanceof Node && owner.contains(e.relatedTarget))) hide();
    }, { signal });
    document.addEventListener("scroll", (e) => {
      if (owner && e.target instanceof Node && e.target.contains(owner)) hide();
    }, { capture: true, signal });
    for (const type of ["pointerdown", "keydown", "focusout"]) {
      document.addEventListener(type, hide, { capture: true, signal });
    }
    window.addEventListener("blur", hide, { signal });
    window.addEventListener("resize", hide, { signal });
    return () => { controller.abort(); hide(); };
  }, [suspended]);
}
