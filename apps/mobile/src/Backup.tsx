import { PasswordHint } from "./PasswordHint";
import { useBack } from "./back";
import { useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowLeft, FileLock2 } from "lucide-react";
import type { BackupInfo } from "../../desktop/src/ipc/bindings/BackupInfo";
import type { MergeSummary } from "../../desktop/src/ipc/bindings/MergeSummary";
export function Backup({
  id,
  pick,
  back,
  report,
}: {
  id: string;
  pick: () => void;
  back: (restored?: boolean) => void;
  report: (s: string) => void;
}) {
  const [review, setReview] = useState<{
    info: BackupInfo;
    password: string;
  }>();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [length, setLength] = useState(0);
  useBack(true, () => {
    if (!busy) back();
  });
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const form = new FormData(e.currentTarget);
    const password = review?.password ?? String(form.get("password"));
    if (!id && Array.from(password).length < 8) {
      setNote("Use at least 8 characters.");
      return;
    }
    if (!id && password !== form.get("confirm")) {
      setNote("Passwords do not match.");
      return;
    }
    setLength(0);
    e.currentTarget.reset();
    setNote("");
    setBusy(true);
    try {
      if (!id) {
        await invoke("export_backup", { password });
        report("Encrypted backup saved");
      } else if (!review) {
        const info = await invoke<BackupInfo>("inspect_backup", {
          id,
          password,
        });
        setReview({ info, password });
      } else {
        const result = await invoke<MergeSummary>("merge_backup", {
          id,
          password,
          confirmed: true,
        });
        report(
          "Restore complete · " +
            result.added +
            " entries added. Verify server fingerprints before connecting. " +
            result.notes.join(" "),
        );
        back(true);
      }
    } catch (e) {
      const msg =
        (e as { kind?: string }).kind === "wrong_password"
          ? "Check the backup password and file, then try again."
          : (e as Error).message ||
            "Backup unavailable. Check the file and password.";
      if (!id) report(msg);
      else setNote(msg);
    } finally {
      setBusy(false);
    }
  }
  return (
    <main>
      <header>
        <button aria-label="Back" disabled={busy} onClick={() => back()}>
          <ArrowLeft />
        </button>
        <h1>Backup &amp; restore</h1>
      </header>
      {!id && (
        <section className="card">
          <h2>
            <FileLock2 /> Restore a profile
          </h2>
          <p>
            Choose an encrypted phone or desktop backup up to 64 MiB. Opening
            Android Files may lock the vault.
          </p>
          <button disabled={busy} className="primary" onClick={pick}>
            Choose .rookerybackup
          </button>
        </section>
      )}
      <form className="card" onSubmit={submit}>
        {review ? (
          <>
            <h2>Review {review.info.device_name}</h2>
            <p>
              {review.info.hosts} servers · {review.info.groups} groups ·{" "}
              {review.info.identities} logins · {review.info.snippets} snippets
            </p>
            <p>
              Each imported server gets a private login. Servers with missing
              logins, jump hosts, agent or file-based keys are skipped. Existing
              servers, groups and snippets with the same name stay unchanged.
              Device settings, SSH trust, database connections and deletions are
              excluded.
            </p>
          </>
        ) : (
          <>
            <h2>{id ? "Unlock backup" : "Export encrypted backup"}</h2>
            {!id && (
              <p>
                Includes saved logins and credentials. Keep the backup password
                safe. It cannot be reset.
              </p>
            )}
            <label>
              Backup password
              <input
                name="password"
                type="password"
                minLength={id ? 1 : 8}
                onInput={(e) =>
                  setLength(Array.from(e.currentTarget.value).length)
                }
                required
                autoComplete="off"
              />
            </label>
            {!id && (
              <label>
                <PasswordHint length={length} />
                Confirm password
                <input
                  name="confirm"
                  type="password"
                  required
                  autoComplete="off"
                />
              </label>
            )}
          </>
        )}
        {note && <p role="alert">{note}</p>}
        <button className="primary" disabled={busy}>
          {busy
            ? "Please wait…"
            : review
              ? "Confirm merge"
              : id
                ? "Review backup"
                : "Export backup"}
        </button>
      </form>
    </main>
  );
}
