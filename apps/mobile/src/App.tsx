import { useEffect, useRef, useState, type FormEvent } from "react";
import { exit, onBackButtonPress } from "@tauri-apps/api/app";
import { PasswordHint } from "./PasswordHint";
import { Keypad, biometric, lockDelay } from "./Security";
import { Backup } from "./Backup";
import { isTauri, invoke } from "@tauri-apps/api/core";
import { Dashboard } from "./Dashboard";
import * as api from "./api";
import logo from "../../../app-icon.svg?no-inline";

function message(error: unknown) {
  if (
    error &&
    typeof error === "object" &&
    "message" in error &&
    typeof error.message === "string"
  )
    return error.message;
  return "Rookery couldn't complete the request. Please try again.";
}

export function App() {
  const [vault, setVault] = useState<api.VaultStatus>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [masterMode, setMasterMode] = useState(false);
  const [bio, setBio] = useState(false);
  const [backup, setBackup] = useState(false);
  const [profileVersion, setProfileVersion] = useState(0);
  const [file, setFile] = useState("");
  const [notice, setNotice] = useState("");
  const [length, setLength] = useState(0);
  const [confirmExit, setConfirmExit] = useState(false);
  const [foreground, setForeground] = useState(!document.hidden);
  const autoPrompt = useRef(true);
  const generation = useRef(0);

  async function lock(manual = false) {
    autoPrompt.current = !manual;
    setConfirmExit(false);
    setLength(0);
    const id = ++generation.current;
    setVault(undefined);
    setMasterMode(false);
    setBio(false);
    setError("");
    setBusy(true);
    try {
      const locked = await api.lock();
      if (id === generation.current) setVault(locked);
    } catch {
      if (id === generation.current)
        setError(
          "Could not confirm the vault is locked. Retry before continuing.",
        );
    } finally {
      if (id === generation.current) setBusy(false);
    }
  }

  useEffect(() => {
    if (!isTauri()) return;
    const id = generation.current;
    api
      .status()
      .then((state) => {
        if (id !== generation.current) return;
        if (state.unlocked) void lock();
        else setVault(state);
      })
      .catch((e) => {
        if (id === generation.current) setError(message(e));
      });
    let deadline = 0,
      timer: number | undefined;
    function hide() {
      window.clearTimeout(timer);
      setForeground(!document.hidden);
      if (document.hidden) {
        const delay = lockDelay() * 1000;
        if (!delay) {
          void lock();
          return;
        }
        deadline = Date.now() + delay;
        timer = window.setTimeout(() => {
          deadline = 0;
          void lock();
        }, delay);
      } else {
        if (deadline && Date.now() >= deadline) void lock();
        deadline = 0;
      }
    }
    document.addEventListener("visibilitychange", hide);
    return () => {
      window.clearTimeout(timer);
      generation.current++;
      document.removeEventListener("visibilitychange", hide);
    };
  }, []);

  useEffect(() => {
    if (!vault?.initialised || vault.unlocked) return;
    let live = true;
    void biometric("status")
      .then((ok) => {
        if (live) setBio(ok === true);
      })
      .catch(() => setBio(false));
    return () => {
      live = false;
    };
  }, [vault]);

  useEffect(() => {
    if (!isTauri()) return;
    let live = true;
    const listener = onBackButtonPress(() => {
      if (live)
        document.dispatchEvent(
          new Event("rookery-back", { cancelable: true, bubbles: true }),
        );
    });
    void listener.catch(() => setError("Android Back is unavailable."));
    return () => {
      live = false;
      void listener.then((l) => l.unregister()).catch(() => {});
    };
  }, []);
  useEffect(() => {
    function rootBack(e: Event) {
      if (e.defaultPrevented || busy) return;
      if (confirmExit) {
        setConfirmExit(false);
        return;
      }
      if (masterMode && vault?.pin_set && !vault.pin_disabled) {
        setMasterMode(false);
        return;
      }
      setConfirmExit(true);
    }
    window.addEventListener("rookery-back", rootBack);
    return () => window.removeEventListener("rookery-back", rootBack);
  });
  useEffect(() => {
    if (
      !autoPrompt.current ||
      !bio ||
      busy ||
      !foreground ||
      document.hidden ||
      !vault?.initialised ||
      vault.unlocked ||
      masterMode ||
      confirmExit
    )
      return;
    autoPrompt.current = false;
    void quick();
  }, [bio, busy, foreground, vault, masterMode, confirmExit]);
  async function leave() {
    setConfirmExit(false);
    try {
      if (vault?.unlocked) await api.lock();
      await exit(0);
    } catch {
      await lock(true);
      setError("Could not exit. Please try again.");
    }
  }
  async function pick() {
    setNotice("");
    setBusy(true);
    try {
      const selected = await invoke<string>("pick_backup");
      setFile(selected);
      setBackup(true);
    } catch (e) {
      setNotice(message(e));
    } finally {
      setBusy(false);
    }
  }

  async function quick(pin?: string) {
    if (busy) return;
    autoPrompt.current = false;
    setBusy(true);
    setError("");
    const id = ++generation.current;
    try {
      const state = pin
        ? await invoke<api.VaultStatus>("vault_unlock_pin", { pin })
        : await biometric("unlock").then(api.status);
      if (id === generation.current && !document.hidden) setVault(state);
      else await lock();
    } catch (e) {
      if (id === generation.current) {
        setError(message(e));
        if ((e as { kind?: string }).kind === "pin_disabled")
          setMasterMode(true);
      }
    } finally {
      if (id === generation.current) setBusy(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!vault || busy) return;
    const data = new FormData(event.currentTarget);
    const master = String(data.get("master") ?? "");
    if (!vault.initialised && Array.from(master).length < 8) {
      setError("Use at least 8 characters.");
      return;
    }
    if (!vault.initialised && master !== data.get("confirm")) {
      setError("Passwords do not match.");
      return;
    }
    autoPrompt.current = false;
    setLength(0);
    event.currentTarget.reset();
    setError("");
    setBusy(true);
    const id = ++generation.current;
    try {
      const state = await api.unlock(master, !vault.initialised);
      if (id === generation.current && !document.hidden) setVault(state);
      else await lock();
    } catch (e) {
      if (id === generation.current) setError(message(e));
    } finally {
      if (id === generation.current) setBusy(false);
    }
  }

  if (!isTauri())
    return (
      <main>
        <h1>Rookery for Android</h1>
        <p>
          Open the Android app to use your local vault. Browser access is
          disabled.
        </p>
      </main>
    );
  const banner = notice && (
    <button className="notice" onClick={() => setNotice("")}>
      {notice} · Dismiss
    </button>
  );
  const exitDialog = confirmExit && (
    <div className="overlay mobile exit-overlay">
      <section
        role="alertdialog"
        aria-modal="true"
        aria-label="Exit Rookery?"
        className="sheet"
      >
        <h2>Exit Rookery?</h2>
        {vault?.unlocked && <p>This locks your vault and closes all shells.</p>}
        <div className="bar">
          <button onClick={() => setConfirmExit(false)}>Cancel</button>
          <button className="danger" onClick={leave}>
            Exit
          </button>
        </div>
      </section>
    </div>
  );
  if (vault?.unlocked)
    return (
      <>
        {exitDialog}
        {banner}
        <Dashboard
          key={profileVersion}
          backupVisible={backup}
          lock={() => void lock(true)}
          backup={() => setBackup(true)}
        />
        {backup && (
          <Backup
            id={file}
            back={(restored) => {
              if (file)
                void invoke("discard_backup", { id: file }).catch(() =>
                  setNotice(
                    "Could not clear the temporary backup. Restart to retry.",
                  ),
                );
              if (restored) setProfileVersion((n) => n + 1);
              setBackup(false);
              setFile("");
            }}
            pick={pick}
            report={setNotice}
          />
        )}
      </>
    );
  const keypad =
    vault?.pin_set && !vault.pin_disabled && vault.pin_length && !masterMode
      ? vault.pin_length
      : 0;
  return (
    <main className="unlock">
      {exitDialog}
      {banner}
      <section>
        <img src={logo} alt="" width="52" height="52" />
        <h1>
          {!vault
            ? "Rookery"
            : vault.initialised
              ? "Unlock Rookery"
              : "Create local vault"}
        </h1>
        <p>
          {vault
            ? vault.initialised
              ? keypad
                ? "Enter your PIN"
                : vault.pin_disabled
                  ? "PIN disabled. Enter your master password."
                  : "Enter your master password."
              : "Keep this password safe. It cannot be reset."
            : busy
              ? "Locking…"
              : error
                ? ""
                : "Opening local profile…"}
        </p>
      </section>
      {error && <p role="alert">{error}</p>}
      {file && (
        <p>
          Backup selected. {vault?.initialised ? "Unlock" : "Create"} your phone
          vault to review it.
        </p>
      )}
      {keypad ? (
        <Keypad
          length={keypad}
          bio={bio}
          busy={busy}
          unlock={quick}
          master={() => {
            setError("");
            setMasterMode(true);
          }}
        />
      ) : vault ? (
        <form onSubmit={submit}>
          <label>
            Master password
            <input
              name="master"
              type="password"
              autoComplete={
                vault.initialised ? "current-password" : "new-password"
              }
              minLength={vault.initialised ? 1 : 8}
              onInput={(e) =>
                setLength(Array.from(e.currentTarget.value).length)
              }
              required
            />
          </label>
          {!vault.initialised && (
            <label>
              <PasswordHint length={length} />
              Confirm password
              <input
                name="confirm"
                type="password"
                autoComplete="new-password"
                required
              />
            </label>
          )}
          <button className="primary" disabled={busy}>
            {busy
              ? "Please wait…"
              : vault.initialised
                ? "Unlock"
                : "Create vault"}
          </button>
          {vault.initialised && bio && (
            <button type="button" disabled={busy} onClick={() => quick()}>
              Unlock with biometrics
            </button>
          )}
          {masterMode && vault.pin_set && !vault.pin_disabled && (
            <button type="button" onClick={() => setMasterMode(false)}>
              Use PIN
            </button>
          )}
          {!vault.initialised && !file && (
            <button type="button" disabled={busy} onClick={pick}>
              Restore from backup
            </button>
          )}
        </form>
      ) : (
        error && <button onClick={() => void lock(true)}>Retry lock</button>
      )}
    </main>
  );
}
