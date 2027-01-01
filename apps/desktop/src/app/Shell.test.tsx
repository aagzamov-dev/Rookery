// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { NewTabButton } from "./Shell";
import { useLocalShells } from "../features/local/LocalTab";

it("keeps the local shell menu outside the scrolling tab strip and closes it with Escape", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const original = useLocalShells.getState();
  useLocalShells.setState({ shells: [{ id: "zsh", label: "zsh", program: "zsh", args: [] }] });
  const bar = document.body.appendChild(document.createElement("div"));
  const root = createRoot(bar);
  try {
    await act(async () => root.render(<NewTabButton />));
    const trigger = bar.querySelector("button")!;
    act(() => { trigger.focus(); trigger.click(); });
    const menu = document.querySelector('[role="menu"]')!;
    expect(menu.parentElement).toBe(document.body);
    expect(document.activeElement?.textContent?.trim()).toBe("zsh");
    act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  } finally {
    await act(async () => root.unmount());
    bar.remove();
    useLocalShells.setState(original);
    vi.unstubAllGlobals();
  }
});
