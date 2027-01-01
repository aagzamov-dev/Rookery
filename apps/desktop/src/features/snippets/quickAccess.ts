import { create } from "zustand";
import { persist } from "zustand/middleware";

interface QuickAccess {
  favorites: string[];
  uses: Record<string, number>;
  toggleFavorite: (id: string) => void;
  recordUse: (id: string) => void;
}

export function snippetUses(uses: QuickAccess["uses"], id: string): number {
  const count = Object.hasOwn(uses, id) ? uses[id] : 0;
  return Number.isFinite(count) ? count : 0;
}

export const useSnippetQuickAccess = create<QuickAccess>()(persist((set) => ({
  favorites: [],
  uses: {},
  toggleFavorite: (id) => set(({ favorites }) => ({
    favorites: favorites.includes(id) ? favorites.filter((favorite) => favorite !== id) : [...favorites, id],
  })),
  recordUse: (id) => set(({ uses }) => ({ uses: { ...uses, [id]: snippetUses(uses, id) + 1 } })),
}), {
  name: "ui.snippets.quickAccess",
  partialize: ({ favorites, uses }) => ({ favorites, uses }),
}));
