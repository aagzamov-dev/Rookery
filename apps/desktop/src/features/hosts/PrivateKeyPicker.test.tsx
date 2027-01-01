// @vitest-environment happy-dom
import { open } from "@tauri-apps/plugin-dialog";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../../ipc/api";
import { PrivateKeyPicker } from "./PrivateKeyPicker";

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

const findButton = (container: HTMLElement, text: string) =>
  Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.trim() === text)!;
const typePath = (container: HTMLElement, path: string) => {
  const input = container.querySelector("input")!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, path);
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(open).mockReset();
  vi.unstubAllGlobals();
});

it("keeps the configured path through a scan, and applies detected and custom keys", async () => {
  const listKeys = vi.spyOn(api, "systemKeys")
    .mockResolvedValueOnce(["id_ed25519"])
    .mockResolvedValueOnce(["id_ed25519", "id_work"]);
  const container = document.createElement("div");
  const root = createRoot(container);
  const changePath = vi.fn();
  function Form() {
    const [path, setPath] = useState("/keys/current");
    return <PrivateKeyPicker value={path} onChange={(next) => { changePath(next); setPath(next); }} />;
  }

  try {
    await act(async () => root.render(<Form />));
    const select = container.querySelector('select')!;
    const refresh = container.querySelector<HTMLButtonElement>('[aria-label="Refresh system SSH keys"]')!;
    expect(select.value).toBe("/keys/current");
    expect(container.querySelector("input")).toBeNull();
    await act(async () => refresh.click());
    expect(listKeys).toHaveBeenCalledTimes(2);
    expect(select.value).toBe("/keys/current");

    await act(async () => {
      select.value = "~/.ssh/id_work";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(changePath).toHaveBeenLastCalledWith("~/.ssh/id_work");

    await act(async () => findButton(container, "Add custom path").click());
    await act(async () => typePath(container, "~/.config/ssh/discard"));
    expect(changePath).toHaveBeenCalledTimes(1);
    await act(async () => findButton(container, "Cancel").click());
    expect(container.querySelector("select")?.value).toBe("~/.ssh/id_work");

    await act(async () => findButton(container, "Add custom path").click());
    await act(async () => typePath(container, "~/.config/ssh/custom"));
    await act(async () => findButton(container, "Add").click());
    expect(changePath).toHaveBeenLastCalledWith("~/.config/ssh/custom");
    expect(container.querySelector("select")?.value).toBe("~/.config/ssh/custom");

    await act(async () => findButton(container, "Add custom path").click());
    await act(async () => typePath(container, "/keys/second"));
    await act(async () => findButton(container, "Add").click());
    expect(container.querySelector('option[value="~/.config/ssh/custom"]')).not.toBeNull();
    expect(container.querySelector('option[value="/keys/current"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});

it("supports browsing for a custom path and ignores an outdated file selection", async () => {
  vi.spyOn(api, "systemKeys").mockResolvedValue([]);
  let finishBrowse!: (path: string) => void;
  const result = new Promise<string>((resolve) => { finishBrowse = resolve; });
  const browse = vi.mocked(open).mockReturnValueOnce(result).mockResolvedValueOnce(null).mockResolvedValueOnce("/keys/browsed");
  const container = document.createElement("div");
  const root = createRoot(container);
  const onChange = vi.fn();
  try {
    await act(async () => root.render(<PrivateKeyPicker value="/keys/current" onChange={onChange} />));
    await act(async () => findButton(container, "Add custom path").click());
    await act(async () => findButton(container, "Browse…").click());
    await act(async () => findButton(container, "Cancel").click());
    await act(async () => findButton(container, "Add custom path").click());
    await act(async () => typePath(container, "/keys/typed"));
    await act(async () => finishBrowse("/keys/outdated"));
    expect(container.querySelector("input")?.value).toBe("/keys/typed");

    await act(async () => findButton(container, "Browse…").click());
    expect(container.querySelector("input")?.value).toBe("/keys/typed");
    await act(async () => findButton(container, "Browse…").click());
    expect(browse).toHaveBeenCalledTimes(3);
    expect(container.querySelector("input")?.value).toBe("/keys/browsed");
    expect(onChange).not.toHaveBeenCalled();
    await act(async () => findButton(container, "Add").click());
    expect(onChange).toHaveBeenCalledWith("/keys/browsed");
  } finally {
    await act(async () => root.unmount());
  }
});

it("reports a failed key scan and retries without changing the selected file", async () => {
  vi.spyOn(api, "systemKeys").mockRejectedValueOnce(new Error("Cannot read ~/.ssh")).mockResolvedValueOnce(["id_work"]);
  const container = document.createElement("div");
  const root = createRoot(container);
  const onChange = vi.fn();
  try {
    await act(async () => root.render(<PrivateKeyPicker value="/keys/custom" onChange={onChange} />));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Cannot read ~/.ssh");

    const refresh = container.querySelector<HTMLButtonElement>('[aria-label="Refresh system SSH keys"]')!;
    await act(async () => refresh.click());
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('option[value="~/.ssh/id_work"]')).not.toBeNull();
    expect(container.querySelector("select")?.value).toBe("/keys/custom");
    expect(onChange).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});

it("ignores a file returned after the key picker unmounts", async () => {
  vi.spyOn(api, "systemKeys").mockResolvedValue([]);
  let finishBrowse!: (path: string) => void;
  const result = new Promise<string>((resolve) => { finishBrowse = resolve; });
  const browse = vi.mocked(open).mockReturnValueOnce(result);
  const container = document.createElement("div");
  const root = createRoot(container);
  const onChange = vi.fn();
  try {
    await act(async () => root.render(<PrivateKeyPicker value="" onChange={onChange} />));
    await act(async () => findButton(container, "Add custom path").click());
    await act(async () => findButton(container, "Browse…").click());
    expect(browse).toHaveBeenCalledTimes(1);
    await act(async () => root.render(null));
    await act(async () => finishBrowse("/keys/old-mode"));
    expect(onChange).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});
