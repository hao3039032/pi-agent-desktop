"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { AppComponentReleaseInfo, AppUpdatesResponse } from "@/lib/app-update-types";
import {
  APP_DISTRIBUTION_NAME,
  APP_RELEASES_URL,
  APP_VERSION,
  APP_VERSION_DISPLAY,
} from "@/lib/branding";
import { APP_PREF_KEYS, getPref, setPref } from "@/lib/app-prefs";
import { handleExternalLinkClick, updateAvailabilityNative } from "@/lib/desktop-native";
import { summarizeReleaseHighlights } from "@/lib/app-update-summary";
import { subscribeServiceConfigSaved } from "@/lib/distro/service-config-events";
import {
  DEFAULT_UPDATE_SOURCE_ID,
  DesktopUpgradeError,
  LW_UPDATE_SOURCE_ID,
  checkDesktopUpdate,
  installLatestDesktopRelease,
  isTauriDesktop,
  listDesktopUpdateSources,
  resolveDesktopUpdateSourceId,
  toDesktopUpgradeError,
  type DesktopUpdateSource,
  type DesktopUpgradeProgress,
} from "@/lib/desktop-updater";
import { useI18n } from "@/hooks/useI18n";
import { AppSelect } from "./AppSelect";
import { ConfigButton } from "./SettingsUi";

interface Props {
  /** Lets the host settings dialog stay up while a signed update is installing. */
  onBusyChange?: (busy: boolean) => void;
}

/**
 * What the native check said. `checking` is set the moment a route is chosen,
 * so a switch never shows the previous route's verdict while the new one is in
 * flight. `currentVersion` is the shell's own version: the packaged app must
 * not take it from the server's release metadata.
 */
type NativeCheckState =
  | { status: "idle" }
  | { status: "checking" }
  | { status: "available"; currentVersion: string; latestVersion?: string }
  | { status: "upToDate"; currentVersion: string; latestVersion?: string }
  | { status: "failed"; error: DesktopUpgradeError };

/**
 * Whether the LW route can authenticate, from the server's no-secret answer.
 * `unknown` means that answer could not be read: the shell's own verdict is
 * still allowed to run, because guessing "unavailable" would hide a usable key.
 */
type RelayAvailability =
  | { status: "idle" }
  | { status: "checking" }
  | { status: "available" }
  | { status: "unknown" }
  | { status: "unavailable"; reason?: "not-configured" | "base-url" | "api-key" | "unreadable" };

/** A version the shell reported, safe to put in a release URL. */
const RELEASE_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/;

/**
 * The release page for one version, or null when the value is not a plain
 * version. The link always comes from this repository's own release list —
 * never from the server's metadata, which could still name an older release.
 */
export function releaseTagUrl(version: string | undefined): string | null {
  const value = version?.trim().replace(/^v/i, "");
  if (!value || !RELEASE_VERSION.test(value)) return null;
  return `${APP_RELEASES_URL}/tag/v${value}`;
}

/**
 * "Version & Updates" for the packaged desktop distribution.
 *
 * Lives at the top of the General settings tab: the update check is the one
 * piece of the old standalone app-info panel a user actually comes back for,
 * and General is where the rest of the app-wide preferences already sit.
 *
 * Two modes, decided by what this build can do:
 * - Packaged app with an updater key: every number, verdict and link comes from
 *   the shell's own check over the selected download route. The server's release
 *   metadata is not fetched at all, so its "latest release" (checked on the
 *   server's schedule) can never overwrite what the native route just found.
 * - Browser, or a build without an updater key: the read-only release
 *   information the server reports, and no install button.
 */
