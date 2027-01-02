// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "./App";
import { invoke } from "@tauri-apps/api/core";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  isTauri: () => true,
}));
const call = vi.mocked(invoke);
const container = document.createElement("div");
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error()));
  document.body.append(container);
  root = createRoot(container);
  call.mockImplementation(async (command) => {
    switch (command) {
      case "vault_status":
        return { initialised: true, unlocked: false };
      case "vault_unlock_master":
        return { initialised: true, unlocked: true };
      case "vault_lock":
        return { initialised: true, unlocked: false };
      case "hosts_list":
        return [{ id: "h", name: "Example", address: "192.0.2.1", port: 22 }];
      case "refresh_host":
        throw { kind: "unknown_host_key", fingerprint: "SHA256:sample" };
      default:
        return [];
    }
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  call.mockReset();
});
async function unlock() {
  await act(async () => root.render(<App />));
  expect(call.mock.calls.map(([cmd]) => cmd)).toEqual([
    "vault_status",
    "biometric",
  ]);
  container.querySelector("input")!.value = "example password";
  await act(async () => container.querySelector("form")!.requestSubmit());
}
it("loads a local dashboard only after unlock and does not open SSH automatically", async () => {
  await unlock();
  expect(container.textContent).toContain("Example");
  expect(
    call.mock.calls.some(
      ([cmd]) => cmd === "refresh_host" || cmd === "sync_run",
    ),
  ).toBe(false);
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>('[aria-label="Lock vault"]')!
      .click(),
  );
  expect(container.textContent).not.toContain("Example");
  expect(call).toHaveBeenCalledWith("vault_lock", { closeSessions: true });
});
it("requires explicit host trust before collecting a snapshot", async () => {
  await unlock();
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>('[aria-label="Refresh Example"]')!
      .click(),
  );
  expect(container.textContent).toContain("SHA256:sample");
  expect(
    call.mock.calls.some(
      ([cmd]) => cmd === "host_trust_key" || cmd === "sync_run",
    ),
  ).toBe(false);
});

it("blocks a changed host key without offering trust", async () => {
  await unlock();
  call.mockRejectedValueOnce({
    kind: "host_key_changed",
    message: "Host key changed",
    fingerprint: "changed",
  });
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>('[aria-label="Refresh Example"]')!
      .click(),
  );
  expect(container.textContent).toContain("Host key changed");
  expect(container.textContent).not.toContain("Trust and refresh");
});
it("relocks when the phone view is hidden", async () => {
  await unlock();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  try {
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(container.textContent).not.toContain("Example");
    expect(call).toHaveBeenCalledWith("vault_lock", { closeSessions: true });
  } finally {
    hidden.mockRestore();
  }
});
it("saves a private login without contacting a server", async () => {
  await unlock();
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>('[aria-label="Add server"]')!
      .click(),
  );
  for (const [field, value] of Object.entries({
    name: "API",
    address: "192.0.2.20",
    username: "ops",
    password: "fixture",
  })) {
    container.querySelector<HTMLInputElement>('[name="' + field + '"]')!.value =
      value;
  }
  await act(async () => container.querySelector("form")!.requestSubmit());
  expect(call).toHaveBeenCalledWith(
    "host_login_save",
    expect.objectContaining({
      privateLogin: true,
      identity: expect.objectContaining({ username: "ops" }),
      password: "fixture",
      key: null,
    }),
  );
  expect(call.mock.calls.some(([cmd]) => cmd === "refresh_host")).toBe(false);
});

