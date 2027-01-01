import { open } from "@tauri-apps/plugin-dialog";
import { Plus, RefreshCw } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { api, asCoreError } from "../../ipc/api";
import { Button, IconButton, Select, TextInput } from "../../ui/primitives";

export function PrivateKeyPicker({ value, onChange, onPendingChange }: {
  value: string;
  onChange: (path: string) => void;
  onPendingChange?: (pending: boolean) => void;
}) {
  const id = useId();
  const [keys, setKeys] = useState<string[]>([]);
  const [scan, setScan] = useState(0);
  const [scanning, setScanning] = useState(true);
  const [scanError, setScanError] = useState("");
  const [customPath, setCustomPath] = useState<string | null>(null);
  const [customKeys, setCustomKeys] = useState(() => value ? [value] : []);
  const [browsing, setBrowsing] = useState(false);
  const [browseError, setBrowseError] = useState("");
  const mounted = useRef(false);
  const browseRevision = useRef(0);
  const addPathButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      browseRevision.current++;
    };
  }, [value]);

  useLayoutEffect(() => {
    if (customPath !== null || !restoreFocus.current) return;
    restoreFocus.current = false;
    addPathButton.current?.focus();
  }, [customPath]);

  useEffect(() => {
    let current = true;
    api.systemKeys().then((files) => {
      if (current) setKeys(files.map((file) => `~/.ssh/${file}`));
    }).catch((error) => {
      if (current) setScanError(asCoreError(error).message);
    }).finally(() => {
      if (current) setScanning(false);
    });
    return () => { current = false; };
  }, [scan]);

  const refresh = () => {
    setScanning(true);
    setScanError("");
    setScan(scan + 1);
  };

  const browse = async () => {
    const revision = ++browseRevision.current;
    setBrowsing(true);
    setBrowseError("");
    try {
      const path = await open({ title: "Select SSH private key", multiple: false });
      if (mounted.current && revision === browseRevision.current && path !== null) setCustomPath(path);
    } catch (error) {
      if (mounted.current && revision === browseRevision.current) setBrowseError(asCoreError(error).message);
    } finally {
      if (mounted.current) setBrowsing(false);
    }
  };

  const cancelCustomPath = () => {
    browseRevision.current++;
    restoreFocus.current = true;
    setBrowseError("");
    setCustomPath(null);
    onPendingChange?.(false);
  };

  const useCustomPath = () => {
    const path = customPath?.trim();
    if (!path) return;
    setCustomKeys((previous) => previous.includes(path) ? previous : [...previous, path]);
    cancelCustomPath();
    if (path !== value) onChange(path);
  };

  const keyPrompt = scanning ? "Looking for keys…"
    : keys.length ? "Choose from ~/.ssh"
    : scanError ? "Key scan unavailable" : "No keys found in ~/.ssh";
  const options = new Set([...keys, ...customKeys, ...(value ? [value] : [])]);

  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-xs text-muted">Private key · This computer</label>
      {customPath === null ? (
        <div className="flex items-center gap-2">
          <Select
            id={id}
            aria-label="Private key"
            className="min-w-0 flex-1 font-mono"
            value={value}
            onChange={(event) => onChange(event.target.value)}
          >
            <option value="" disabled>{keyPrompt}</option>
            {Array.from(options, (path) => <option key={path} value={path}>{path}</option>)}
          </Select>
          <IconButton type="button" label="Refresh system SSH keys" className="shrink-0" onClick={refresh} disabled={scanning}>
            <RefreshCw size={16} />
          </IconButton>
          <Button ref={addPathButton} type="button" onClick={() => { setCustomPath(""); onPendingChange?.(true); }}><Plus size={14} />Add custom path</Button>
        </div>
      ) : (
        <div className="flex items-center gap-2">
          <TextInput
            id={id}
            aria-label="Custom private key path"
            className="min-w-0 flex-1"
            mono
            autoFocus
            value={customPath}
            placeholder="~/.ssh/my_key"
            onChange={(event) => {
              browseRevision.current++;
              setBrowseError("");
              setCustomPath(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                useCustomPath();
              } else if (event.key === "Escape") {
                event.preventDefault();
                cancelCustomPath();
              }
            }}
          />
          <Button type="button" onClick={() => void browse()} disabled={browsing}>Browse…</Button>
          <Button type="button" onClick={useCustomPath} disabled={!customPath.trim()}>Add</Button>
          <Button type="button" onClick={cancelCustomPath}>Cancel</Button>
        </div>
      )}
      {customPath !== null && onPendingChange && (
        <p className="m-0 text-xs text-muted">Add the path or cancel before saving or copying.</p>
      )}
      {scanError && customPath === null && <p role="alert" className="m-0 text-xs text-prod-fg">Could not list SSH keys. {scanError}</p>}
      {browseError && <p role="alert" className="m-0 text-xs text-prod-fg">Could not open the file picker. {browseError}</p>}
    </div>
  );
}
