// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Container } from "../../ipc/bindings/Container";
import { useDialogs } from "../../stores/dialogs";
import { useDocker } from "../../stores/docker";
import { DockerView } from "./DockerView";

const host = "interaction-host";
const container = (name: string, fields: Partial<Container> = {}): Container => ({
  id: name, name, image: "web:latest", state: "running", status: "Up", ports: "",
  health: null, service: null, created: "", project: null, ...fields,
});
let element: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  element = document.createElement("div");
  document.body.append(element);
  root = createRoot(element);
});

afterEach(async () => {
  await act(async () => root.unmount());
  element.remove();
  useDocker.getState().forget(host);
  useDialogs.setState({ current: null, queue: [] });
  localStorage.removeItem("ui.panel.docker-logs");
  vi.unstubAllGlobals();
});

function control(label: string) {
  const button = element.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  expect(button, label).not.toBeNull();
  return button!;
}

async function render(containers: Container[], disconnected = false) {
  useDocker.getState().setList(host, containers, null);
  await act(async () => root.render(<DockerView hostId={host} disconnected={disconnected} />));
}

it("filters by state, keeps Problems available after recovery, and collapses Compose groups", async () => {
  const healthy = container("frontend", { project: "shop" });
  const unhealthy = container("backend", { project: "shop", health: "unhealthy" });
  const stopped = container("worker", { state: "exited", status: "Exited (0)" });
  await render([healthy, unhealthy, stopped]);
  await act(async () => control("Problems 1").click());
  expect(element.querySelector('[title="backend"]')).not.toBeNull();
  expect(element.querySelector('[title="frontend"]')).toBeNull();
  await act(async () => useDocker.getState().setList(host, [healthy, { ...unhealthy, health: "healthy" }, stopped], null));
  expect(control("Problems 0").getAttribute("aria-pressed")).toBe("true");
  expect(element.textContent).toContain("No containers match");
  await act(async () => control("Stopped 1").click());
  expect(element.querySelector('[title="worker"]')).not.toBeNull();
  expect(element.querySelector('[title="backend"]')).toBeNull();
  await act(async () => control("Running 2").click());
  const group = element.querySelector<HTMLButtonElement>('button[aria-expanded="true"]')!;
  expect(group.textContent).toContain("shop");
  await act(async () => group.click());
  expect(group.getAttribute("aria-expanded")).toBe("false");
  expect(element.querySelector('[title="frontend"]')).toBeNull();
  await act(async () => group.click());
  expect(element.querySelector('[title="frontend"]')).not.toBeNull();
});

it("sorts within groups and exposes keyboard column resizing for long names", async () => {
  await render([container("backend"), container("frontend-long-container-name")]);
  const name = control("Sort by Name");
  const rows = () => [...element.querySelectorAll<HTMLButtonElement>("tbody th button[title]")].map((button) => button.title);
  expect(rows()).toEqual(["backend", "frontend-long-container-name"]);
  await act(async () => name.click());
  expect(name.closest("th")?.getAttribute("aria-sort")).toBe("descending");
  expect(rows()).toEqual(["frontend-long-container-name", "backend"]);
  const handle = element.querySelector('[aria-label="Resize Name column"]')!;
  const width = Number(handle.getAttribute("aria-valuenow"));
  await act(async () => handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
  expect(Number(handle.getAttribute("aria-valuenow"))).toBeGreaterThan(width);
});

it("shows the Docker exit code in the stopped status", async () => {
  await render([
    container("completed", { state: "exited", status: "Exited (0) 2 minutes ago" }),
    container("killed", { state: "exited", status: "Exited (137) 5 seconds ago" }),
    container("unknown", { state: "exited", status: "Exited" }),
  ]);
  expect(element.querySelector('td[title="Exited (0) 2 minutes ago"]')?.textContent).toBe("Stopped (0)");
  expect(element.querySelector('td[title="Exited (137) 5 seconds ago"]')?.textContent).toBe("Stopped (137)");
  expect(element.querySelector('td[title="Exited"]')?.textContent).toBe("Stopped");
});

it("remembers the logs width across expansion and closes from Escape or the Close button", async () => {
  await render([container("frontend")], true);
  expect(control("Shell in frontend").disabled).toBe(true);
  await act(async () => control("Logs for frontend").click());
  expect(useDocker.getState().byHost[host]?.selected).toBe("frontend");
  const resize = () => element.querySelector('[aria-label="Resize container logs"]')!;
  const width = Number(resize().getAttribute("aria-valuenow"));
  // Happy DOM has no layout. Supply the dimensions the shared divider reads.
  const panel = resize().parentElement!;
  Object.defineProperty(panel.parentElement, "clientWidth", { value: 900, configurable: true });
  vi.spyOn(panel, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, width, 600));
  await act(async () => resize().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })));
  expect(Number(resize().getAttribute("aria-valuenow"))).toBeGreaterThan(width);
  const resized = Number(resize().getAttribute("aria-valuenow"));
  const logPeriod = element.querySelector('[aria-label="Log period"]');
  await act(async () => control("Expand logs").click());
  expect(element.querySelector('[aria-label="Containers"]')?.hasAttribute("hidden")).toBe(true);
  expect(element.querySelector('[aria-label="Log period"]')).toBe(logPeriod);
  await act(async () => control("Restore log panel").click());
  expect(Number(resize().getAttribute("aria-valuenow"))).toBe(resized);
  const close = control("Close logs");
  await act(async () => close.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(useDocker.getState().byHost[host]?.selected).toBeNull();
  expect(document.activeElement).toBe(control("Logs for frontend"));
  await act(async () => control("Logs for frontend").click());
  expect(Number(resize().getAttribute("aria-valuenow"))).toBe(resized);
  await act(async () => control("Close logs").click());
  expect(useDocker.getState().byHost[host]?.selected).toBeNull();
});

it("keeps Database and lifecycle actions in More and confirms removal", async () => {
  await render([container("db", { image: "postgres:16", state: "exited", status: "Exited (0)" })]);
  const more = control("More actions for db");
  await act(async () => more.click());
  const menuItem = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')]
    .find((item) => item.textContent?.trim() === label);
  expect(menuItem("Open in SQL")?.disabled).toBe(true);
  expect(menuItem("Start")?.disabled).toBe(false);
  await act(async () => menuItem("Remove")?.click());
  expect(document.querySelector('[role="menu"]')).toBeNull();
  const request = useDialogs.getState().current;
  expect(request).toMatchObject({ kind: "confirm", title: "Remove db?", preview: "docker rm db", danger: true });
  if (request?.kind === "confirm") request.resolve(false);
  useDialogs.getState().done();
});

it("updates live stats without repeating the container grouping", async () => {
  const id = "aaaaaaaaaaaa0000";
  const readProject = vi.fn(() => "storefront");
  const container: Container = {
    id, name: "web", image: "web:latest", state: "running", status: "Up", ports: "",
    health: null, service: null, created: "",
    get project() { return readProject(); },
  };
  await render([container]);
  expect(element.textContent).toContain("storefront");
  expect(readProject).toHaveBeenCalled();
  readProject.mockClear();

  await act(async () => useDocker.getState().setStats(host, [{ id: id.slice(0, 12), name: "web", cpu_pct: 12.3, mem_pct: 0, mem_usage: "1MiB / 1GiB" }]));
  expect(element.textContent).toContain("12.3%");
  expect(readProject).not.toHaveBeenCalled();
});