const events = new Set<(event: { payload: unknown }) => void>();
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (_name: string, fn: (event: { payload: unknown }) => void) => {
    events.add(fn);
    return () => events.delete(fn);
  },
}));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    options = {};
    modes = {};
    hasSelection() {
      return false;
    }
    onData(handler: (s: string) => void) {
      this.input = handler;
    }
    input = (_s: string) => {};
    paste(s: string) {
      this.input(s);
    }
    write(_bytes: Uint8Array) {}
    loadAddon() {}
    textarea = document.createElement("textarea");
    open(element: HTMLElement) {
      element.append(this.textarea);
    }
    dispose() {
      this.textarea.remove();
    }
    focus() {
      this.textarea.focus();
    }
    blur() {
      this.textarea.blur();
    }
    onResize() {}
  },
}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit() {}
  },
}));
async function click(name: string) {
  const button = Array.from(container.querySelectorAll("button")).find(
    (b) =>
      !b.closest("[hidden]") &&
      (b.getAttribute("aria-label") === name || b.textContent?.trim() === name),
  );
  expect(button, "missing " + name).toBeDefined();
  await act(async () => button!.click());
}
async function viewServer() {
  await unlock();
  await act(async () =>
    container.querySelector<HTMLButtonElement>(".host")!.click(),
  );
}
it("ends live health on navigation and keeps terminal writes bound to each shell", async () => {
  await viewServer();
  expect(call).toHaveBeenCalledWith("watch_health", {
    hostId: "h",
    seconds: 5,
  });
  call.mockResolvedValueOnce("one");
  await click("Open terminal");
  expect(call).toHaveBeenCalledWith("unsubscribe", expect.anything());
  expect(call).toHaveBeenCalledWith("term_ready", { termId: "one" });
  await click("^C");
  expect(call).toHaveBeenCalledWith("term_write", {
    termId: "one",
    data: "\x03",
  });
  await click("Terminal sessions");
  call.mockResolvedValueOnce("two");
  await click("New session on Example");
  await click("Tab");
  expect(call).toHaveBeenCalledWith("term_write", {
    termId: "two",
    data: "\t",
  });
  await click("Terminal sessions");
  await click("Close shell 1 on Example");
  expect(call).not.toHaveBeenCalledWith("term_close", { termId: "one" });
  await click("Close shell");
  expect(call).toHaveBeenCalledWith("term_close", { termId: "one" });
  await click("Dismiss");
  expect(container.textContent).toContain("Shell 2");
});
it("previews a paste and never replays it after a shell exit", async () => {
  await viewServer();
  call.mockResolvedValueOnce("one");
  await click("Open terminal");
  call.mockResolvedValueOnce("docker ps");
  await click("Preview paste");
  expect(container.textContent).toContain("docker ps");
  expect(call.mock.calls.some(([name]) => name === "term_write")).toBe(false);
  await click("Insert");
  expect(call).toHaveBeenCalledWith("term_write", {
    termId: "one",
    data: "docker ps",
  });
  await act(async () => {
    for (const f of events)
      f({
        payload: {
          type: "term_exit",
          term_id: "one",
          reason: "connection lost",
        },
      });
  });
  expect(container.textContent).toContain("Reconnect");
  call.mockResolvedValueOnce("next");
  await click("Reconnect");
  expect(call.mock.calls.filter(([cmd]) => cmd === "term_write")).toHaveLength(
    1,
  );
});
it("keeps the saved login and version when editing without a replacement password", async () => {
  const { saveServer } = await import("./api");
  const form = new FormData();
  for (const [k, v] of Object.entries({
    name: "Renamed",
    address: "192.0.2.2",
    port: "22",
    username: "ops",
    auth: "password",
    group: "g",
  }))
    form.set(k, v);
  await saveServer(
    form,
    {
      id: "h",
      identity_id: "private-1",
      updated_at: 34,
    } as import("./api").Host,
    {
      id: "private-1",
      auth: "password",
      updated_at: 22,
    } as import("./api").Identity,
  );
  expect(call).toHaveBeenCalledWith(
    "host_login_save",
    expect.objectContaining({
      sourceId: "private-1",
      sourceVersion: 22,
      password: null,
      host: expect.objectContaining({
        id: "h",
        name: "Renamed",
        updated_at: 34,
        group_id: "g",
      }),
    }),
  );
});

