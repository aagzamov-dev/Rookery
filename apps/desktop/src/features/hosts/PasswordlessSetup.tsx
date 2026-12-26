import { useEffect, useState } from "react";
import { api, asCoreError } from "../../ipc/api";
import type { Host } from "../../ipc/bindings/Host";
import type { Identity } from "../../ipc/bindings/Identity";
import { useHosts } from "../../stores/hosts";
import { Button, Field, Modal, Select, TextInput } from "../../ui/primitives";

interface Props {
  host: Host;
  identity: Identity;
  onClose: (saved: boolean) => void;
  onDone: (identityId: string) => void;
}

export function PasswordlessSetup({ host, identity, onClose, onDone }: Props) {
  const [keys, setKeys] = useState<string[] | null>(null);
  const [name, setName] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [password, setPassword] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [savedId, setSavedId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const prod = host.env_label === "prod";

  useEffect(() => {
    let active = true;
    api.systemKeys().then((files) => {
      if (!active) return;
      setKeys(files);
      setName(files[0] ?? "");
    }).catch((e) => { if (active) setError(asCoreError(e).message); });
    return () => { active = false; };
  }, []);

  const setup = async () => {
    setBusy(true);
    setError("");
    let id = savedId;
    try {
      if (!id) {
        id = await api.setupPasswordless(host, identity, name || null, passphrase, password, confirmed);
        setSavedId(id);
        setPassphrase("");
        setPassword("");
      }
      await useHosts.getState().load();
      onDone(id);
    } catch (e) {
      if (id) {
        setError("Key login was saved, but the server list could not refresh. Retry loading or reopen Rookery.");
        return;
      }
      setError(asCoreError(e).message);
      // Generation can succeed before the server rejects installation. Reuse that key on retry.
      if (!name && keys) {
        const files = await api.systemKeys().catch(() => keys);
        const added = files.find((file) => !keys.includes(file) && file.startsWith("id_ed25519"));
        setKeys(files);
        if (added) setName(added);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="Set up passwordless login" onClose={() => { if (!busy) onClose(!!savedId); }} footer={
      <>
        <Button disabled={busy} variant="ghost" onClick={() => onClose(!!savedId)}>{savedId ? "Close" : "Cancel"}</Button>
        <Button variant="primary" disabled={busy || !keys || (prod && !confirmed)} onClick={() => void setup()}>
          {savedId ? "Reload saved login" : busy ? "Setting up…" : "Set up and verify"}
        </Button>
      </>
    }>
      <p className="m-0 break-all font-mono text-sm">{identity.username}@{host.address}:{host.port}</p>
      <p className="m-0 text-sm text-muted">
        Rookery will test the key and add the public key to ~/.ssh/authorized_keys if needed.
        Only this server switches after verification. Your original login stays available. Saved sudo access carries over.
      </p>
      {keys && !savedId && (
        <>
          <Field label="System SSH key" hint={name ? "You can use this file in your terminal too." : "Creates a key in ~/.ssh. Existing files are never overwritten."}>
            <Select disabled={busy} value={name} onChange={(e) => { setName(e.target.value); setPassphrase(""); }}>
              {keys.map((file) => <option key={file} value={file}>~/.ssh/{file}</option>)}
              <option value="">Generate a new Ed25519 key</option>
            </Select>
          </Field>
          <Field label={name ? "Key passphrase" : "New key passphrase"} hint={name
            ? "Leave blank for an unencrypted key or one loaded in your SSH agent. Entered passphrases are saved in the vault."
            : "Saved in your vault. Leaving this blank creates an unencrypted private key on disk."}>
            <TextInput type="password" autoComplete="new-password" disabled={busy} value={passphrase} onChange={(e) => setPassphrase(e.target.value)} />
          </Field>
          {!identity.has_password && (
            <Field label="Server password" hint="Used once if the server needs the public key installed.">
              <TextInput type="password" disabled={busy} value={password} onChange={(e) => setPassword(e.target.value)} />
            </Field>
          )}
          {prod && (
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" disabled={busy} checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
              Allow key installation on this production server
            </label>
          )}
        </>
      )}
      {!keys && !error && <p role="status">Looking for keys in ~/.ssh…</p>}
      {error && <p role="alert" className="m-0 text-sm text-prod-fg">{error}</p>}
    </Modal>
  );
}
