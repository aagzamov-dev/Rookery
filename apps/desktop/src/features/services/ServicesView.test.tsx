// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from "vitest";
import { api } from "../../ipc/api";
import type { Service } from "../../ipc/bindings/Service";
import { useDialogs } from "../../stores/dialogs";
import { emptyHost, useHosts } from "../../stores/hosts";
import { useLogs } from "../../stores/logs";
import { ServicesView } from "./ServicesView";

const web: Service = { name: "nginx", description: "Web server", load: "loaded", active: "active", sub: "running" };
const job: Service = { name: "backup", description: "Daily backup", load: "loaded", active: "failed", sub: "failed" };
import { useTabs } from "../../stores/tabs";
import { terminalRegistry } from "../server-tab/terminal/registry";

let list: MockInstance<typeof api.servicesList>;
let element: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let hostId: string;
let hostCounter = 0;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  list = vi.spyOn(api, "servicesList").mockResolvedValue([job, web]);
  hostId = `service-test-${++hostCounter}`;
  element = document.createElement("div");
  document.body.append(element);
  root = createRoot(element);
});

afterEach(async () => {
  await act(async () => root.unmount());
  useLogs.getState().forgetHost(hostId);
  useDialogs.setState({ current: null, queue: [] });
  useHosts.setState({ hosts: [] });
  vi.restoreAllMocks();
  element.remove();
  vi.unstubAllGlobals();
});

async function render(visible = true) {
  await act(async () => root.render(<ServicesView hostId={hostId} visible={visible} />));
}

function control(label: string) {
  const button = element.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  expect(button, label).not.toBeNull();
  return button!;
}

it("sorts and filters services by state", async () => {
  await render();
  expect(control("Logs for nginx").title).toBe("Open logs for nginx.service");
  expect(control("Logs for nginx").textContent).toBe("");
  const unit = control("Sort by Unit");
  await act(async () => unit.click());
  expect(unit.closest("th")?.getAttribute("aria-sort")).toBe("descending");
  expect(element.querySelector("tbody tr")?.textContent).toContain("nginx");
  await act(async () => control("Failed 1").click());
  expect(element.querySelector("tbody tr")?.textContent).toContain("backup");
  expect(element.querySelectorAll("tbody tr")).toHaveLength(1);
});

it("keeps the journal open across service refresh, then restores focus on close", async () => {
  await render();
  await act(async () => control("Logs for nginx").click());
  expect(useLogs.getState().journalTarget[hostId]).toBe("nginx");
  const panel = element.querySelector('[aria-label="Service journal"]');
  expect(panel?.textContent).toContain("nginx");
  list.mockResolvedValue([job, { ...web, sub: "exited" }]);
  await act(async () => control("Refresh").click());
  expect(control("Logs for nginx").getAttribute("aria-pressed")).toBe("true");
  expect(element.querySelector('[aria-label="Service journal"]')).toBe(panel);
  expect(control("Close logs").textContent).toContain("Close");
  await act(async () => control("Close logs").click());
  expect(useLogs.getState().journalTarget[hostId]).toBeNull();
  expect(element.querySelector('[aria-label="Service journal"]')).toBeNull();
  expect(document.activeElement).toBe(control("Logs for nginx"));
});

it("moves keyboard focus into the journal and restores it on Escape", async () => {
  await render();
  const opener = control("Logs for nginx");
  await act(async () => {
    opener.focus();
    opener.click();
  });
  const close = control("Close logs");
  expect(document.activeElement).toBe(close);

  await act(async () => close.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(element.querySelector('[aria-label="Service journal"]')).toBeNull();
  expect(document.activeElement).toBe(opener);
});

it("pauses the subscription when hidden and resumes the same unit on return", async () => {
  await render();
  await act(async () => control("Logs for nginx").click());
  await render(false);
  expect(useLogs.getState().journalTarget[hostId]).toBeNull();
  expect(control("Stop nginx").disabled).toBe(true);
  await render();
  expect(useLogs.getState().journalTarget[hostId]).toBe("nginx");
});

it("requires confirmation for production and rejects a service pattern for terminal actions", async () => {
  useHosts.setState({ hosts: [{ ...emptyHost(), id: hostId, name: "Production", env_label: "prod" }] });
  const terminal = vi.spyOn(useTabs.getState(), "addTerminal").mockReturnValue("service-terminal");
  const run = vi.spyOn(terminalRegistry, "runCommand").mockImplementation(() => {});
  const malformed = { ...web, name: "web*" };
  list.mockResolvedValue([web, malformed]);
  await render();
  expect(control("Restart web*").disabled).toBe(true);

  await act(async () => control("Restart nginx").click());
  expect(terminal).not.toHaveBeenCalled();
  const request = useDialogs.getState().current;
  expect(request).toMatchObject({ kind: "confirm", title: "Run on PROD — Production?", danger: true });
  await act(async () => {
    if (request?.kind === "confirm") request.resolve(true);
    useDialogs.getState().done();
  });
  expect(terminal).toHaveBeenCalledWith(hostId, { title: "restart nginx" });
  expect(run).toHaveBeenCalledWith("service-terminal", "sudo systemctl restart -- 'nginx.service' && systemctl status --no-pager -n 5 -- 'nginx.service'");
});

it("uses the exact unit when its stem ends in .service", async () => {
  vi.spyOn(useTabs.getState(), "addTerminal").mockReturnValue("service-terminal");
  const run = vi.spyOn(terminalRegistry, "runCommand").mockImplementation(() => {});
  list.mockResolvedValue([{ ...web, name: "worker.service" }]);
  await render();

  await act(async () => control("Stop worker.service").click());
  expect(run).toHaveBeenCalledWith("service-terminal", "sudo systemctl stop -- 'worker.service.service'");

  await act(async () => control("Logs for worker.service").click());
  const follow = [...element.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Follow in terminal");
  expect(follow).toBeDefined();
  await act(async () => follow?.click());
  expect(run).toHaveBeenCalledWith("service-terminal", "journalctl --unit='worker.service.service' --follow --lines=200");
});

it("expands and restores the same journal viewer and returns focus when closed from expanded mode", async () => {
  list.mockResolvedValue([{ ...web, active: "inactive", sub: "dead" }]);
  await render();
  expect(element.querySelector('td[title="loaded · inactive · dead"]')?.textContent).toBe("Stopped");

  await act(async () => control("Logs for nginx").click());
  const logSearch = element.querySelector('[aria-label="Search logs"]');
  expect(logSearch).not.toBeNull();
  const table = element.querySelector('[aria-label="Services"]');
  await act(async () => control("Expand logs").click());
  expect(table?.hasAttribute("hidden")).toBe(true);
  expect(element.querySelector('[aria-label="Search logs"]')).toBe(logSearch);
  expect(useLogs.getState().journalTarget[hostId]).toBe("nginx");

  await act(async () => control("Restore log panel").click());
  expect(table?.hasAttribute("hidden")).toBe(false);
  expect(element.querySelector('[aria-label="Search logs"]')).toBe(logSearch);
  await act(async () => control("Expand logs").click());
  await act(async () => control("Close logs").click());
  expect(document.activeElement).toBe(control("Logs for nginx"));
});