it.each([true, false])(
  "shows the fingerprint when session error arrives first = %s",
  async (first) => {
    const original = call.getMockImplementation()!;
    const fail = () => {
      for (const f of events)
        f({
          payload: { type: "session", info: { host_id: "h", state: "error" } },
        });
    };
    call.mockImplementation(async (cmd, args) => {
      if (cmd !== "watch_health") return original(cmd, args);
      if (first) fail();
      throw { kind: "unknown_host_key", fingerprint: "SHA256:health" };
    });
    await viewServer();
    if (!first) await act(async () => fail());
    expect(container.textContent).toContain("SHA256:health");
  },
);

it("waits for Wi-Fi and the chosen battery threshold before refreshing a trusted host", async () => {
  const original = call.getMockImplementation()!;
  const device = { wifi: false, battery: 50 };
  call.mockImplementation(async (cmd, args) => {
    if (cmd === "known_hosts_list") return [{ host_id: "h" }];
    if (cmd === "device_conditions") return device;
    if (cmd === "refresh_host") return;
    return original(cmd, args);
  });
  localStorage.setItem(
    "rookery.android.preferences",
    JSON.stringify({ auto: true, threshold: 35 }),
  );
  vi.useFakeTimers();
  const tick = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
  try {
    await unlock();
    await tick();
    expect(container.textContent).toContain("Waiting for Wi-Fi");
    device.wifi = true;
    device.battery = 34;
    await tick();
    expect(container.textContent).toContain("Paused below 35%");
    expect(call).not.toHaveBeenCalledWith("refresh_host", { hostId: "h" });
    device.battery = 35;
    await tick();
    expect(call).toHaveBeenCalledWith("refresh_host", { hostId: "h" });
  } finally {
    vi.useRealTimers();
    localStorage.clear();
  }
});

it("previews a snippet before inserting it without Enter", async () => {
  const original = call.getMockImplementation()!;
  call.mockImplementation(async (cmd, args) =>
    cmd === "snippets_list"
      ? [
          {
            id: "s",
            kind: "shell",
            scope: "all",
            steps: [],
            vars: [],
            name: "Usage",
            command: "df -h",
          },
        ]
      : original(cmd, args),
  );
  await viewServer();
  call.mockResolvedValueOnce("one");
  await click("Open terminal");
  await click("Insert snippet");
  await click("Insert in Example · Shell 1");
  expect(call.mock.calls.some(([cmd]) => cmd === "term_write")).toBe(false);
  await click("Insert");
  expect(call).toHaveBeenCalledWith("term_write", {
    termId: "one",
    data: "df -h",
  });
});

it("does not swipe from one server into another", async () => {
  const original = call.getMockImplementation()!;
  call.mockImplementation(async (cmd, args) =>
    cmd === "hosts_list"
      ? [
          { id: "h", name: "Example" },
          { id: "p", name: "Production", env_label: "prod" },
        ]
      : original(cmd, args),
  );
  await viewServer();
  call.mockResolvedValueOnce("one");
  await click("Open terminal");
  await click("Terminal sessions");
  await click("Choose another host");
  await act(async () =>
    container.querySelectorAll<HTMLButtonElement>(".host")[1].click(),
  );
  call.mockResolvedValueOnce("two");
  await click("Open terminal");
  const screen = container.querySelector(".terminal:not([hidden]) .screen")!;
  await act(async () => {
    for (const [name, x] of [
      ["touchstart", 200],
      ["touchend", 10],
    ] as const) {
      const point = [{ clientX: x, clientY: 10 }];
      screen.dispatchEvent(
        Object.assign(new Event(name, { bubbles: true }), {
          touches: point,
          changedTouches: point,
        }),
      );
    }
  });
  await click("Tab");
  expect(call).toHaveBeenCalledWith("term_write", {
    termId: "two",
    data: "\t",
  });
});

