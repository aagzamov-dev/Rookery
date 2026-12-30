import { createRoot } from "react-dom/client";
import "../apps/desktop/src/index.css";
import { DEMO } from "../apps/desktop/src/demo/data";
import { DashboardPage } from "../apps/desktop/src/features/dashboard/DashboardPage";
import { useHosts } from "../apps/desktop/src/stores/hosts";
import { useSync } from "../apps/desktop/src/stores/sync";
import { trackWindowActivity } from "../apps/desktop/src/stores/ui";

const hosts = Array.from({ length: 40 }, (_, i) => ({
  ...DEMO.hosts[0], id: String(i), name: `fixture-${i}`, group_id: null,
}));
useHosts.setState({ hosts, loaded: true });
useSync.setState({
  snapshots: Object.fromEntries(hosts.map(({ id }) => [id, { ...DEMO.snapshots[0], host_id: id }])),
});

const events = [];
const timers = new Set();
const record = (event) => events.push([Math.round(performance.now()), event, document.visibilityState, document.hasFocus()]);
const schedule = window.setInterval.bind(window);
const cancel = window.clearInterval.bind(window);
window.setInterval = (callback, delay, ...args) => {
  if (delay !== 30_000) return schedule(callback, delay, ...args);
  const id = schedule(() => {
    record("tick");
    callback(...args);
  }, delay);
  timers.add(id);
  record("schedule");
  return id;
};
window.clearInterval = (id) => {
  if (timers.delete(id)) record("cancel");
  cancel(id);
};
document.addEventListener("visibilitychange", () => record("visibility"));
window.addEventListener("blur", () => record("blur"));
window.addEventListener("focus", () => record("focus"));
window.finishProbe = () => {
  record("end");
  document.title = "dashboard-result " + JSON.stringify({ events, live: timers.size });
};
trackWindowActivity();
createRoot(document.getElementById("root")).render(<DashboardPage active />);
const ready = schedule(() => {
  if (!document.querySelector('[aria-label="Dashboard scope"]')) return;
  cancel(ready);
  record("ready");
  document.title = "dashboard-ready";
}, 100);
