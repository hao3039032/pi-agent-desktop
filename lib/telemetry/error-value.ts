/**
 * What an error report takes from a thrown value: its class, as one of the
 * fixed names in lib/telemetry/allow-list.ts, and nothing else. The message,
 * its `cause` chain and the stack stay out: a prompt or a reply that ended up
 * in either never leaves the computer. No Node imports, so the page can bundle
 * it (lib/telemetry/client.ts).
 */

import { toErrorKind } from "./allow-list";

/** The class a report counts this value under ("NonError" for a value that is not an error). */
export function errorKindOf(value: unknown): string {
  if (!(value instanceof Error)) return "NonError";
  return toErrorKind(value.name);
}
