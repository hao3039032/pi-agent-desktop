/**
 * One in-page signal: "the saved service configuration changed".
 *
 * The settings card ("Version & Updates") is mounted far from the service form,
 * but the `lw` update route reads the same saved key the form writes. Rather
 * than polling `models.json` from the page, the form announces the save and the
 * card re-checks the LW route.
 *
 * Deliberately tiny and client-only: no persistence, no cross-window delivery
 * (a second window's card re-checks on its own mount or route switch).
 */

type Listener = () => void;

const listeners = new Set<Listener>();

/** Announce that the service form saved a new address/key. */
export function notifyServiceConfigSaved(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // One listener failing must not stop the others or break the save.
    }
  }
}

/** Listen for saved service configurations; returns the unsubscribe. */
export function subscribeServiceConfigSaved(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
