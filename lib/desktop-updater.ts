/**
 * Desktop auto-update driver.
 *
 * The webview never supplies a download URL, mirror list, signature, key or
 * target. It may name one of the download routes the shell compiled in
 * (`auto`, `direct`, a mirror from `distro/distro.json`, or `lw` for the
 * distribution's relay): the shell re-validates the id against its own list,
 * rejects anything else, and then checks, downloads over that route, verifies
 * the minisign signature and installs. The LW key is read by the shell from the
 * server's credential channel and never crosses this file.
 *
 * The check is a native command too, so the settings card reports what this
 * build can actually do: GitHub being unreachable does not stop the LW route
 * from checking or installing.
 */

export type DesktopUpgradePhase = "checking" | "downloading" | "installing";

export interface DesktopUpgradeProgress {
  phase: DesktopUpgradePhase;
  downloadedBytes?: number;
  totalBytes?: number;
  targetVersion?: string;
  /** `github.com` for the canonical asset, otherwise the mirror serving it. */
  sourceHost?: string;
}

export interface DesktopUpgradeResult {
  installed: boolean;
  targetVersion?: string;
  sourceHost?: string;
}

/** One download route the shell compiled in, for the Settings picker. */
export interface DesktopUpdateSource {
  /** `auto`, `direct`, `mirror:<host>` or `lw` — opaque to the page beyond echoing it back. */
  id: string;
  kind: "auto" | "direct" | "mirror" | "lw";
  /** The mirror origin, present for `mirror` entries. */
  host?: string;
  /** Whether this build can run the route right now (never a key's validity). */
  available?: boolean;
}

export const DEFAULT_UPDATE_SOURCE_ID = "auto";
/** The distribution's own relay route; it needs the saved LW service + key. */
export const LW_UPDATE_SOURCE_ID = "lw";

/**
 * `transport` is a network verdict and may succeed later — every configured
 * source failed. `manifest` means the update metadata itself could not be read
 * (an HTML error page, a truncated answer). `source` means the route id the
 * page named is not one this build compiled in. `credentials` means the local
 * LW configuration cannot be used for updates (not configured, another service
 * address, a key that is not a literal) and `auth` means the relay refused that
 * key — neither is a network problem and neither is retried on another route.
 * The rest are verdicts about the update itself: `signature` a verification
 * failure (never retried, never installed), `unavailable` a build or platform
 * that cannot update, `install` a local installation failure, `busy` a second
 * concurrent attempt.
 */
export type DesktopUpgradeFailureKind =
  | "transport"
  | "manifest"
  | "source"
  | "credentials"
  | "auth"
  | "signature"
  | "unavailable"
  | "install"
  | "busy"
  | "other";

export class DesktopUpgradeError extends Error {
  readonly kind: DesktopUpgradeFailureKind;
  /** Hosts the shell actually tried, `github.com` first. */
  readonly attemptedHosts: readonly string[];

  constructor(kind: DesktopUpgradeFailureKind, message: string, attemptedHosts: readonly string[] = []) {
    super(message);
    this.name = "DesktopUpgradeError";
    this.kind = kind;
    this.attemptedHosts = attemptedHosts;
  }
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
  }
}

export function isTauriDesktop(): boolean {
  return typeof window !== "undefined" && Boolean(window.__TAURI_INTERNALS__);
}

interface NativeProgress {
  phase: string;
  sourceHost: string;
  downloadedBytes: number;
  totalBytes?: number;
  targetVersion: string;
}

interface NativeOutcome {
  installed: boolean;
  targetVersion?: string;
  sourceHost?: string;
}

interface NativeFailure {
  kind?: unknown;
  message?: unknown;
  attemptedHosts?: unknown;
}

const FAILURE_KINDS = new Set<DesktopUpgradeFailureKind>([
  "transport",
  "manifest",
  "source",
  "credentials",
  "auth",
  "signature",
  "unavailable",
  "install",
  "busy",
  "other",
]);

/**
 * Translate the shell's structured failure into a typed error.
 *
 * The distinction is load-bearing: `transport` means every source failed to
 * reach the network (retrying later may work), while `signature` and `install`
 * are verdicts about this update and must keep the shell's own wording.
 */
export function toDesktopUpgradeError(error: unknown): DesktopUpgradeError {
  if (error instanceof DesktopUpgradeError) return error;
  if (error && typeof error === "object") {
    const failure = error as NativeFailure;
    const kind = typeof failure.kind === "string" && FAILURE_KINDS.has(failure.kind as DesktopUpgradeFailureKind)
      ? failure.kind as DesktopUpgradeFailureKind
      : "other";
    const message = typeof failure.message === "string" && failure.message
      ? failure.message
      : "The update could not be installed.";
    const hosts = Array.isArray(failure.attemptedHosts)
      ? failure.attemptedHosts.filter((host): host is string => typeof host === "string")
      : [];
    return new DesktopUpgradeError(kind, message, hosts);
  }
  return new DesktopUpgradeError("other", error instanceof Error ? error.message : String(error));
}

/** Keep only well-formed route entries; the shell re-validates every id. */
export function toDesktopUpdateSources(raw: unknown): DesktopUpdateSource[] {
  if (!Array.isArray(raw)) return [];
  const kinds = new Set(["auto", "direct", "mirror", "lw"] as const);
  const sources: DesktopUpdateSource[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const candidate = entry as { id?: unknown; kind?: unknown; host?: unknown; available?: unknown };
    if (typeof candidate.id !== "string" || !candidate.id) continue;
    if (typeof candidate.kind !== "string" || !kinds.has(candidate.kind as DesktopUpdateSource["kind"])) continue;
    // A mirror without its host cannot be labelled or matched later, so it is
    // not a choice at all rather than a broken one.
    if (candidate.kind === "mirror" && typeof candidate.host !== "string") continue;
    sources.push({
      id: candidate.id,
      kind: candidate.kind as DesktopUpdateSource["kind"],
      ...(candidate.kind === "mirror" && typeof candidate.host === "string" ? { host: candidate.host } : {}),
      ...(typeof candidate.available === "boolean" ? { available: candidate.available } : {}),
    });
  }
  return sources;
}

