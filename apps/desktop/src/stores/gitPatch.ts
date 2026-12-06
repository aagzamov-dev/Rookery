import { create } from "zustand";
import type { GitReviewInput } from "../ipc/bindings/GitReviewInput";

interface ReviewEntry {
  id: string;
  input: GitReviewInput;
  sourceLabel?: string;
}

interface GitPatchState {
  reviews: Record<string, ReviewEntry>;
  remember: (key: string, entry: ReviewEntry) => void;
  forget: (key: string, id: string) => void;
}

export const useGitPatch = create<GitPatchState>((set) => ({
  reviews: {},
  remember: (key, entry) => set((state) => ({ reviews: { ...state.reviews, [key]: entry } })),
  forget: (key, id) => set((state) => {
    if (state.reviews[key]?.id !== id) return state;
    const reviews = { ...state.reviews };
    delete reviews[key];
    return { reviews };
  }),
}));
