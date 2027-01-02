import { useState, type FormEvent } from "react";
import type { Identity, Host, Group } from "./api";
export function ServerForm({
  groups,
  group,
  host,
  source,
  busy,
  save,
}: {
  groups: Group[];
  group: string;
  host?: Host;
  source?: Identity;
  busy: boolean;
  save: (e: FormEvent<HTMLFormElement>) => void;
}) {
  const [key, setKey] = useState(source?.auth === "key_in_vault");
  const keep = source?.auth === (key ? "key_in_vault" : "password");
  const hint = keep ? "Leave blank to keep saved value" : "";
  return (
    <form onSubmit={save}>
      {host && (
        <p>
          Changing the address keeps the trusted SSH fingerprint. Add a separate
          server for a different machine.
        </p>
      )}
      <label>
        Server name
        <input
          name="name"
          defaultValue={host?.name}
          required
          placeholder="edge-01"
        />
      </label>
      <label>
        Hostname or IP
        <input
          name="address"
          defaultValue={host?.address}
          required
          autoCapitalize="none"
          spellCheck={false}
        />
      </label>
      <label>
        SSH port
        <input
          name="port"
          type="number"
          min="1"
          max="65535"
          required
          defaultValue={host?.port ?? 22}
        />
      </label>
      <label>
        Group
        <select name="group" defaultValue={host?.group_id ?? group}>
          <option value="">Ungrouped</option>
          {groups.map((g) => (
            <option key={g.id} value={g.id}>
              {g.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        Username
        <input
          name="username"
          defaultValue={source?.username}
          required
          autoCapitalize="none"
          autoComplete="off"
        />
      </label>
      <label>
        Authentication
        <select
          name="auth"
          defaultValue={key ? "key" : "password"}
          onChange={(e) => setKey(e.target.value === "key")}
        >
          <option value="password">Password</option>
          <option value="key">Private key</option>
        </select>
      </label>
      {key ? (
        <>
          <label>
            Private key
            <textarea
              rows={5}
              name="key"
              placeholder={hint}
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="none"
              required={!keep}
            />
          </label>
          <label>
            Passphrase (optional)
            <input type="password" name="passphrase" autoComplete="off" />
          </label>
          {keep && source.has_passphrase && (
            <label>
              <input type="checkbox" name="clearPassphrase" /> Clear saved
              passphrase
            </label>
          )}
        </>
      ) : (
        <label>
          SSH password
          <input
            name="password"
            type="password"
            placeholder={hint}
            autoComplete="off"
            required={!keep}
          />
        </label>
      )}
      <label>
        <input
          name="production"
          type="checkbox"
          defaultChecked={host?.env_label === "prod"}
        />{" "}
        Production server
      </label>
      <button disabled={busy} className="primary">
        {busy ? "Saving…" : "Save server"}
      </button>
    </form>
  );
}