/** The saved id when this build still knows it, otherwise the automatic route. */
export function resolveDesktopUpdateSourceId(
  saved: string | null | undefined,
  sources: readonly DesktopUpdateSource[],
): string {
  return saved && sources.some((source) => source.id === saved)
    ? saved
    : DEFAULT_UPDATE_SOURCE_ID;
}

/**
 * The download routes this build's shell compiled in, for the Settings picker.
 * Empty in a browser (nothing to route there) or when this build cannot
 * install updates; a native failure rejects so the UI can offer a retry.
 */
export async function listDesktopUpdateSources(): Promise<DesktopUpdateSource[]> {
  if (!isTauriDesktop()) return [];
  const { invoke } = await import("@tauri-apps/api/core");
  return toDesktopUpdateSources(await invoke<unknown>("list_update_sources"));
}

/** What the shell found, in display terms only. */
export interface DesktopUpdateCheck {
  /** `available` when the announced release is newer than this build. */
  status: "available" | "upToDate";
  currentVersion: string;
  latestVersion?: string;
  /** `github.com` for the canonical manifest, otherwise the relay/mirror host. */
  sourceHost?: string;
}

/**
 * Keep only a well-formed check answer. Anything else is a shell failure, not a
 * silent "up to date": a malformed answer must not leave the update button
 * hidden with no explanation.
 */
export function toDesktopUpdateCheck(raw: unknown): DesktopUpdateCheck {
  if (!raw || typeof raw !== "object") {
    throw new DesktopUpgradeError("other", "The update check returned no answer.");
  }
  const candidate = raw as { status?: unknown; currentVersion?: unknown; latestVersion?: unknown; sourceHost?: unknown };
  if (candidate.status !== "available" && candidate.status !== "upToDate") {
    throw new DesktopUpgradeError("other", "The update check returned an unknown status.");
  }
  if (typeof candidate.currentVersion !== "string" || !candidate.currentVersion) {
    throw new DesktopUpgradeError("other", "The update check returned no current version.");
  }
  return {
    status: candidate.status,
    currentVersion: candidate.currentVersion,
    ...(typeof candidate.latestVersion === "string" ? { latestVersion: candidate.latestVersion } : {}),
    ...(typeof candidate.sourceHost === "string" ? { sourceHost: candidate.sourceHost } : {}),
  };
}

/**
 * Ask the shell whether an update exists over one route. Reads only: no asset
 * is downloaded, and the answer carries no URL, credential or installer.
 */
export async function checkDesktopUpdate(sourceId?: string): Promise<DesktopUpdateCheck> {
  if (!isTauriDesktop()) {
    throw new DesktopUpgradeError(
      "unavailable",
      "Update checks against a download route are only available in the packaged desktop app.",
    );
  }
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    return toDesktopUpdateCheck(await invoke<unknown>("check_available_update", {
      source: sourceId ?? DEFAULT_UPDATE_SOURCE_ID,
    }));
  } catch (error) {
    throw toDesktopUpgradeError(error);
  }
}

export async function installLatestDesktopRelease(
  onProgress: (progress: DesktopUpgradeProgress) => void,
  options: { sourceId?: string } = {},
): Promise<DesktopUpgradeResult> {
  if (!isTauriDesktop()) {
    throw new DesktopUpgradeError(
      "unavailable",
      "Automatic installation is only available in the packaged desktop app.",
    );
  }

  // Arm the busy state before the first await. The native check can take a
  // while on a slow network, and until it reports back the button must already
  // be disabled and the settings dialog must already be held open.
  onProgress({ phase: "checking" });

  // Installation can replace the local server's hashed JS assets before it
  // returns. Load everything needed to finish (including restart) beforehand:
  // the old page must never fetch an old chunk after files have been replaced.
  const [{ invoke }, { listen }, { relaunch }] = await Promise.all([
    import("@tauri-apps/api/core"),
    import("@tauri-apps/api/event"),
    import("@tauri-apps/plugin-process"),
  ]);

  const unlisten = await listen<NativeProgress>("pi-update-progress", (event) => {
    const payload = event.payload;
    onProgress({
      phase: payload.phase === "installing" ? "installing" : "downloading",
      downloadedBytes: payload.downloadedBytes,
      totalBytes: payload.totalBytes,
      targetVersion: payload.targetVersion,
      sourceHost: payload.sourceHost,
    });
  });

  try {
    // The payload is exactly one route id from the shell's own list; the
    // shell re-validates it and never accepts a URL, host, signature or target.
    const outcome = await invoke<NativeOutcome>("install_available_update", {
      source: options.sourceId ?? DEFAULT_UPDATE_SOURCE_ID,
    });
    if (!outcome.installed) return { installed: false };

    onProgress({
      phase: "installing",
      targetVersion: outcome.targetVersion,
      sourceHost: outcome.sourceHost,
    });
    await relaunch();
    return {
      installed: true,
      targetVersion: outcome.targetVersion,
      sourceHost: outcome.sourceHost,
    };
  } catch (error) {
    throw toDesktopUpgradeError(error);
  } finally {
    await unlisten();
  }
}