it("keeps the phone keyboard independent of the accessory rows", async () => {
  await viewServer();
  call.mockResolvedValueOnce("one");
  await click("Open terminal");
  const input = container.querySelector(".screen textarea")!;
  const toggle = container.querySelector<HTMLButtonElement>(
    '[aria-label="Toggle accessory keys"]',
  )!;
  expect(document.activeElement).toBe(input);
  async function tapToggle() {
    await act(async () => {
      const down = new Event("pointerdown", {
        bubbles: true,
        cancelable: true,
      });
      if (toggle.dispatchEvent(down)) toggle.focus();
      toggle.click();
    });
  }
  await click("Ctrl");
  await tapToggle();
  expect(container.querySelector(".keys")).toBeNull();
  expect(document.activeElement).toBe(input);
  await tapToggle();
  expect(container.querySelectorAll(".keys")).toHaveLength(2);
  expect(container.querySelector('.keys [aria-pressed="true"]')).toBeNull();
  await click("Show or hide keyboard");
  await tapToggle();
  await tapToggle();
  await click("Tab");
  expect(document.activeElement).not.toBe(input);
  expect(call).toHaveBeenCalledWith("term_write", {
    termId: "one",
    data: "\t",
  });
  await click("Show or hide keyboard");
  expect(document.activeElement).toBe(input);
});

it("reopens the keyboard in one tap after Android Back leaves xterm focused", async () => {
  await viewServer();
  call.mockResolvedValueOnce("one");
  await click("Open terminal");
  const input = container.querySelector(".screen textarea")!;
  expect(document.activeElement).toBe(input);
  document.documentElement.dataset.imeVisible = "false";
  try {
    await click("Show or hide keyboard");
    expect(document.activeElement).toBe(input);
  } finally {
    delete document.documentElement.dataset.imeVisible;
  }
});

it("blocks multiline Android keyboard commits before terminal input", async () => {
  await viewServer();
  call.mockResolvedValueOnce("one");
  await click("Open terminal");
  const screen = container.querySelector(".screen")!;
  const commit = new InputEvent("beforeinput", {
    bubbles: true,
    cancelable: true,
    inputType: "insertText",
    data: "uptime\nwhoami",
  });
  await act(async () => {
    screen.dispatchEvent(commit);
  });
  expect(commit.defaultPrevented).toBe(true);
  expect(container.textContent).toContain("Use a single line");
  expect(call.mock.calls.some(([cmd]) => cmd === "term_write")).toBe(false);
});

