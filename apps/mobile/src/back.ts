import { useLayoutEffect } from "react";

// A modal consumes Back before its underlying page can navigate.
export function useBack(enabled: boolean, handle: () => void, modal = false) {
  useLayoutEffect(() => {
    if (!enabled) return;
    function onBack(event: Event) {
      if (event.defaultPrevented) return;
      event.preventDefault();
      handle();
    }
    document.addEventListener("rookery-back", onBack, modal);
    return () => document.removeEventListener("rookery-back", onBack, modal);
  }, [enabled, handle, modal]);
}
