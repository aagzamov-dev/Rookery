// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ModalsSuspended } from "./primitives";
import { useButtonHints } from "./useButtonHints";

function Actions({ titleOnly = false }: { titleOnly?: boolean }) {
  useButtonHints();
  return <button aria-label={titleOnly ? undefined : "Copy path"} title="Copy path"><svg /></button>;
}

it("preserves the accessible name of an icon button labeled by its title", () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const el = document.body.appendChild(document.createElement("div"));
  const root = createRoot(el);
  try {
    act(() => root.render(<Actions titleOnly />));
    const button = el.querySelector("button")!;
    button.dispatchEvent(new Event("pointerover", { bubbles: true }));
    vi.advanceTimersByTime(300);
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe("Copy path");
    expect(button.title).toBe("Copy path");
  } finally {
    act(() => root.unmount());
    el.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("clears a pending or visible icon hint when the workspace locks", () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const el = document.body.appendChild(document.createElement("div"));
  const root = createRoot(el);
  try {
    const render = (locked: boolean) => act(() => root.render(
      <ModalsSuspended.Provider value={locked}><Actions /></ModalsSuspended.Provider>
    ));
    render(false);
    const hover = () => el.querySelector("svg")!.dispatchEvent(new Event("pointerover", { bubbles: true }));
    hover();
    vi.advanceTimersByTime(300);
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe("Copy path");
    render(true);
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    expect(el.querySelector("button")!.title).toBe("Copy path");
    render(false);
    hover();
    render(true);
    vi.advanceTimersByTime(300);
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  } finally {
    act(() => root.unmount());
    el.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