it("confirms the container and host before a Docker restart", async () => {
  await viewServer();
  await click("Docker");
  await act(async () => {
    for (const f of events)
      f({
        payload: {
          type: "docker_list",
          host_id: "h",
          containers: [
            { id: "abc123", name: "web", state: "running", image: "nginx" },
          ],
        },
      });
  });
  await click("Restart");
  expect(container.textContent).toContain("Restart web on Example?");
  expect(call.mock.calls.some(([c]) => c === "container_action")).toBe(false);
  await click("Confirm restart");
  expect(call).toHaveBeenCalledWith("container_action", {
    hostId: "h",
    container: "abc123",
    action: "restart",
    confirmed: true,
  });
});
it("keeps logs isolated and releases the subscription when paused", async () => {
  await viewServer();
  await click("System logs");
  await act(async () => {
    for (const f of events)
      for (const host_id of ["h", "other"])
        f({
          payload: {
            type: "log_lines",
            host_id,
            stream: "journal",
            lines: ["line-" + host_id],
          },
        });
  });
  expect(container.textContent).toContain("line-h");
  expect(container.textContent).not.toContain("line-other");
  const count = call.mock.calls.filter(([c]) => c === "unsubscribe").length;
  await click("Pause");
  expect(call.mock.calls.filter(([c]) => c === "unsubscribe")).toHaveLength(
    count + 1,
  );
});
it("submits the configured PIN length and retains master recovery", async () => {
  call.mockResolvedValueOnce({
    initialised: true,
    unlocked: false,
    pin_set: true,
    pin_length: 4,
  });
  await act(async () => root.render(<App />));
  call.mockRejectedValueOnce({ message: "Wrong PIN" });
  for (const k of "4938") await click(k);
  expect(call).toHaveBeenCalledWith("vault_unlock_pin", { pin: "4938" });
  await click("Use master password");
  expect(container.querySelector('input[name="master"]')).toBeTruthy();
});
it("requires inspection before offering a backup merge", async () => {
  await unlock();
  await click("Settings");
  await click("Backup & restore");
  expect(container.textContent).toContain("Choose .rookerybackup");
  expect(container.textContent).not.toContain("Confirm merge");
});
it("discards a selected file when leaving backup review", async () => {
  await unlock();
  await click("Settings");
  await click("Backup & restore");
  call.mockResolvedValueOnce("selected-file");
  await click("Choose .rookerybackup");
  call.mockResolvedValueOnce({
    device_name: "PC",
    hosts: 1,
    identities: 1,
    snippets: 0,
    groups: 0,
  });
  container.querySelector<HTMLInputElement>("[name=password]")!.value =
    "test password";
  await click("Review backup");
  expect(container.textContent).toContain("Review PC");
  await click("Back");
  expect(call).toHaveBeenCalledWith("discard_backup", { id: "selected-file" });
  expect(call.mock.calls.some(([name]) => name === "merge_backup")).toBe(false);
});
it("locks at the selected delay while hidden", async () => {
  localStorage.setItem("rookery.lockSeconds", "30");
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  try {
    hidden.mockReturnValue(false);
    await unlock();
    hidden.mockReturnValue(true);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(29999);
    });
    expect(call).not.toHaveBeenCalledWith("vault_lock", expect.anything());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(call).toHaveBeenCalledWith("vault_lock", { closeSessions: true });
  } finally {
    hidden.mockRestore();
    vi.useRealTimers();
    localStorage.clear();
  }
});
it("identifies the backup password separately from the phone master password", async () => {
  await unlock();
  await click("Settings");
  await click("Backup & restore");
  call.mockResolvedValueOnce("selected-file");
  await click("Choose .rookerybackup");
  call.mockRejectedValueOnce({
    kind: "wrong_password",
    message: "wrong master password",
  });
  container.querySelector<HTMLInputElement>("[name=password]")!.value = "wrong";
  await click("Review backup");
  expect(container.textContent).toContain("Check the backup password");
  expect(container.textContent).not.toContain("Confirm merge");
});

let pressBack: () => void = () => {};
const quit = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/app", () => ({
  onBackButtonPress: async (fn: () => void) => {
    pressBack = fn;
    return {
      unregister: async () => {
        pressBack = () => {};
      },
    };
  },
  exit: quit,
}));
async function androidBack() {
  await act(async () => pressBack());
}

it("accepts eight characters and recommends a longer master password", async () => {
  call.mockResolvedValueOnce({ initialised: false, unlocked: false });
  await act(async () => root.render(<App />));
  const input = container.querySelector<HTMLInputElement>("[name=master]")!;
  expect(input.minLength).toBe(8);
  for (const i of container.querySelectorAll("input")) i.value = "abcdefgh";
  await act(async () =>
    input.dispatchEvent(new Event("input", { bubbles: true })),
  );
  expect(container.textContent).toContain("16 or more");
  await click("Create vault");
  expect(call).toHaveBeenCalledWith("vault_create", { master: "abcdefgh" });
});
it("opens biometrics once on launch, leaves PIN usable after cancellation", async () => {
  call
    .mockResolvedValueOnce({
      initialised: true,
      unlocked: false,
      pin_set: true,
      pin_length: 4,
    })
    .mockResolvedValueOnce(true)
    .mockRejectedValueOnce({ message: "Cancelled" });
  await act(async () => root.render(<App />));
  expect(
    call.mock.calls.filter(
      ([cmd, args]) =>
        cmd === "biometric" && Reflect.get(args!, "action") === "unlock",
    ),
  ).toHaveLength(1);
  expect(container.textContent).toContain("Enter your PIN");
  await click("Use master password");
  await androidBack();
  expect(container.textContent).toContain("Enter your PIN");
});
it("uses Android back for nested screens, tabs, and a cancellable root exit", async () => {
  await viewServer();
  await click("Snippets");
  await click("Settings");
  await click("Security");
  await androidBack();
  expect(container.textContent).toContain("Battery & network");
  await androidBack();
  expect(container.querySelector("h1")!.textContent).toBe("Snippets");
  await androidBack();
  expect(container.textContent).toContain("Open terminal");
  await androidBack();
  expect(container.querySelector("h1")!.textContent).toBe("Servers");
  await androidBack();
  expect(container.textContent).toContain("Exit Rookery?");
  await androidBack();
  expect(container.textContent).not.toContain("Exit Rookery?");
  expect(quit).not.toHaveBeenCalled();
  await androidBack();
  await click("Exit");
  expect(quit).toHaveBeenCalled();
});
it("backs out of a paste and returns to the previous shell without closing either", async () => {
  await viewServer();
  call.mockResolvedValueOnce("one");
  await click("Open terminal");
  await click("Terminal sessions");
  call.mockResolvedValueOnce("two");
  await click("New session on Example");
  call.mockResolvedValueOnce("uptime");
  await click("Preview paste");
  await androidBack();
  expect(container.textContent).not.toContain("Insert into");
  await androidBack();
  await click("Tab");
  expect(call).toHaveBeenCalledWith("term_write", {
    termId: "one",
    data: "\t",
  });
  expect(call.mock.calls.some(([cmd]) => cmd === "term_close")).toBe(false);
  await androidBack();
  expect(container.textContent).toContain("Open terminal");
});

