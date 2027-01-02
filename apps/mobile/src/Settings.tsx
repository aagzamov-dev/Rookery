import { useEffect, useState } from "react";
import { BatteryMedium, Keyboard, Wifi } from "lucide-react";
import { conditions } from "./api";
import {
  layouts,
  pauseReason,
  type Preferences,
  type Conditions,
} from "./controls";

export function Settings({
  prefs: p,
  change,
}: {
  prefs: Preferences;
  change: (patch: Partial<Preferences>) => void;
}) {
  const [device, setDevice] = useState<Conditions>();
  useEffect(() => {
    let live = true;
    const read = () => {
      if (!document.hidden)
        void conditions()
          .then((v) => {
            if (live) setDevice(v);
          })
          .catch(() => setDevice(undefined));
    };
    read();
    const id = setInterval(read, 5000);
    return () => {
      live = false;
      clearInterval(id);
    };
  }, []);
  return (
    <>
      <section className="card">
        <h2>
          <BatteryMedium /> Battery &amp; network
        </h2>
        <label className="bar">
          Refresh saved metrics
          <input
            type="checkbox"
            checked={p.auto}
            onChange={(e) => change({ auto: e.target.checked })}
          />
        </label>
        <p>
          Only trusted servers in the displayed group are refreshed
          automatically while the server list is open.
        </p>
        <label className="bar">
          Wi-Fi only
          <input
            type="checkbox"
            checked={p.wifiOnly}
            onChange={(e) => change({ wifiOnly: e.target.checked })}
          />
        </label>
        <label className="bar">
          Battery saver
          <input
            type="checkbox"
            checked={p.saver}
            onChange={(e) => change({ saver: e.target.checked })}
          />
        </label>
        {p.saver && (
          <label>
            Pause below <b>{p.threshold}%</b>
            <input
              type="range"
              min={1}
              max={100}
              value={p.threshold}
              aria-valuetext={p.threshold + "%"}
              onChange={(e) => change({ threshold: e.target.valueAsNumber })}
            />
          </label>
        )}
        <p>
          <Wifi size={16} />{" "}
          {device
            ? device.wifi
              ? "Wi-Fi"
              : "No Wi-Fi"
            : "Network unavailable"}{" "}
          ·{" "}
          {device?.battery != null
            ? device.battery + "% battery"
            : "Battery unavailable"}
        </p>
        <p role="status">
          {!p.auto
            ? "Automatic refresh off"
            : !device
              ? "Waiting for device status"
              : pauseReason(p, device) || "Automatic refresh enabled"}
        </p>
        <label>
          Refresh interval
          <select
            value={p.interval}
            onChange={(e) => change({ interval: Number(e.target.value) })}
          >
            {[5, 10, 30].map((n) => (
              <option value={n} key={n}>
                {n} seconds
              </option>
            ))}
          </select>
        </label>
      </section>
      <section className="card">
        <h2>
          <Keyboard /> Terminal &amp; keyboard
        </h2>
        <label>
          Accessory layout
          <select
            value={p.layout}
            onChange={(e) => change({ layout: e.target.value })}
          >
            {layouts.map((l) => (
              <option key={l}>{l}</option>
            ))}
          </select>
        </label>
        <label className="bar">
          Accessory keys
          <input
            type="checkbox"
            checked={p.extra}
            onChange={(e) => change({ extra: e.target.checked })}
          />
        </label>
        <label>
          Terminal font size <b>{p.font} px</b>
          <input
            type="range"
            min={11}
            max={18}
            value={p.font}
            onChange={(e) => change({ font: e.target.valueAsNumber })}
          />
        </label>
        <code style={{ fontSize: p.font }}>ops@edge-01:~$ uptime</code>
      </section>
      <label className="bar">
        Light appearance
        <input
          type="checkbox"
          checked={p.light}
          onChange={(e) => change({ light: e.target.checked })}
        />
      </label>
    </>
  );
}
