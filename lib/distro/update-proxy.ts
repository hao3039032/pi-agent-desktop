/**
 * The credential half of the LW update relay.
 *
 * The native shell cannot read `models.json` itself, so it asks this server for
 * the one thing it needs: the saved LW key, as long as that key belongs to the
 * service this distribution's relay serves. Everything here is a check, not a
 * transformation — the values come from the service form (`lib/distro/
 * service-config.ts`), and the shell re-validates what it receives.
 *
 * What is refused, and why:
 * - A provider `baseUrl` that is not this distribution's own service origin.
 *   An update check must never send the saved key to whatever address a user
 *   typed for another gateway. The usual forms (`https://host`, `https://host/`,
 *   `https://host/v1`) all count as the same origin; http, a port, credentials,
 *   a query, a fragment or any extra path do not.
 * - An `apiKey` that is not a literal. pi's `models.json` also accepts `$ENV`
 *   interpolation, `!command` output and backtick forms; none is evaluated here
 *   nor sent anywhere, and a marker anywhere in the value is refused (a spliced
 *   `prefix-${ENV}` is not a literal either), because this channel only hands
 *   the shell a key it can attach to one request.
 *
 * The answer names the origin the key belongs to. The shell compares it with
 * the relay it compiled in, so a key saved for one service can never be sent to
 * another one's gateway even when both builds share a `models.json`.
 *
 * Errors carry a machine-readable reason and never include file contents: a
 * broken `models.json` must not leak its bytes through a log or the shell's
 * error message.
 */
import { DISTRO, distroServiceBaseUrl } from "./config";
import { readModelsConfig } from "../models-config-store";

/** Why the saved service cannot act as an update credential. */
export type UpdateCredentialReason =
  | "not-configured"
  | "base-url"
  | "api-key"
  | "unreadable";

export class UpdateCredentialError extends Error {
  readonly reason: UpdateCredentialReason;

  constructor(reason: UpdateCredentialReason, message: string) {
    super(message);
    this.name = "UpdateCredentialError";
    this.reason = reason;
  }
}

/** The minimal answer the shell needs; nothing else is serialized. */
export interface UpdateCredential {
  apiKey: string;
  /** The service the key was saved for (`https://host`), for the shell's
   * own comparison with the relay it compiled in. */
  serviceOrigin: string;
}