it("accepts eight characters for encrypted exports and blocks shorter choices", async () => {
  await unlock();
  await click("Settings");
  await click("Backup & restore");
  const fill = (password: string) => {
    for (const input of container.querySelectorAll<HTMLInputElement>(
      "input[type=password]",
    ))
      input.value = password;
  };
  fill("1234567");
  await click("Export backup");
  expect(call.mock.calls.some(([name]) => name === "export_backup")).toBe(
    false,
  );
  fill("12345678");
  await click("Export backup");
  expect(call).toHaveBeenCalledWith("export_backup", { password: "12345678" });
  await androidBack();
  expect(container.querySelector("h1")?.textContent).toBe("Settings");
});
it("skips closed shells in the back history", async () => {
  await viewServer();
  call.mockResolvedValueOnce("one");
  await click("Open terminal");
  await click("Terminal sessions");
  call.mockResolvedValueOnce("two");
  await click("New session on Example");
  await click("Terminal sessions");
  await click("Close shell 1 on Example");
  await click("Close shell");
  await androidBack();
  await androidBack();
  expect(container.textContent).toContain("Open terminal");
});
it("waits for foreground before prompting and respects a manual lock", async () => {
  await unlock();
  const original = call.getMockImplementation()!;
  call.mockImplementation(async (cmd, args) =>
    cmd === "biometric" ? true : original(cmd, args),
  );
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  try {
    await click("Lock vault");
    const attempts = () =>
      call.mock.calls.filter(
        ([cmd, args]) =>
          cmd === "biometric" && Reflect.get(args!, "action") === "unlock",
      ).length;
    expect(attempts()).toBe(0);
    hidden.mockReturnValue(true);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(attempts()).toBe(0);
    hidden.mockReturnValue(false);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(attempts()).toBe(1);
  } finally {
    hidden.mockRestore();
  }
});
it("keeps tab history across Servers and a cancelled backup", async () => {
  await unlock();
  await click("Snippets");
  await click("Settings");
  await click("Servers");
  await androidBack();
  expect(container.querySelector("h1")?.textContent).toBe("Settings");
  await click("Backup & restore");
  await androidBack();
  await androidBack();
  expect(container.querySelector("h1")?.textContent).toBe("Snippets");
});
it("returns to the shell after backing out of choosing a different host", async () => {
  await viewServer();
  call.mockResolvedValueOnce("one");
  await click("Open terminal");
  await click("Terminal sessions");
  await click("Choose another host");
  await androidBack();
  expect(
    container.querySelector(".terminal:not([hidden])")?.textContent,
  ).toContain("Shell 1");
});
it("only requests a UTF-8 locale for new shells on the selected host", async () => {
  try {
    await viewServer();
    const button = container.querySelector<HTMLInputElement>(
      'input[aria-label="Request UTF-8 for new shells"]',
    );
    expect(button?.checked).toBe(false);
    await act(async () => button!.click());
    call.mockResolvedValueOnce("first");
    await click("Open terminal");
    expect(call).toHaveBeenCalledWith("open_shell", {
      hostId: "h",
      utf8: true,
    });
    await click("Terminal sessions");
    call.mockResolvedValueOnce("second");
    await click("New session on Example");
    expect(
      call.mock.calls.filter(
        ([name, args]) =>
          name === "open_shell" && Reflect.get(args!, "utf8") === true,
      ),
    ).toHaveLength(2);
    expect(call.mock.calls.some(([cmd]) => cmd === "term_write")).toBe(false);
  } finally {
    localStorage.clear();
  }
});
it("offers a host-specific UTF-8 fallback on split Bash startup warnings without replaying input", async () => {
  try {
    await viewServer();
    call.mockResolvedValueOnce("one");
    await click("Open terminal");
    expect(call).toHaveBeenCalledWith("open_shell", {
      hostId: "h",
      utf8: false,
    });
    await act(async () => {
      for (const text of [
        "-bash: warning: setlocale: LC_COLL",
        "ATE: cannot change locale (en-US.UTF-8)\r\n",
      ])
        for (const f of events)
          f({
            payload: { type: "term_data", term_id: "one", data: btoa(text) },
          });
    });
    await click("Try UTF-8 for new shells");
    expect(call.mock.calls.some(([cmd]) => cmd === "term_write")).toBe(false);
    await click("Terminal sessions");
    call.mockResolvedValueOnce("two");
    await click("New session on Example");
    expect(call).toHaveBeenCalledWith("open_shell", {
      hostId: "h",
      utf8: true,
    });
  } finally {
    localStorage.clear();
  }
});

