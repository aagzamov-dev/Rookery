import type { Host } from "../../ipc/bindings/Host";
import { useKeys } from "../../stores/keys";
import { Field, Select, TextInput } from "../../ui/primitives";
import { BUILTIN_THEMES } from "../server-tab/terminal/themes";
import { RefreshFields } from "./RefreshFields";

export function HostEditorOptions({ host, onChange }: { host: Host; onChange: <K extends keyof Host>(key: K, value: Host[K]) => void }) {
  const customThemes = useKeys((s) => s.customThemes);
  const themeNames = [...new Set([...Object.keys(BUILTIN_THEMES), ...Object.keys(customThemes)])];
  return (
    <>
      <div className="grid grid-cols-3 gap-3">
        <Field label="Terminal theme" hint="e.g. a red theme for PROD">
          <Select value={host.theme ?? ""} onChange={(e) => onChange("theme", e.target.value || null)}>
            <option value="">Default (Settings)</option>
            {themeNames.map((name) => <option key={name} value={name}>{name}</option>)}
          </Select>
        </Field>
        <Field label="Start folder">
          <TextInput mono value={host.start_folder ?? ""} onChange={(e) => onChange("start_folder", e.target.value || null)} placeholder="/var/www/shop" />
        </Field>
        <Field label="Start view">
          <Select value={host.start_view} onChange={(e) => onChange("start_view", e.target.value as Host["start_view"])}>
            <option value="terminal">Terminal</option>
            <option value="overview">Overview</option>
          </Select>
        </Field>
      </div>
      <div className="grid grid-cols-2 items-center gap-3">
        <Field label="New terminals" hint="Closing a tmux tab leaves its work running on the server">
          <Select value={host.terminal_mode} onChange={(e) => onChange("terminal_mode", e.target.value as Host["terminal_mode"])}>
            <option value="automatic">Automatic · prefer tmux</option>
            <option value="persistent">Persistent · require tmux</option>
            <option value="standard">Standard SSH</option>
          </Select>
        </Field>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={host.restore_terminals} onChange={(e) => onChange("restore_terminals", e.target.checked)} className="accent-accent" />
          Restore terminals with server tabs
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-5">
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={host.auto_reconnect} onChange={(e) => onChange("auto_reconnect", e.target.checked)} className="accent-accent" />
          Auto-reconnect
        </label>
        <label className="flex items-center gap-2" title="Save this server's terminal output to Settings › Session logs">
          <input type="checkbox" checked={host.log_session} onChange={(e) => onChange("log_session", e.target.checked)} className="accent-accent" />
          Log sessions
        </label>
        <label className="flex items-center gap-2">
          Keep-alive
          <TextInput mono className="h-7 w-16" value={host.keepalive_s} onChange={(e) => onChange("keepalive_s", Number(e.target.value.replace(/\D/g, "")) || 30)} />s
        </label>
      </div>
      <RefreshFields value={host.refresh} onChange={(refresh) => onChange("refresh", refresh)} parentGroupId={host.group_id} />
    </>
  );
}
