import { create } from "zustand";

export const useFinalShutdown = create<{ active: boolean }>(() => ({ active: false }));
