// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { FileEntry } from "../../ipc/bindings/FileEntry";
import { useFiles } from "../../stores/files";
import { useKeys } from "../../stores/keys";
import { useVault } from "../../stores/vault";
import { COMPUTER_ID } from "../local/target";
import { FileBrowser } from "./FileBrowser";

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    measure: () => {},
    scrollToIndex: () => {},
    getTotalSize: () => 32 * count,
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, start: 32 * index })),
  }),
}));

const entries: FileEntry[] = [
  { name: "logs", path: "/project/logs", kind: "dir", size: 0, mtime: 2, mode: 0o755 },
  { name: "app.ts", path: "/project/app.ts", kind: "file", size: 100, mtime: 1, mode: 0o644 },
  { name: "notes.txt", path: "/project/notes.txt", kind: "file", size: 400, mtime: 3, mode: 0o600 },
];

async function withBrowser(run: (element: HTMLDivElement) => Promise<void>, {
  disconnected = false,
  variant = "full",
}: { disconnected?: boolean; variant?: "full" | "panel" } = {}) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useFiles.getState().byHost;
  const previousVault = useVault.getState().status;
  useVault.setState({ status: { initialised: true, unlocked: true, pin_set: true, pin_disabled: false, pin_length: 4, pin_attempts_left: 5 } });
  const hostId = disconnected ? "cached-host" : COMPUTER_ID;
  useFiles.getState().patch(hostId, {
    path: "/project",
    listings: { "/project": { entries, at: Date.now() } },
  });
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  try {
    await act(async () => root.render(<FileBrowser hostId={hostId} visible={!disconnected} variant={variant} disconnected={disconnected} />));
    await run(element);
  } finally {
    await act(async () => root.unmount());
    element.remove();
    useFiles.setState({ byHost: previous });
    useVault.setState({ status: previousVault });
    vi.unstubAllGlobals();
  }
}

const row = (element: HTMLElement, name: string) =>
  [...element.querySelectorAll<HTMLElement>('[role="row"][aria-selected]')].find((item) => item.textContent?.includes(name))!;

it("sorts and resizes the full table while keeping the selected target", async () => {
  await withBrowser(async (element) => {
    await act(async () => row(element, "app.ts").click());
    const size = element.querySelector<HTMLButtonElement>('[aria-label="Sort by Size"]')!;
    expect(size).toBeTruthy();
    await act(async () => size.click());
    await act(async () => size.click());
    expect(size.closest('[role="columnheader"]')?.getAttribute("aria-sort")).toBe("descending");
    expect([...element.querySelectorAll('[role="row"][aria-selected]')]).toEqual([row(element, "logs"), row(element, "notes.txt"), row(element, "app.ts")]);
    expect(row(element, "app.ts").getAttribute("aria-selected")).toBe("true");
    expect(element.querySelector('[role="group"][aria-label="Actions for app.ts"]')?.textContent).toContain("app.ts");

    const resize = element.querySelector<HTMLElement>('[aria-label="Resize Size column"]')!;
    const previous = Number(resize.getAttribute("aria-valuenow"));
    await act(async () => resize.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
    expect(Number(resize.getAttribute("aria-valuenow"))).toBeGreaterThan(previous);
  });
});

it("uses the displayed row order for keyboard ranges and clears the selection", async () => {
  await withBrowser(async (element) => {
    const grid = element.querySelector<HTMLElement>('[role="grid"]')!;
    await act(async () => grid.focus());
    await act(async () => grid.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true })));
    expect(row(element, "logs").getAttribute("aria-selected")).toBe("true");
    await act(async () => grid.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, shiftKey: true })));
    expect(row(element, "app.ts").getAttribute("aria-selected")).toBe("true");
    expect(element.querySelector('[role="group"][aria-label="Actions for 2 selected items"]')?.textContent).toContain("2 selected");
    await act(async () => grid.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true, metaKey: true })));
    expect(element.querySelectorAll('[aria-selected="true"]')).toHaveLength(3);
    await act(async () => element.querySelector<HTMLButtonElement>('[aria-label="Clear selection"]')!.click());
    expect(element.querySelectorAll('[aria-selected="true"]')).toHaveLength(0);
    expect(document.activeElement).toBe(grid);
  });
});

