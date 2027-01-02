import { useEffect, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Delete, Fingerprint, ShieldCheck } from "lucide-react";
import { status, type VaultStatus } from "./api";

export const biometric = (action: string, master?: string) =>
  invoke<boolean>("biometric", { action, master: master ?? null });
export function lockDelay() {
  const delay = Number(localStorage.getItem("rookery.lockSeconds"));
  return delay === 30 || delay === 60 ? delay : 0;
}
export function Security() {
  const [vault, setVault] = useState<VaultStatus>();
  const [bio, setBio] = useState(false);
  const [delay, setDelay] = useState(lockDelay);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void status()
      .then(setVault)
      .catch(() => setNote("Unable to read security settings"));
    void biometric("status")
      .then(setBio)
      .catch(() => setBio(false));
  }, []);
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    const action = (e.nativeEvent as SubmitEvent).submitter?.getAttribute(
      "value",
    );
    const master = String(data.get("master"));
    const pin = String(data.get("pin"));
    if (
      action === "pin" &&
      (!/^\d{4,6}$/.test(pin) || pin !== data.get("repeat"))
    ) {
      setNote("Enter the same 4 to 6 digits twice.");
      return;
    }
    if (!action || busy) return;
    setBusy(true);
    setNote("");
    form.reset();
    try {
      if (action === "pin" || action === "remove")
        setVault(
          await invoke<VaultStatus>("configure_pin", {
            master,
            pin: action === "pin" ? pin : null,
          }),
        );
      else setBio(await biometric(action, master));
      setNote("Security settings saved");
    } catch (e) {
      setNote(
        (e as Error).message || "Unable to save. Check your master password.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <section className="card">
        <h2>
          <ShieldCheck /> Automatic lock
        </h2>
        <label>
          Lock after leaving the app
          <select
            value={delay}
            onChange={(e) => {
              localStorage.setItem("rookery.lockSeconds", e.target.value);
              setDelay(Number(e.target.value));
            }}
          >
            <option value="0">Immediately</option>
            <option value="30">30 seconds</option>
            <option value="60">60 seconds</option>
          </select>
        </label>
        <p>Locking closes all shells. Debug builds allow screenshots.</p>
      </section>
      <form className="card" onSubmit={save}>
        <fieldset disabled={busy}>
          <h2>Device unlock</h2>
          <label>
            Current master password
            <input
              type="password"
              name="master"
              required
              autoComplete="current-password"
            />
          </label>
          <label>
            New PIN · 4 to 6 digits
            <input
              name="pin"
              type="password"
              inputMode="numeric"
              autoComplete="off"
              maxLength={6}
            />
          </label>
          <label>
            Repeat PIN
            <input
              name="repeat"
              type="password"
              inputMode="numeric"
              autoComplete="off"
              maxLength={6}
            />
          </label>
          <button className="primary" value="pin">
            {vault?.pin_set ? "Change PIN" : "Set PIN"}
          </button>
          {vault?.pin_set && (
            <button className="danger" value="remove">
              Remove PIN
            </button>
          )}
          <button className="bar" value={bio ? "disable" : "enable"}>
            <Fingerprint />
            {bio ? "Disable biometrics" : "Enable biometrics"}
          </button>
          {note && <p role="status">{note}</p>}
          <p>
            After five wrong PINs, wait 30 seconds. After ten, use your master
            password and set a new PIN. If your biometrics change, disable and
            enable them again here.
          </p>
        </fieldset>
      </form>
    </>
  );
}

export function Keypad({
  length,
  bio,
  busy,
  unlock,
  master,
}: {
  length: number;
  bio: boolean;
  busy: boolean;
  unlock: (pin?: string) => void;
  master: () => void;
}) {
  const [pin, setPin] = useState("");
  function add(k: string) {
    const next = pin + k;
    if (next.length === length) {
      setPin("");
      unlock(next);
    } else setPin(next);
  }
  return (
    <fieldset disabled={busy} className="keypad">
      <div aria-label={pin.length + " digits entered"}>
        {"● ".repeat(pin.length) + "○ ".repeat(length - pin.length)}
      </div>
      <div className="digits">
        {"123456789".split("").map((k) => (
          <button key={k} onClick={() => add(k)}>
            {k}
          </button>
        ))}
        {bio ? (
          <button aria-label="Unlock with biometrics" onClick={() => unlock()}>
            <Fingerprint />
          </button>
        ) : (
          <span />
        )}
        <button onClick={() => add("0")}>0</button>
        <button
          aria-label="Delete digit"
          onClick={() => setPin(pin.slice(0, -1))}
        >
          <Delete />
        </button>
      </div>
      <button onClick={master}>Use master password</button>
    </fieldset>
  );
}
