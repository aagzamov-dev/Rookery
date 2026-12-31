// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { Container } from "../../ipc/bindings/Container";
import { useDocker } from "../../stores/docker";
import { DockerView } from "./DockerView";

it("updates live stats without repeating the container grouping", async () => {
  const id = "aaaaaaaaaaaa0000";
  const readProject = vi.fn(() => "storefront");
  const container: Container = {
    id, name: "web", image: "web:latest", state: "running", status: "Up", ports: "",
    health: null, service: null, created: "",
    get project() { return readProject(); },
  };
  const docker = useDocker.getState();
  const element = document.createElement("div");
  const root = createRoot(element);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    docker.setList("host", [container], null);
    await act(async () => root.render(<DockerView hostId="host" />));
    expect(element.textContent).toContain("storefront");
    expect(readProject).toHaveBeenCalled();
    readProject.mockClear();

    await act(async () => docker.setStats("host", [{ id: id.slice(0, 12), name: "web", cpu_pct: 12.3, mem_pct: 0, mem_usage: "1MiB / 1GiB" }]));
    expect(element.textContent).toContain("12.3%");
    expect(readProject).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    docker.forget("host");
    vi.unstubAllGlobals();
  }
});