it("automatically offers the newest Android beta and requires a tap to install", async () => {
  const release = (tag: string) => ({
    tag_name: tag,
    draft: false,
    prerelease: true,
    body: "Better terminals",
    assets: [{ name: "Rookery-arm64.apk", digest: "sha256:" + "a".repeat(64) }],
  });
  const fetchReleases = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => [
      release("v99.0.0"),
      { ...release("android-v1.0.0-beta"), draft: true },
      release("android-v0.10.0-beta"),
      release("android-v0.2.0-beta"),
    ],
  });
  fetchReleases.mockResolvedValueOnce({
    ok: true,
    json: async () => Array.from({ length: 50 }, () => release("v1.5.0")),
  });
  vi.stubGlobal("fetch", fetchReleases);
  vi.spyOn(Date, "now").mockReturnValue(100000000);
  await unlock();
  await click("Rookery 0.10.0-beta available");
  expect(container.textContent).toContain("Better terminals");
  expect(call.mock.calls.some(([cmd]) => cmd === "install_update")).toBe(false);
  await click("Check for updates");
  expect(fetchReleases).toHaveBeenCalledTimes(3);
  await click("Download and install");
  expect(call).toHaveBeenCalledWith("install_update", {
    version: "0.10.0-beta",
    digest: "a".repeat(64),
  });
});

it("allows retry after a failed check and ignores the desktop latest release", async () => {
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockRejectedValueOnce(new Error())
      .mockResolvedValue({
        ok: true,
        json: async () => [{ tag_name: "v1.5.0", draft: false }],
      }),
  );
  await unlock();
  await click("Settings");
  expect(container.textContent).toContain("Could not check");
  await click("Check for updates");
  expect(container.textContent).toContain("No newer Android");
});

it("respects the automatic check opt-out while keeping manual checks available", async () => {
  localStorage.setItem(
    "rookery.android.preferences",
    JSON.stringify({ checkUpdates: false }),
  );
  try {
    await unlock();
    await click("Settings");
    expect(
      container.querySelector<HTMLInputElement>(
        '[aria-label="Automatic update checks"]',
      )?.checked,
    ).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    await click("Check for updates");
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    localStorage.clear();
  }
});