it.each(["compact", "standard", "spacious"] as const)("opens the focused row or bulk actions from the keyboard at %s spacing", async (density) => {
  const app = useKeys.getState().app;
  useKeys.setState({ app: { ...app, density } });
  try {
    await withBrowser(async (element) => {
      const grid = element.querySelector<HTMLElement>('[role="grid"]')!;
      const press = async (key: string, shiftKey = false) => {
        await act(async () => grid.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true })));
      };
      await act(async () => grid.focus());
      await press("Home");
      await press("ContextMenu");
      expect(document.querySelector('[role="menu"]')?.textContent).toContain("Copy path");
      await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
      expect(document.activeElement).toBe(grid);
      await press("ArrowDown", true);
      await press("F10", true);
      expect(document.querySelector('[role="menu"]')?.textContent).toContain("Copy paths");
      expect(element.querySelectorAll('[aria-selected="true"]')).toHaveLength(2);
    });
  } finally {
    useKeys.setState({ app });
  }
});

it.each(["full", "panel"] as const)("keeps the %s row action visible while its menu has focus", async (variant) => {
  await withBrowser(async (element) => {
    const grid = element.querySelector<HTMLElement>('[role="grid"]')!;
    await act(async () => grid.focus());
    await act(async () => grid.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true })));
    const trigger = row(element, "logs").querySelector<HTMLButtonElement>('[aria-label="Actions for logs"]')!;
    await act(async () => { trigger.focus(); trigger.click(); });

    expect(document.activeElement?.closest('[role="menu"]')).toBeTruthy();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    // A portalled menu cannot keep grid or row focus selectors active.
    expect(trigger.closest('[role="gridcell"]')?.classList.contains(variant === "panel" ? "hidden" : "invisible")).toBe(false);

    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
  }, { variant });
});

it("leaves cached rows visible while disabling actions that use the disconnected server", async () => {
  await withBrowser(async (element) => {
    await act(async () => row(element, "logs").click());
    expect(element.querySelector<HTMLButtonElement>('[aria-label="Open logs"]')?.disabled).toBe(true);
    expect(element.querySelector<HTMLButtonElement>('[aria-label="New"]')?.disabled).toBe(true);
    expect(element.querySelector<HTMLButtonElement>('button[aria-label="Actions for logs"]')?.disabled).toBe(false);
    expect(row(element, "logs").querySelector('svg')).toBeTruthy();
    await act(async () => row(element, "app.ts").click());
    const actions = element.querySelector('[role="group"][aria-label="Actions for app.ts"]')!;
    expect(actions.querySelector<HTMLButtonElement>('[aria-label="Download app.ts"]')?.disabled).toBe(true);
    expect(actions.querySelector<HTMLButtonElement>('[aria-label="Edit app.ts"]')?.disabled).toBe(true);
  }, { disconnected: true });
});

it("puts single and bulk selection actions beside Show hidden in the compact local panel", async () => {
  await withBrowser(async (element) => {
    expect(element.querySelector('[role="columnheader"]')).toBeNull();
    expect(element.querySelector('button[aria-label="Upload"]')).toBeNull();
    const grid = element.querySelector('[role="grid"]')!;
    const footer = grid.nextElementSibling as HTMLElement;
    const folderActions = element.querySelector('[aria-label="Show hidden files"]')?.closest('[role="group"]');
    const selectionSlot = folderActions?.nextElementSibling;
    expect(selectionSlot?.textContent).toContain("Select a file or folder");
    await act(async () => row(element, "logs").click());
    const actions = element.querySelector('[role="group"][aria-label="Actions for logs"]')!;
    expect(actions.parentElement).toBe(selectionSlot);
    expect(actions.querySelector('button[aria-label="Open logs"]')).toBeTruthy();
    expect(footer.textContent).toContain("3 items");
    const toggle = (name: string) => row(element, name).dispatchEvent(new MouseEvent("click", { ctrlKey: true, bubbles: true }));
    await act(async () => toggle("app.ts"));
    expect(element.querySelectorAll('[aria-selected="true"]')).toHaveLength(2);
    const bulkActions = element.querySelector('[role="group"][aria-label="Actions for 2 selected items"]')!;
    expect(bulkActions.parentElement).toBe(selectionSlot);
    const bulkMenu = bulkActions.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
    await act(async () => bulkMenu.click());
    expect(document.querySelector('[role="menu"]')?.textContent).toContain("Copy paths");
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    await act(async () => toggle("logs"));
    expect(element.querySelector('[role="group"][aria-label="Actions for app.ts"]')?.textContent).toContain("app.ts");
  }, { variant: "panel" });
});

it("closes a folder menu when the current path changes", async () => {
  await withBrowser(async (element) => {
    const newButton = element.querySelector<HTMLButtonElement>('button[aria-label="New"]')!;
    await act(async () => newButton.click());
    expect(document.querySelector('[role="menu"]')?.textContent).toContain("New file");
    await act(async () => useFiles.getState().patch(COMPUTER_ID, { path: "/other" }));
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });
});