export function AppUpdatesSection({ onBusyChange }: Props) {
  const { t, locale } = useI18n();
  // null while asking: the fallback fetch must not start before this is known.
  const [desktop, setDesktop] = useState<boolean | null>(null);
  const [components, setComponents] = useState<AppComponentReleaseInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [upgradeProgress, setUpgradeProgress] = useState<DesktopUpgradeProgress | null>(null);
  const [upgradeError, setUpgradeError] = useState<{ text: string; kind: DesktopUpgradeError["kind"] } | null>(null);
  const upgradeInFlight = useRef(false);
  // null = still asking the shell; [] = nothing to route (browser, or a build
  // without an updater key) and the picker stays hidden.
  const [updateSources, setUpdateSources] = useState<DesktopUpdateSource[] | null>(null);
  const [sourcesError, setSourcesError] = useState(false);
  const [sourcesAttempt, setSourcesAttempt] = useState(0);
  const [availability, setAvailability] = useState<RelayAvailability>({ status: "idle" });
  const [availabilityAttempt, setAvailabilityAttempt] = useState(0);
  // A saved service can change whether `lw` runs, so the next availability
  // answer decides whether the relay route is re-checked (never the save
  // itself: the shell would be asked to fail on a key we already know is bad).
  const serviceRecheck = useRef(false);
  const currentRouteId = useRef(DEFAULT_UPDATE_SOURCE_ID);
  const [routeId, setRouteId] = useState<string>(
    () => getPref(APP_PREF_KEYS.updateDownloadSource) || DEFAULT_UPDATE_SOURCE_ID,
  );
  const [nativeCheck, setNativeCheck] = useState<NativeCheckState>({ status: "idle" });
  const [checkAttempt, setCheckAttempt] = useState(0);
  // Monotonic request id: only the newest check may write state, so a slow
  // answer for a route the user has already left cannot overwrite the new one.
  const checkRequest = useRef(0);

  useEffect(() => {
    setDesktop(isTauriDesktop());
  }, []);

  // The routes this build compiled in, from the shell itself.
  useEffect(() => {
    if (desktop === null) return;
    if (!desktop) {
      setUpdateSources([]);
      return;
    }
    let cancelled = false;
    setSourcesError(false);
    listDesktopUpdateSources()
      .then((sources) => {
        if (!cancelled) setUpdateSources(sources);
      })
      .catch(() => {
        // The picker cannot be offered, but the update check below is
        // unaffected; installing then has no route to name.
        if (!cancelled) {
          setUpdateSources([]);
          setSourcesError(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [desktop, sourcesAttempt]);

  // A build that can run a native check: packaged, with an updater key.
  const showRoutePicker = (updateSources?.length ?? 0) > 0;
  const nativeChecks = desktop === true && showRoutePicker;
  // Nothing can be routed here: a browser, or a build whose shell listed no
  // route. Only then does the server's release metadata describe the app.
  const fallbackInfo = desktop === false || (desktop === true && updateSources !== null && !showRoutePicker);

  const effectiveRouteId = resolveDesktopUpdateSourceId(routeId, updateSources ?? []);
  const staleRoute = routeId !== effectiveRouteId;
  const relayOffered = (updateSources ?? []).some((source) => source.kind === "lw");
  useEffect(() => {
    currentRouteId.current = effectiveRouteId;
  }, [effectiveRouteId]);

  // The server's release metadata, read only where the shell cannot answer.
  useEffect(() => {
    if (!fallbackInfo) return;
    const controller = new AbortController();
    setLoading(true);
    setLoadError(null);
    fetch("/api/updates?refresh=1", { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json() as Promise<AppUpdatesResponse>;
      })
      .then((data) => {
        if (controller.signal.aborted) return;
        setComponents(Array.isArray(data.components) ? data.components : []);
        // An HTTP 200 may still report a failed upstream check (#257).
        const failed = data.errors?.some((entry) => entry.project === "pi-agent-desktop");
        setLoadError(failed ? "checkFailed" : null);
      })
      .catch((error) => {
        if (controller.signal.aborted || (error instanceof DOMException && error.name === "AbortError")) return;
        setLoadError("checkFailed");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [fallbackInfo]);

  // Whether the LW route can authenticate. The native side cannot read
  // `models.json`, so the card asks the server — which answers a reason, never
  // the key — instead of claiming the route works because it exists.
  useEffect(() => {
    if (!relayOffered) {
      setAvailability({ status: "idle" });
      return;
    }
    let cancelled = false;
    // A service save re-checks the relay route only once this answer says it
    // can run; an unusable key shows its reason instead of a failed check.
    const recheckIfUsable = (usable: boolean) => {
      if (!serviceRecheck.current) return;
      serviceRecheck.current = false;
      if (usable && currentRouteId.current === LW_UPDATE_SOURCE_ID) {
        setCheckAttempt((attempt) => attempt + 1);
      }
    };
    setAvailability({ status: "checking" });
    updateAvailabilityNative().then(
      (status) => {
        if (cancelled) return;
        setAvailability(status.available
          ? { status: "available" }
          : { status: "unavailable", ...(status.reason ? { reason: status.reason } : {}) });
        recheckIfUsable(status.available);
      },
      () => {
        if (cancelled) return;
        // Not a verdict: the shell's own check is still allowed to run.
        setAvailability({ status: "unknown" });
        recheckIfUsable(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [relayOffered, availabilityAttempt]);

  const busy = Boolean(upgradeProgress);
  useEffect(() => {
    onBusyChange?.(busy);
    return () => {
      if (busy) onBusyChange?.(false);
    };
  }, [busy, onBusyChange]);

  const lwUnavailable = availability.status === "unavailable";
  const lwBlocked = effectiveRouteId === LW_UPDATE_SOURCE_ID && lwUnavailable;
  // A known-unusable LW route is not handed to the shell: waiting for the
  // availability answer first avoids one guaranteed-failing native check, and
  // `unknown` still asks, because a failed status request is not a verdict.
  const routeReady = effectiveRouteId !== LW_UPDATE_SOURCE_ID
    || availability.status === "available"
    || availability.status === "unknown";

  const appRelease = useMemo(
    () => components.find((component) => component.project === "pi-agent-desktop"),
    [components],
  );
  const canUpgrade = !upgradeProgress && nativeCheck.status === "available"
    && nativeChecks && routeReady && !lwBlocked
    && updateSources !== null && updateSources.length > 0;
  // The options this build honours; a saved id that is no longer listed (a
  // mirror removed from a newer build) resolves back to automatic, and the
  // notice below says so instead of silently rerouting.
  const routeOptions = useMemo(
    () => (updateSources ?? []).map((source) => {
      const unavailable = source.kind === "lw" && (source.available === false || lwUnavailable);
      const label = source.kind === "auto"
        ? t("appSettings.downloadRouteAuto")
        : source.kind === "direct"
          ? t("appSettings.downloadRouteDirect")
          : source.kind === "lw"
            ? t("appSettings.downloadRouteLw")
              + (unavailable ? t("appSettings.downloadRouteUnavailable") : "")
            : source.host ?? source.id;
      return { value: source.id, label, ...(unavailable ? { disabled: true } : {}) };
    }),
    [updateSources, t, lwUnavailable],
  );

  useEffect(() => {
    if (!nativeChecks) {
      setNativeCheck({ status: "idle" });
      return;
    }
    if (!routeReady) {
      // The saved LW route cannot authenticate; its own notice says why, and no
      // other route is tried in its place.
      setNativeCheck({ status: "idle" });
      return;
    }
    const requestId = checkRequest.current + 1;
    checkRequest.current = requestId;
    let cancelled = false;
    // Drop the previous route's verdict before asking: the card must not show
    // one route's version while another route is being checked.
    setNativeCheck({ status: "checking" });
    void checkDesktopUpdate(effectiveRouteId).then(
      (result) => {
        if (cancelled || checkRequest.current !== requestId) return;
        setNativeCheck(result.status === "available"
          ? { status: "available", currentVersion: result.currentVersion, latestVersion: result.latestVersion }
          : { status: "upToDate", currentVersion: result.currentVersion, latestVersion: result.latestVersion });
      },
      (error) => {
        if (cancelled || checkRequest.current !== requestId) return;
        setNativeCheck({ status: "failed", error: toDesktopUpgradeError(error) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [nativeChecks, effectiveRouteId, checkAttempt, routeReady]);

  // Saving the LW service changes the key the relay route uses and whether the
  // picker can offer it, so re-read both. Only the relay route itself is
  // re-checked, and only after the availability answer says it can run; no
  // other route asks the relay anything. The previous answer is dropped here,
  // before the re-read: it was based on the key that just changed, and showing
  // its "available" while the new key is read is wrong.
  useEffect(() => subscribeServiceConfigSaved(() => {
    serviceRecheck.current = currentRouteId.current === LW_UPDATE_SOURCE_ID;
    if (serviceRecheck.current) {
      checkRequest.current += 1;
      setNativeCheck({ status: "idle" });
      setUpgradeError(null);
    }
    setSourcesAttempt((attempt) => attempt + 1);
    setAvailabilityAttempt((attempt) => attempt + 1);
  }), []);

  // A mirror or relay serving the installer is worth naming: it explains both
  // the switched source and why the progress bar restarted at that switch.
  const downloadSource = upgradeProgress?.phase === "downloading"
    && upgradeProgress.sourceHost
    && upgradeProgress.sourceHost !== "github.com"
    ? upgradeProgress.sourceHost
    : null;
  const downloadPercent = upgradeProgress?.phase === "downloading" && upgradeProgress.totalBytes
    ? Math.min(100, Math.round((upgradeProgress.downloadedBytes ?? 0) / upgradeProgress.totalBytes * 100))
    : null;
  const upgradeLabel = upgradeProgress?.phase === "checking"
    ? t("appSettings.preparing")
    : upgradeProgress?.phase === "downloading"
      ? (downloadPercent === null
        ? t("appSettings.downloading")
        : t("appSettings.downloadingPercent", { percent: downloadPercent }))
      : upgradeProgress?.phase === "installing"
        ? t("appSettings.installing")
        : t("appSettings.update");

  /** A shell failure in the card's words; a verdict keeps its own sentence. */
  const describeFailure = (error: DesktopUpgradeError): string => {
    const hosts = error.attemptedHosts.join(", ") || "GitHub";
    if (error.kind === "transport") return t("appSettings.updateDownloadUnreachable", { hosts });
    if (error.kind === "manifest") return t("appSettings.updateManifestUnreadable", { hosts });
    // Signature, install, busy, credentials and auth failures are verdicts:
    // replacing the shell's specific sentence would hide the one thing the user
    // has to act on.
    return error.message;
  };

  const serverUpdateAvailable = useMemo(
    () => components.some((component) => component.updateAvailable),
    [components],
  );
  const updateAvailable = nativeChecks
    ? nativeCheck.status === "available"
    : serverUpdateAvailable;
  /** The version the shell announced, i.e. the one an install would fetch. */
  const checkedLatestVersion = nativeCheck.status === "available" || nativeCheck.status === "upToDate"
    ? nativeCheck.latestVersion
    : undefined;
  const latestVersion = nativeChecks ? checkedLatestVersion : appRelease?.latestVersion;
  // The shell's own version when it answered; the build's constant before that.
  const currentVersion = nativeChecks
    ? (nativeCheck.status === "available" || nativeCheck.status === "upToDate"
      ? nativeCheck.currentVersion
      : APP_VERSION)
    : appRelease?.currentVersion ?? APP_VERSION;
  const currentVersionText = `v${currentVersion === APP_VERSION ? APP_VERSION_DISPLAY : currentVersion}`;

  // Links: a packaged app points at this repository's release list, or at the
  // tag of the version the shell just found. Never at the server's stored
  // release URL, which may name a release older than the one on offer.
  const taggedReleaseUrl = nativeCheck.status === "available"
    ? releaseTagUrl(nativeCheck.latestVersion)
    : null;
  const releaseHref = nativeChecks ? taggedReleaseUrl ?? APP_RELEASES_URL : appRelease?.releaseUrl ?? APP_RELEASES_URL;
  const releaseUrl = nativeChecks ? APP_RELEASES_URL : appRelease?.releaseUrl ?? null;
  const hasLatest = Boolean(latestVersion) && updateAvailable;

  const latestReleaseText = nativeChecks
    ? nativeCheck.status === "checking"
      ? "…"
      : nativeCheck.status === "available" && latestVersion
        ? `v${latestVersion}`
        : nativeCheck.status === "upToDate"
          // The manifest may name a newer release than this build even when it is
          // not an update for this platform (or the local build is ahead of the
          // published one): show what the manifest said when it said anything,
          // and only fall back to the shell's own version otherwise.
          ? `v${nativeCheck.latestVersion ?? nativeCheck.currentVersion}`
          : t("appSettings.releaseUnavailable")
    : loading
      ? "…"
      : loadError
        ? t("appSettings.checkFailed")
        : !appRelease || appRelease.releaseStatus === "unknown"
          ? t("appSettings.releaseUnavailable")
          : appRelease.releaseStatus === "error"
            ? t("appSettings.checkFailed")
            : appRelease.releaseStatus === "unpublished" || !appRelease.latestVersion
              ? t("appSettings.noReleases")
              : `v${appRelease.latestVersion}`;

  const statusText = nativeChecks
    ? nativeCheck.status === "idle" || nativeCheck.status === "checking"
      ? lwBlocked ? t("appSettings.updateRouteUnavailable") : t("appSettings.checkingUpdates")
      : nativeCheck.status === "failed"
        ? t("appSettings.checkFailed")
        : nativeCheck.status === "available"
          ? t("appSettings.updateAvailable")
          : t("appSettings.upToDate")
    : loading
      ? t("appSettings.checkingReleases")
      : loadError || appRelease?.releaseStatus === "error"
        ? t("appSettings.checkFailed")
        : serverUpdateAvailable
          ? t("appSettings.updateAvailable")
          : t("appSettings.upToDate");

  const releaseSummary = !nativeChecks && !loading && !loadError
    ? summarizeReleaseHighlights(appRelease?.highlights, locale)
    : null;

  /** Why the LW route cannot authenticate, in the card's words. */
  const lwReasonText = !lwUnavailable
    ? null
    : availability.reason === "base-url"
      ? t("appSettings.updateRouteLwBaseUrl")
      : availability.reason === "api-key"
        ? t("appSettings.updateRouteLwApiKey")
        : availability.reason === "unreadable"
          ? t("appSettings.updateRouteLwUnreadable")
          : t("appSettings.updateRouteLwNotConfigured");

  const handleUpgrade = async () => {
    // The ref closes the same-tick window the render state cannot: a second
    // click can land before `upgradeProgress` has been committed.
    if (!canUpgrade || upgradeInFlight.current) return;
    upgradeInFlight.current = true;
    setUpgradeError(null);
    try {
      // Only the resolved route id crosses the bridge — never a URL, host, key,
      // signature or target; the shell re-validates it against its own list and
      // re-reads the key the route needs before it downloads anything.
      const result = await installLatestDesktopRelease(setUpgradeProgress, {
        sourceId: effectiveRouteId,
      });
      if (!result.installed) {
        setUpgradeProgress(null);
        setUpgradeError({ text: t("appSettings.noSignedBundle", { name: APP_DISTRIBUTION_NAME }), kind: "other" });
        // The shell found nothing newer than this build after all: the card
        // should say so instead of keeping a stale "available" verdict.
        setCheckAttempt((attempt) => attempt + 1);
      }
    } catch (error) {
      setUpgradeProgress(null);
      if (error instanceof DesktopUpgradeError) {
        setUpgradeError({ text: describeFailure(error), kind: error.kind });
      } else {
        setUpgradeError({ text: error instanceof Error ? error.message : String(error), kind: "other" });
      }
    } finally {
      upgradeInFlight.current = false;
    }
  };

  const handleRouteChange = (next: string) => {
    // The previous route's verdict and error belong to the route the user just
    // left; the armed request id makes the in-flight answer drop on arrival.
    checkRequest.current += 1;
    setNativeCheck({ status: "idle" });
    setUpgradeError(null);
    setRouteId(next);
    setPref(APP_PREF_KEYS.updateDownloadSource, next);
  };

  const recheck = () => {
    checkRequest.current += 1;
    setUpgradeError(null);
    setCheckAttempt((attempt) => attempt + 1);
  };

  return (
    <section className="settings-general-section settings-updates">
      <h3 className="settings-general-heading">{t("appSettings.updatesSection")}</h3>
      <div className="settings-update-card">
        <dl className="settings-update-versions">
          <div className="settings-update-row">
            <dt>{t("appSettings.currentVersion")}</dt>
            <dd>{currentVersionText}</dd>
          </div>
          <div className="settings-update-row">
            <dt>{t("appSettings.latestRelease")}</dt>
            <dd className={updateAvailable ? "is-latest" : undefined}>
              {!hasLatest ? (
                latestReleaseText
              ) : (
                <a
                  href={releaseHref}
                  target="_blank"
                  rel="noreferrer"
                  title={t("appSettings.openRelease")}
                  onClick={(event) => handleExternalLinkClick(event, releaseHref)}
                >
                  {latestReleaseText} <span aria-hidden="true">↗</span>
                </a>
              )}
              {updateAvailable && <span className="settings-update-badge">{t("appSettings.upgradeAvailable")}</span>}
            </dd>
          </div>
          {releaseSummary && (
            <div className="settings-update-row">
              <dt>{t("appSettings.releaseHighlights")}</dt>
              <dd className="settings-update-summary">{releaseSummary}</dd>
            </div>
          )}
        </dl>
        <div className="settings-update-side">
          <span className="settings-update-status" role="status">{statusText}</span>
          {nativeChecks && (
            <ConfigButton
              variant="secondary"
              size="small"
              disabled={Boolean(upgradeProgress) || nativeCheck.status === "checking" || lwBlocked}
              onClick={recheck}
            >
              {nativeCheck.status === "checking"
                ? t("appSettings.checkingUpdates")
                : t("appSettings.updateCheckAgain")}
            </ConfigButton>
          )}
          {canUpgrade && (
            <ConfigButton
              variant="primary"
              title={downloadSource ? t("appSettings.updateSource", { host: downloadSource }) : undefined}
              onClick={() => void handleUpgrade()}
            >
              {upgradeLabel}
            </ConfigButton>
          )}
        </div>
        {showRoutePicker && (
          <div className="settings-update-route">
            <span className="settings-option-title" id="settings-update-route-label">
              {t("appSettings.downloadRoute")}
            </span>
            <AppSelect
              aria-label={t("appSettings.downloadRoute")}
              aria-describedby="settings-update-route-hint"
              aria-busy={updateSources === null}
              value={effectiveRouteId}
              onValueChange={handleRouteChange}
              disabled={Boolean(upgradeProgress)}
              options={routeOptions}
            />
          </div>
        )}
      </div>
      {showRoutePicker && (
        <p className="settings-general-description settings-updates-note" id="settings-update-route-hint">
          {t("appSettings.downloadRouteHint")}
        </p>
      )}
      {lwReasonText && showRoutePicker && (
        <p role="status" className="settings-general-description settings-updates-note">
          {lwReasonText}
        </p>
      )}
      {staleRoute && showRoutePicker && (
        <p role="status" className="settings-general-description settings-updates-note">
          {t("appSettings.downloadRouteStale")}
        </p>
      )}
      {sourcesError && (
        <p role="alert" className="settings-general-error">
          {t("appSettings.downloadRouteLoadFailed")}
          <ConfigButton
            variant="secondary"
            size="small"
            onClick={() => setSourcesAttempt((attempt) => attempt + 1)}
          >
            {t("common.retry")}
          </ConfigButton>
        </p>
      )}
      {nativeCheck.status === "failed" && (
        <p role="alert" className="settings-general-error">
          {describeFailure(nativeCheck.error)}
        </p>
      )}
      {updateAvailable && (
        <p className="settings-general-description settings-updates-note">
          {t("appSettings.updateNote", { name: APP_DISTRIBUTION_NAME })}
        </p>
      )}
      {upgradeError && (
        <p role="alert" className="settings-general-error">
          {upgradeError.text}
          {releaseUrl && (
            <a
              className="settings-updates-release-link"
              href={releaseUrl}
              target="_blank"
              rel="noreferrer"
              onClick={(event) => handleExternalLinkClick(event, releaseUrl)}
            >
              {t("appSettings.openRelease")}
            </a>
          )}
        </p>
      )}
    </section>
  );
}
