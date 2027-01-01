import clsx from "clsx";
import { Play, Search, Star, Zap } from "lucide-react";
import { useState } from "react";
import type { RunMode } from "../../ipc/bindings/RunMode";
import type { Snippet } from "../../ipc/bindings/Snippet";
import { useHosts } from "../../stores/hosts";
import { appliesTo, useSnippets } from "../../stores/snippets";
import { useTabs } from "../../stores/tabs";
import { Button, IconButton, Modal, TextInput } from "../../ui/primitives";
import { snippetUses, useSnippetQuickAccess } from "./quickAccess";
import { runSnippet } from "./run";

const MAX_QUICK_SNIPPETS = 4;
const commandText = (snippet: Snippet) => snippet.steps.length ? snippet.steps.join("\n") : snippet.command;

/** Quick snippets for this server. Shift-click types the snippet without submitting it. */
export function SnippetBar({ hostId, disconnected = false }: { hostId: string; disconnected?: boolean }) {
  const list = useSnippets((s) => s.list);
  const host = useHosts((s) => s.hosts.find((h) => h.id === hostId));
  const groups = useHosts((s) => s.groups);
  const favorites = useSnippetQuickAccess((s) => s.favorites);
  const uses = useSnippetQuickAccess((s) => s.uses);
  const [browsing, setBrowsing] = useState(false);
  const scoped = list.filter((snippet) => appliesTo(snippet, host, groups));
  const quickIds = new Set([...scoped].sort((a, b) =>
    Number(favorites.includes(b.id)) - Number(favorites.includes(a.id)) ||
    snippetUses(uses, b.id) - snippetUses(uses, a.id),
  ).slice(0, MAX_QUICK_SNIPPETS).map((snippet) => snippet.id));
  // Keep buttons in library order so a frequently clicked command does not move under the pointer.
  const quick = scoped.filter((snippet) => quickIds.has(snippet.id));

  return (
    <div className="@container flex w-full min-w-0 items-center gap-1">
      {scoped.length === 0 ? (
        <Button variant="ghost" onClick={() => useTabs.getState().openPage("snippets")} className="h-[24px]! min-w-0 px-2! text-xs!">
          <Zap size={12} className="shrink-0" aria-hidden="true" />
          <span className="truncate">Add snippets</span>
        </Button>
      ) : (
        <>
          <div className="hidden min-w-0 items-center gap-1 @min-[240px]:flex">
            {quick.map((snippet) => (
              <button
                type="button"
                key={snippet.id}
                aria-label={snippet.name}
                title={disconnected ? "Reconnect to run snippets" : `${snippet.alias ? `Alias ${snippet.alias}\n` : ""}${commandText(snippet)}\nClick to ${snippet.run_mode === "paste" ? "type only" : "run"}. Shift-click to type only.`}
                disabled={disconnected}
                onMouseDown={(event) => event.preventDefault()} // Keep terminal focus for pointer quick actions.
                onClick={(event) => void runSnippet(snippet, hostId, event.shiftKey ? "paste" : undefined)}
                className="flex h-[24px] min-w-0 max-w-40 items-center gap-1 rounded-md border border-line bg-panel px-2 text-xs hover:border-accent-line"
              >
                {snippet.run_mode === "new_terminal" && <Play size={12} className="shrink-0 text-accent" aria-hidden="true" />}
                <span className="truncate">{snippet.name}</span>
              </button>
            ))}
          </div>
          <Button
            variant="ghost"
            aria-label="Browse snippets"
            aria-haspopup="dialog"
            onClick={() => setBrowsing(true)}
            className="h-[24px]! shrink-0 px-2! text-xs!"
          >
            <Search size={12} aria-hidden="true" /> Snippets
          </Button>
        </>
      )}
      {browsing && (
        <SnippetBrowser
          snippets={scoped}
          hostId={hostId}
          hostName={host?.name}
          disconnected={disconnected}
          close={() => setBrowsing(false)}
        />
      )}
    </div>
  );
}

function SnippetBrowser({ snippets, hostId, hostName, disconnected, close }: {
  snippets: Snippet[];
  hostId: string;
  hostName?: string;
  disconnected: boolean;
  close: () => void;
}) {
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const favorites = useSnippetQuickAccess((s) => s.favorites);
  const filter = query.trim().toLowerCase();
  const matches = snippets.filter((snippet) =>
    [snippet.name, snippet.alias, snippet.pack, commandText(snippet)].some((part) => part?.toLowerCase().includes(filter)),
  );
  const selected = matches.find((snippet) => snippet.id === selectedId);
  const submit = (mode?: RunMode) => {
    if (!selected || disconnected) return;
    close();
    void runSnippet(selected, hostId, mode);
  };
  const action = selected?.run_mode === "paste" ? "Type only" : selected?.run_mode === "new_terminal" ? "Run in new terminal" : "Run";

  return (
    <Modal
      title={hostName ? `Snippets on ${hostName}` : "Snippets"}
      onClose={close}
      footer={selected && <>
        {selected.run_mode !== "paste" && <Button disabled={disconnected} onClick={() => submit("paste")}>Type only</Button>}
        <Button variant="primary" disabled={disconnected} onClick={() => submit()}>{action}</Button>
      </>}
    >
      <TextInput autoFocus aria-label="Search snippets" placeholder="Search snippets" value={query} onChange={(event) => setQuery(event.target.value)} />
      <div className="max-h-44 overflow-y-auto rounded-md border border-line bg-bg">
        {matches.length === 0 && <div className="p-3 text-xs text-muted">No matching snippets</div>}
        {matches.map((snippet) => (
          <button
            type="button"
            key={snippet.id}
            aria-label={`Preview ${snippet.name}`}
            aria-pressed={selectedId === snippet.id}
            onClick={() => setSelectedId(snippet.id)}
            className={clsx(
              "flex h-8 w-full items-center gap-2 px-3 text-left text-xs",
              selectedId === snippet.id ? "bg-accent-bg text-accent" : "hover:bg-panel2",
            )}
          >
            <span className="truncate">{snippet.name}</span>
            {snippet.alias && <span className="truncate font-mono text-muted">{snippet.alias}</span>}
            {snippet.pack && <span className="ml-auto truncate text-muted">{snippet.pack}</span>}
            {favorites.includes(snippet.id) && <Star size={12} className="ml-auto shrink-0 text-accent" fill="currentColor" aria-hidden="true" />}
          </button>
        ))}
      </div>
      {selected && (
        <div className="min-w-0">
          <div className="mb-1 flex items-center justify-between gap-2">
            <span className="text-xs text-muted">Command preview</span>
            <IconButton
              label={`${favorites.includes(selected.id) ? "Unfavorite" : "Favorite"} ${selected.name}`}
              aria-pressed={favorites.includes(selected.id)}
              onClick={() => useSnippetQuickAccess.getState().toggleFavorite(selected.id)}
              className="h-7 w-7"
            >
              <Star size={14} fill={favorites.includes(selected.id) ? "currentColor" : "none"} aria-hidden="true" />
            </IconButton>
          </div>
          <pre className="m-0 max-h-40 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md border border-line bg-term p-3 text-xs text-text">{commandText(selected)}</pre>
          {disconnected && <p className="mt-2 text-xs text-muted">Reconnect to send this snippet</p>}
        </div>
      )}
    </Modal>
  );
}
