import { useKeys, type AppPrefs } from "../stores/keys";

const spacingExtra: Record<AppPrefs["density"], number> = {
  compact: 0,
  standard: 4,
  spacious: 8,
};

export function useSpacingExtra() {
  return useKeys((state) => spacingExtra[state.app.density]);
}