/** Whether the LW route can authenticate, without handing over the key. */
export interface UpdateAvailability {
  available: boolean;
  /** Why it cannot, in the same vocabulary as {@link UpdateCredentialReason}. */
  reason?: UpdateCredentialReason;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The service origin this build's relay belongs to, or null when the
 * distribution ships no relay.
 */
export function updateProxyOrigin(): string | null {
  const proxy = DISTRO.updateProxy;
  if (!proxy) return null;
  try {
    // `URL.origin` is the normal form the release build compiles in (lower-case
    // scheme and host, no trailing slash); comparing anything else could make a
    // build and its server disagree about the same address.
    return new URL(proxy.serviceOrigin.trim()).origin;
  } catch {
    return null;
  }
}

/**
 * Whether the raw text names a path with `.`/`..` segments.
 *
 * The URL parser silently resolves them (`https://host/a/../p` becomes `/p`), so
 * a value that reads as one address would be compared as another. The release
 * build and `src-tauri/src/update_proxy.rs` refuse the same shapes.
 */
function hasDotSegment(raw: string): boolean {
  const path = raw.slice(raw.indexOf("://") + 3);
  return /(^|\/)\.{1,2}(\/|$)/.test(path) || /%2e/i.test(path);
}

/**
 * Whether a saved provider base points exactly at `origin`.
 *
 * `distroServiceBaseUrl` removes the `/v1` the chat provider appends, so both
 * spellings the service form leaves behind resolve to the same address.
 */
export function isOfficialServiceBase(baseUrl: string, origin: string): boolean {
  const trimmed = baseUrl.trim();
  if (!trimmed) return false;
  let url: URL;
  let expected: URL;
  try {
    url = new URL(trimmed);
    expected = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  // An explicit port spelling is refused even when it is the default 443: the
  // URL parser drops it, and the key only belongs on the exact address this
  // build compiled in.
  if ((/^https:\/\/([^/?#]*)/.exec(trimmed)?.[1] ?? "").includes(":")) return false;
  if (hasDotSegment(trimmed)) return false;
  if (url.username || url.password) return false;
  if (url.port) return false;
  if (url.search || url.hash) return false;
  // `distroServiceBaseUrl` removes the chat provider's `/v1`, so the two
  // spellings the service form leaves behind resolve to the same address. Any
  // other path is a different service, whatever the origin says.
  let base: URL;
  try {
    base = new URL(distroServiceBaseUrl(trimmed));
  } catch {
    return false;
  }
  if (base.pathname !== "/" && base.pathname !== "") return false;
  return base.origin === expected.origin;
}

/**
 * A literal key: no environment interpolation, no command output, no
 * whitespace or control characters. The characters themselves are not
 * constrained beyond that — a key is whatever the service issued.
 *
 * A marker anywhere disqualifies the value, not only at the start: `pre-${ENV}`
 * and `x!y` are not keys either, and refusing them by prefix alone would let a
 * spliced reference through.
 */
export function isLiteralApiKey(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const key = value.trim();
  if (!key || key.length > 4096) return false;
  if (/[$!`]/.test(key)) return false;
  return !/[\s\u0000-\u001f\u007f]/.test(key);
}

/**
 * Read the saved LW key for the shell.
 *
 * `modelsPath` is a test seam; the default is the same `models.json` the rest
 * of the app reads (respecting `PI_CODING_AGENT_DIR` through the SDK's
 * `getAgentDir`).
 */
export function readUpdateProxyCredential(
  options: { modelsPath?: string } = {},
): UpdateCredential {
  const origin = updateProxyOrigin();
  if (!origin) {
    throw new UpdateCredentialError(
      "not-configured",
      "This build has no LW update relay.",
    );
  }

  let config: Record<string, unknown>;
  try {
    config = options.modelsPath
      ? readModelsConfig(options.modelsPath)
      : readModelsConfig();
  } catch {
    // Deliberately no cause: the message of a parse failure can carry part of
    // the file, and this answer crosses a process boundary.
    throw new UpdateCredentialError(
      "unreadable",
      "The model configuration could not be read.",
    );
  }

  const providers = isRecord(config.providers) ? config.providers : {};
  const provider = providers[DISTRO.provider.id];
  if (!isRecord(provider)) {
    throw new UpdateCredentialError(
      "not-configured",
      "The LW service is not configured.",
    );
  }

  const baseUrl = typeof provider.baseUrl === "string" ? provider.baseUrl : "";
  if (!baseUrl || !isOfficialServiceBase(baseUrl, origin)) {
    throw new UpdateCredentialError(
      "base-url",
      "The saved LW service address is not this build's relay origin.",
    );
  }

  const apiKey = provider.apiKey;
  if (!isLiteralApiKey(apiKey)) {
    throw new UpdateCredentialError(
      "api-key",
      "The saved LW key is missing or not a literal key.",
    );
  }

  return { apiKey: apiKey.trim(), serviceOrigin: origin };
}

/**
 * Whether the LW route can authenticate, for the settings card.
 *
 * Runs exactly the checks {@link readUpdateProxyCredential} runs — the card must
 * not offer a route the shell would refuse — but answers only a reason, so no
 * key ever crosses this boundary.
 */
export function readUpdateAvailability(
  options: { modelsPath?: string } = {},
): UpdateAvailability {
  try {
    readUpdateProxyCredential(options);
    return { available: true };
  } catch (error) {
    const reason = error instanceof UpdateCredentialError ? error.reason : "unreadable";
    return { available: false, reason };
  }
}
