// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import type { AliasHandler } from "../features/server-tab/terminal/registry";
import { notify } from "../stores/notifications";
import { emptySnippet, useSnippets } from "../stores/snippets";
import { installKeyDispatcher } from "./dispatcher";

const terminal = vi.hoisted(() => ({
  setAliasHandler: vi.fn<(handler: AliasHandler) => void>(),
  replaceInput: vi.fn(),
  focus: vi.fn(),
}));
vi.mock("../features/server-tab/terminal/registry", () => ({ terminalRegistry: terminal }));
vi.mock("../stores/notifications", () => ({ notify: vi.fn() }));

it("keeps the alias text in the terminal when expansion could submit a command", async () => {
  const removeListener = installKeyDispatcher();
  try {
    useSnippets.setState({ list: [{ ...emptySnippet(), alias: "example", command: "echo first\necho second" }] });
    const expand = terminal.setAliasHandler.mock.calls[0][0];
    expect(expand({ hostId: "server", key: "shell", alias: "example", erase: 7 })).toBe(true);
    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith("Snippet not typed", expect.stringContaining("multiple lines")));
    expect(terminal.replaceInput).not.toHaveBeenCalled();
  } finally {
    removeListener();
    useSnippets.setState({ list: [] });
  }
});
