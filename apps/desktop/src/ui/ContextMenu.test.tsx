// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ContextMenu } from "./ContextMenu";

it.each(["Escape", "Tab"])("closes on %s and returns keyboard focus to the trigger", (key) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  function Actions() {
    const [open, setOpen] = useState(false);
    return <>
      <button onClick={() => setOpen(true)}>Actions</button>
      {open && <ContextMenu x={0} y={0} onClose={() => setOpen(false)} items={[
        { label: "Unavailable", disabled: true, onClick: () => {} },
        { label: "Rename", onClick: () => {} },
        { label: "Edit", onClick: () => {} },
      ]} />}
    </>;
  }
  try {
    act(() => root.render(<Actions />));
    const trigger = host.querySelector("button")!;
    act(() => { trigger.focus(); trigger.click(); });
    expect(document.activeElement?.textContent).toBe("Rename");
    const press = (pressedKey: string) => {
      const event = new KeyboardEvent("keydown", { key: pressedKey, bubbles: true, cancelable: true });
      act(() => { document.activeElement!.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    press("ArrowDown");
    expect(document.activeElement?.textContent).toBe("Edit");
    expect(press(key)).toBe(key === "Escape");
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
