// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../../ipc/api";
import type { Process } from "../../ipc/bindings/Process";
import { useDialogs } from "../../stores/dialogs";
import { ProcessesView } from "./ProcessesView";

const worker: Process = { pid: 24, user: "deploy", cpu: 4, mem: 20, elapsed_s: 99, command: "worker" };
const web: Process = { pid: 32, user: "nginx", cpu: 25, mem: 3, elapsed_s: 210, command: "nginx" };
const list = vi.spyOn(api, "processesList");
const signal = vi.spyOn(api, "processKill");

let element: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  list.mockReset().mockResolvedValue([web, worker]);
  signal.mockReset().mockResolvedValue(undefined);
  element = document.createElement("div");
  document.body.append(element);
  root = createRoot(element);
});

afterEach(async () => {
  await act(async () => root.unmount());
  useDialogs.setState({ current: null, queue: [] });
  element.remove();
  vi.unstubAllGlobals();
});

async function render(visible = true) {
  await act(async () => root.render(<ProcessesView hostId="process-test" visible={visible} />));
}

function control(label: string) {
  const button = element.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  expect(button, label).not.toBeNull();
  return button!;
}

async function confirm(label: string) {
  const request = useDialogs.getState().current;
  expect(request).toMatchObject({ kind: "confirm", confirmLabel: label, danger: true });
  await act(async () => {
    if (request?.kind === "confirm") request.resolve(true);
    useDialogs.getState().done();
  });
}

it("places PID first and exposes names for compact process actions", async () => {
  await render();
  expect(element.querySelector("thead th")?.textContent).toBe("PID");
  expect(element.querySelector("tbody tr")?.firstElementChild?.textContent).toBe("32");
  const stop = control("Stop nginx (PID 32)");
  expect(stop.title).toContain("SIGTERM");
  expect(stop.textContent).toBe("");
});

it("sorts by numeric memory and retains the selected process after refresh", async () => {
  await render();
  const sort = control("Sort by Memory");
  await act(async () => sort.click());
  expect(sort.closest("th")?.getAttribute("aria-sort")).toBe("descending");
  expect(element.querySelector("tbody tr")?.textContent).toContain("worker");
  await act(async () => control("Select worker (PID 24)").click());
  list.mockResolvedValue([web, { ...worker, elapsed_s: 100, mem: 0.5 }]);
  await act(async () => control("Refresh").click());
  expect(element.querySelector("tbody tr")?.textContent).toContain("nginx");
  expect(control("Select worker (PID 24)").getAttribute("aria-pressed")).toBe("true");
});

it("rechecks the confirmed target and refuses to signal a reused PID", async () => {
  await render();
  await act(async () => control("Force kill worker (PID 24)").click());
  list.mockResolvedValue([web, { ...worker, elapsed_s: 1 }]);
  await confirm("Force kill");
  expect(list).toHaveBeenCalledTimes(3);
  expect(signal).not.toHaveBeenCalled();
  expect(element.textContent).toContain("PID 24 changed or is no longer listed");
});

it("sends SIGTERM for Stop after confirming the same process", async () => {
  await render();
  await act(async () => control("Stop worker (PID 24)").click());
  await confirm("Stop process");
  expect(signal).toHaveBeenCalledOnce();
  expect(signal).toHaveBeenCalledWith("process-test", 24, false, true);
});

it("disables protected PIDs and abandons confirmation when the view is hidden", async () => {
  list.mockResolvedValue([worker, { ...web, pid: 1 }]);
  await render();
  expect(control("Stop nginx (PID 1)").disabled).toBe(true);
  expect(control("Force kill nginx (PID 1)").disabled).toBe(true);
  await act(async () => control("Force kill worker (PID 24)").click());
  await render(false);
  await confirm("Force kill");
  expect(signal).not.toHaveBeenCalled();
});

it("keeps paused rows when an automatic refresh finishes and allows manual refresh", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    let completeRefresh!: (rows: Process[]) => void;
    const inFlight = new Promise<Process[]>((resolve) => { completeRefresh = resolve; });
    const hotterWorker = { ...worker, cpu: 90 };
    const firstRow = () => element.querySelector("tbody tr")?.textContent;
    const clickControl = (label: string) => act(async () => control(label).click());

    await render();
    expect(firstRow()).toContain("nginx");
    list.mockReturnValueOnce(inFlight).mockResolvedValue([web, hotterWorker]);
    await act(async () => vi.advanceTimersByTime(5_000));
    expect(list).toHaveBeenCalledTimes(2);
    await clickControl("Pause");
    await act(async () => completeRefresh([web, hotterWorker]));
    expect(firstRow()).toContain("nginx");
    await act(async () => vi.advanceTimersByTime(15_000));
    expect(list).toHaveBeenCalledTimes(2);

    await act(async () => control("Refresh").click());
    expect(list).toHaveBeenCalledTimes(3);
    expect(firstRow()).toContain("worker");

    list.mockResolvedValue([web, worker]);
    await clickControl("Resume");
    expect(list).toHaveBeenCalledTimes(4);
    expect(firstRow()).toContain("nginx");
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
  }
});
