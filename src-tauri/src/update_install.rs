//! Guarded auto-update installer.
//!
//! The webview only asks for "install the update you find" and may name one
//! of the route ids this shell compiled in (`auto`, `direct`, or a configured
//! mirror). It never supplies a download URL, mirror host of its own choosing,
//! signature, target or installer path: the endpoint list comes from this
//! build's Tauri configuration, the repository, tag and asset name are checked
//! against values compiled into the shell, and an unknown route id is
//! rejected — never silently replaced by another route.
//!
//! What a mirror can and cannot do: an update *manifest* is fetched over HTTPS
//! but is **not** signed, so a mirror that answers the metadata request can
//! name any asset URL. Nothing is fetched from that URL until it passes
//! [`canonical_asset_error`], which pins the repository, the release tag that
//! matches the announced version, and a single plain file name — and minisign
//! verification of the downloaded bytes is what finally decides whether
//! anything is installed.
//!
//! Each attempt calls the updater plugin's own `Update::download()`, which
//! verifies the minisign signature before the bytes are handed back. A
//! signature, target or install failure ends the run: it is never retried
//! against another host and never turned into a manual-install escape hatch.
//!
//! **The LW route** (`lw`) is the distribution's own relay: the gateway at the
//! compiled-in `updateProxy` base proxies this repository's release endpoints,
//! and the request carries the saved LW key as a bearer token. That key never
//! leaves the shell's own memory: it is read from the bundled server over
//! loopback ([`crate::update_proxy::fetch_credential`]), attached only to a
//! request to the relay origin, and cleared when the attempt ends. The relay
//! therefore gets no desktop token, and github.com/mirrors never see the LW key.
//! Redirects are refused on the relay route — GitHub's own redirect chain to
//! its CDN is followed by the gateway, not by this process.

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::Manager;
use tauri::{AppHandle, Emitter, Runtime};
use tauri_plugin_updater::{Error as UpdaterError, Update, UpdaterExt};
use url::Url;

use crate::update_proxy::{self, DesktopUpdateChannel, UpdateCredential, UpdateProxy};

/// Mirror origins, comma separated, injected at release time from
/// `distro/distro.json`'s `updateMirrors` (see scripts/distro-build-config.mjs).
/// A local build has none and only ever uses the manifest's own URL.
const MIRRORS: Option<&str> = option_env!("PI_AGENT_DESKTOP_UPDATE_MIRRORS");

/// The public key is what makes any update installable; the shell registers the
/// updater plugin only when it is present, so its absence also means the plugin
/// state this command needs does not exist.
const UPDATER_PUBLIC_KEY: Option<&str> = option_env!("PI_AGENT_DESKTOP_UPDATER_PUBLIC_KEY");

/// The repository this build installs from. Also `distro/distro.json`'s
/// `app.repository` and `lib/branding.ts`'s `APP_REPOSITORY`; a cross-language
/// test pins the three together.
const REPOSITORY: &str = "hao3039032/pi-agent-desktop";

const PROGRESS_EVENT: &str = "pi-update-progress";

/// One manifest request must not hold the dialog open on a dead endpoint.
const MANIFEST_TIMEOUT: Duration = Duration::from_secs(30);
/// All manifest attempts together, so a slow list cannot stall the check.
const METADATA_DEADLINE: Duration = Duration::from_secs(45);
/// A whole installer may legitimately take a long time on a slow mirror, but it
/// still needs a ceiling so a stalled transfer cannot hang forever.
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(45 * 60);
/// Progress is throttled: a 100 MB installer arrives in thousands of chunks and
/// every chunk would otherwise cross the IPC bridge.
const PROGRESS_INTERVAL: Duration = Duration::from_millis(120);
/// Public mirrors churn, and the list also bounds the retry budget.
const MAX_MIRRORS: usize = 3;
/// The canonical manifest plus one per mirror.
const MAX_ENDPOINTS: usize = 1 + MAX_MIRRORS;

static INSTALLING: AtomicBool = AtomicBool::new(false);

/// The download route the user picked in Settings. The id the webview sends is
/// `auto`, `direct`, `mirror:<host>` or `lw`; the host half must already be in
/// this build's mirror list, so a route id can never smuggle in an arbitrary
/// origin. `lw` exists only when this build compiled the relay base in.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum UpdateRoute {
    /// Direct github.com first, then the configured mirrors — the previous
    /// behaviour and the default.
    Auto,
    /// Only the canonical github.com endpoints.
    Direct,
    /// Only this mirror host, for both the manifest and the installer bytes.
    Mirror(String),
    /// Only the distribution's relay, authenticated with the saved LW key.
    Lw,
}

pub const AUTO_ROUTE_ID: &str = "auto";
pub const DIRECT_ROUTE_ID: &str = "direct";
pub const LW_ROUTE_ID: &str = "lw";

fn mirror_route_id(host: &str) -> String {
    format!("mirror:{host}")
}

/// Resolve a webview-submitted route id against the compiled-in mirror list and
/// the compiled-in relay.
///
/// `None` means the default (auto), so an older page keeps working. Anything
/// else that is not `auto`, `direct`, `lw` or a whitelisted mirror host is
/// rejected: a stale or hostile id must fail loudly, never fall back to a route
/// nobody chose. `lw` in a build without the relay is exactly such an id — the
/// user keeps the saved choice and sees why it cannot run.
fn parse_update_route(
    id: Option<&str>,
    mirrors: &[String],
    relay_configured: bool,
) -> Result<UpdateRoute, String> {
    match id {
        None | Some(AUTO_ROUTE_ID) => Ok(UpdateRoute::Auto),
        Some(DIRECT_ROUTE_ID) => Ok(UpdateRoute::Direct),
        Some(LW_ROUTE_ID) => {
            if relay_configured {
                Ok(UpdateRoute::Lw)
            } else {
                Err("this build has no LW update relay configured".into())
            }
        }
        Some(raw) => {
            let Some(host) = raw.strip_prefix("mirror:") else {
                return Err(format!("unknown update source: {raw}"));
            };
            let host = host.to_ascii_lowercase();
            if mirrors.iter().any(|known| known.eq_ignore_ascii_case(&host)) {
                Ok(UpdateRoute::Mirror(host))
            } else {
                Err(format!("update source is not configured in this build: {raw}"))
            }
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress<'a> {
    /// `downloading` or `installing`.
    phase: &'a str,
    /// `github.com` for the canonical asset, otherwise the mirror origin.
    source_host: &'a str,
    downloaded_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    total_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    target_version: Option<&'a str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallOutcome {
    installed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    target_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_host: Option<String>,
}

/// How the run ended, in terms the UI can act on without parsing English.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateFailure {
    /// `transport`, `manifest`, `signature`, `source`, `credentials`, `auth`,
    /// `unavailable`, `install` or `busy`.
    ///
    /// `credentials` is a local configuration problem (`lw` is not configured,
    /// the saved address is another service, the key is not a literal), `auth`
    /// is the update relay or source refusing that credential (HTTP 401/403).
    /// Neither is a network outage and neither may be worded as one.
    kind: &'static str,
    message: String,
    attempted_hosts: Vec<String>,
}

impl UpdateFailure {
    fn new(kind: &'static str, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
            attempted_hosts: Vec::new(),
        }
    }

    fn with_hosts(mut self, hosts: Vec<String>) -> Self {
        self.attempted_hosts = hosts;
        self
    }
}

fn emit_progress<R: Runtime>(
    app: &AppHandle<R>,
    phase: &'static str,
    source_host: &str,
    downloaded_bytes: u64,
    total_bytes: Option<u64>,
    target_version: Option<&str>,
) {
    let _ = app.emit(
        PROGRESS_EVENT,
        Progress {
            phase,
            source_host,
            downloaded_bytes,
            total_bytes,
            target_version,
        },
    );
}

/// One mirror origin is `host` or `host:port`; nothing else is accepted, so a
/// configured value can never become a path, credentials or a second URL.
///
/// The same rules live in `lib/update-mirrors.ts` and
/// `scripts/distro-build-config.mjs`; the three lists of rejected shapes are
/// kept identical by tests on each side, so a value accepted by the release
/// build cannot be silently dropped here.
fn is_valid_mirror_host(host: &str) -> bool {
    if host.is_empty() {
        return false;
    }
    let (name, port) = match host.rsplit_once(':') {
        Some((name, port)) => (name, Some(port)),
        None => (host, None),
    };
    if name.is_empty() || name.len() > 253 {
        return false;
    }
    if let Some(port) = port {
        if port.is_empty() || port.len() > 5 || !port.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
        match port.parse::<u32>() {
            Ok(value) if (1..=65535).contains(&value) => {}
            _ => return false,
        }
    }
    let labels: Vec<&str> = name.split('.').collect();
    // A single label is not a host: it would resolve through a search domain.
    if labels.len() < 2 {
        return false;
    }
    labels.iter().all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            && !label.starts_with('-')
            && !label.ends_with('-')
    })
}

/// `https://gh-proxy.com/` -> `gh-proxy.com`; anything else -> `None`.
fn normalize_mirror_host(value: &str) -> Option<String> {
    let trimmed = value.trim();
    let without_scheme = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .unwrap_or(trimmed);
    let host = without_scheme.trim_end_matches('/').to_ascii_lowercase();
    is_valid_mirror_host(&host).then_some(host)
}

/// Validated mirror origins in try order: trimmed, de-duplicated, capped.
fn parse_mirrors(raw: Option<&str>) -> Vec<String> {
    let mut hosts: Vec<String> = Vec::new();
    for part in raw.unwrap_or("").split(',') {
        let Some(host) = normalize_mirror_host(part) else {
            continue;
        };
        if !hosts.contains(&host) {
            hosts.push(host);
        }
        if hosts.len() == MAX_MIRRORS {
            break;
        }
    }
    hosts
}

fn configured_mirrors() -> Vec<String> {
    parse_mirrors(MIRRORS)
}

/// One entry of the route list the webview may offer. The ids are the only
/// strings the page may later send back, and the shell re-validates them.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSourceInfo {
    /// `auto`, `direct`, `mirror:<host>` or `lw`.
    id: String,
    /// `auto`, `direct`, `mirror` or `lw`.
    kind: &'static str,
    /// The mirror origin, present for `mirror` entries.
    #[serde(skip_serializing_if = "Option::is_none")]
    host: Option<String>,
    /// Whether this build can run the route at all. Never derived from the
    /// user's saved key: whether that key is usable is only known after a check
    /// (and is reported by its own failure, not by the picker). The settings
    /// card asks the server for that separately (`GET /api/desktop/
    /// update-availability`, a reason with no key) and disables the relay
    /// option while the answer says the saved service cannot authenticate.
    available: bool,
}

/// The choices this build can honour: always `auto` and `direct`, then one
/// entry per configured mirror, then `lw` when the relay was compiled in. Hosts
/// and the relay come from this build's own configuration, so the page can
/// never offer a route this shell would refuse.
fn update_source_choices(
    mirrors: &[String],
    relay: Option<&UpdateProxy>,
    relay_channel: Option<&DesktopUpdateChannel>,
) -> Vec<UpdateSourceInfo> {
    let mut sources = vec![
        UpdateSourceInfo {
            id: AUTO_ROUTE_ID.into(),
            kind: "auto",
            host: None,
            available: true,
        },
        UpdateSourceInfo {
            id: DIRECT_ROUTE_ID.into(),
            kind: "direct",
            host: None,
            available: true,
        },
    ];
    for host in mirrors {
        sources.push(UpdateSourceInfo {
            id: mirror_route_id(host),
            kind: "mirror",
            host: Some(host.clone()),
            available: true,
        });
    }
    if relay.is_some() {
        sources.push(UpdateSourceInfo {
            id: LW_ROUTE_ID.into(),
            kind: "lw",
            host: None,
            // Non-sensitive: whether this launch has the local channel the
            // route needs. Whether the saved key itself is usable is only
            // known after a check, and that answer is the check's failure.
            available: relay_channel_ready(relay_channel),
        });
    }
    sources
}

/// Whether this launch can read the saved LW key at all.
fn relay_channel_ready(channel: Option<&DesktopUpdateChannel>) -> bool {
    channel.is_some_and(|channel| {
        channel.server().is_some() && channel.internal_token().len() >= 32
    })
}

/// The download routes this build may use, for the Settings picker.
///
/// Empty when this build cannot install updates at all (no updater key):
/// there is nothing to route then, and the page hides the picker.
#[tauri::command]
pub fn list_update_sources(channel: tauri::State<'_, DesktopUpdateChannel>) -> Vec<UpdateSourceInfo> {
    if UPDATER_PUBLIC_KEY.map(str::trim).is_none_or(str::is_empty) {
        return Vec::new();
    }
    update_source_choices(
        &configured_mirrors(),
        update_proxy::configured().as_ref(),
        Some(&channel),
    )
}

/// Why `asset` cannot be the installer for `version`, or `None` when it can.
///
/// A manifest is not signed, so this is the only thing standing between a
/// hostile mirror and an arbitrary download: the asset must be this
/// repository's release asset for the tag that matches the announced version,
/// a single plain file name, over https, with no port, credentials, query,
/// fragment or encoded path separator.
fn canonical_asset_error(asset: &Url, version: &str) -> Option<&'static str> {
    if asset.scheme() != "https" {
        return Some("the update asset URL is not https");
    }
    if asset.host_str() != Some("github.com") {
        return Some("the update asset URL is not on github.com");
    }
    if asset.port().is_some_and(|port| port != 443) {
        return Some("the update asset URL names a non-default port");
    }
    if !asset.username().is_empty() || asset.password().is_some() {
        return Some("the update asset URL carries credentials");
    }
    if asset.query().is_some() || asset.fragment().is_some() {
        return Some("the update asset URL carries a query or fragment");
    }
    let path = asset.path();
    for escape in ["%2f", "%2F", "%5c", "%5C"] {
        if path.contains(escape) {
            return Some("the update asset URL contains an encoded path separator");
        }
    }
    let prefix = format!("/{REPOSITORY}/releases/download/v{version}/");
    let Some(name) = path.strip_prefix(&prefix) else {
        return Some(
            "the update asset is not this repository's release asset for the announced version",
        );
    };
    if name.is_empty() || name.contains('/') || name == "." || name == ".." {
        return Some("the update asset name is not a single file name");
    }
    None
}

/// The mirror's view of any canonical github.com URL:
/// `https://<mirror>/https://github.com/<owner>/<repo>/…`.
///
/// The caller has already established the target is canonical for this build;
/// this only refuses shapes that could not have passed that check, so the
/// mirror is never asked for an arbitrary URL.
fn mirror_github_url(target: &Url, host: &str) -> Option<Url> {
    if target.scheme() != "https" || target.host_str() != Some("github.com") {
        return None;
    }
    if target.port().is_some_and(|port| port != 443)
        || !target.username().is_empty()
        || target.password().is_some()
        || target.query().is_some()
        || target.fragment().is_some()
    {
        return None;
    }
    if !is_valid_mirror_host(host) {
        return None;
    }
    Url::parse(&format!("https://{host}/{target}")).ok()
}

/// The mirror's view of a validated canonical asset:
/// `https://<mirror>/https://github.com/<owner>/<repo>/releases/download/...`.
///
/// The caller has already checked the asset against the announced version with
/// [`canonical_asset_error`]; the extra path checks keep the mirror URL a
/// release download, then [`mirror_github_url`] applies the shared shape rules.
fn mirror_asset_url(asset: &Url, host: &str) -> Option<Url> {
    let path = asset.path();
    if !path.contains("/releases/download/") {
        return None;
    }
    for escape in ["%2f", "%2F", "%5c", "%5C"] {
        if path.contains(escape) {
            return None;
        }
    }
    mirror_github_url(asset, host)
}

/// `host` or `host:port`, matching how the mirror was configured and how
/// progress events name the serving source.
fn url_authority(url: &Url) -> String {
    let host = url.host_str().unwrap_or_default();
    match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_string(),
    }
}

/// Whether another host could plausibly succeed where this one failed.
/// Everything else — the signature, a missing target, an install error — is a
/// verdict about the update itself, not about the source.
fn is_retryable_failure(error: &UpdaterError) -> bool {
    matches!(
        error,
        UpdaterError::Reqwest(_)
            | UpdaterError::Network(_)
            | UpdaterError::Io(_)
            | UpdaterError::Http(_)
            | UpdaterError::UrlParse(_)
            | UpdaterError::Serialization(_)
            | UpdaterError::ReleaseNotFound
    )
}

/// Whether the failure came from reading metadata rather than from a network
/// transport, so the UI can say "could not read the update information".
fn is_manifest_failure(error: &UpdaterError) -> bool {
    matches!(
        error,
        UpdaterError::Serialization(_) | UpdaterError::ReleaseNotFound
    )
}

trait Retryable {
    fn retryable(&self) -> bool;
}

impl Retryable for UpdaterError {
    fn retryable(&self) -> bool {
        is_retryable_failure(self)
    }
}

/// Outcome of walking a source list, kept generic so the retry rules can be
/// tested without a network or a real plugin `Update`.
enum Sources<T, E> {
    /// A source produced a value, from the named host.
    Reached(T, String),
    /// Nothing was reached: the last error (if any) and every host tried.
    Exhausted(Option<E>, Vec<String>),
}

/// Try each source in order until one succeeds; stop early on a terminal
/// verdict (a signature or install error is not a source problem).
async fn try_sources<T, E, F>(sources: Vec<(Url, String)>, mut attempt: F) -> Sources<T, E>
where
    E: Retryable,
    F: FnMut(Url, String) -> Pin<Box<dyn Future<Output = Result<T, E>> + Send>>,
{
    let mut attempted: Vec<String> = Vec::new();
    let mut last_error: Option<E> = None;
    for (url, host) in sources {
        attempted.push(host.clone());
        match attempt(url, host.clone()).await {
            Ok(value) => return Sources::Reached(value, host),
            Err(error) => {
                if !error.retryable() {
                    return Sources::Exhausted(Some(error), attempted);
                }
                last_error = Some(error);
            }
        }
    }
    Sources::Exhausted(last_error, attempted)
}

/// Whether an endpoint's "no manifest" answer (`204 No Content`) may be read
/// as "you are already up to date".
///
/// Only the trusted github.com endpoint may say that. A mirror or the relay
/// answering `204` is a dead candidate: letting it speak would let one broken
/// accelerator hide a real release.
fn silence_is_authoritative(url: &Url) -> bool {
    url.host_str() == Some("github.com")
}

/// The manifest endpoints this build may use, from the app's own Tauri config
/// (the canonical `latest.json` first, then the compiled-in mirrors).
fn configured_endpoints<R: Runtime>(app: &AppHandle<R>) -> Vec<(Url, String)> {
    let mut endpoints: Vec<(Url, String)> = Vec::new();
    let configured = app
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|config| config.get("endpoints"))
        .and_then(|value| value.as_array());
    for entry in configured.into_iter().flatten() {
        let Some(raw) = entry.as_str() else { continue };
        let Ok(url) = Url::parse(raw) else { continue };
        let Some(host) = url.host_str().map(str::to_string) else {
            continue;
        };
        endpoints.push((url, host));
    }
    endpoints.truncate(MAX_ENDPOINTS);
    endpoints
}

/// The direct github.com manifest endpoint from the build's own Tauri
/// configuration, which every route derives its candidates from.
fn canonical_endpoint(configured: &[(Url, String)]) -> Option<(Url, String)> {
    configured
        .iter()
        .find(|(url, _)| url.scheme() == "https" && url.host_str() == Some("github.com"))
        .cloned()
}

/// The manifest endpoints a route may use.
///
/// `Auto` keeps the previous list (canonical first, then the configured
/// mirrors, capped). The manual routes use exactly one source each — the point
/// of the picker is that a chosen source is not preceded by a slow direct
/// attempt — and neither a mirror nor the relay ever occupies the position
/// where its "no update" answer could be read as authoritative ([`try_checks`]
/// only accepts that answer from github.com itself).
fn plan_manifest_endpoints(
    route: &UpdateRoute,
    configured: &[(Url, String)],
    relay: Option<&UpdateProxy>,
) -> Vec<(Url, String)> {
    match route {
        UpdateRoute::Auto => {
            let mut endpoints = configured.to_vec();
            endpoints.truncate(MAX_ENDPOINTS);
            endpoints
        }
        UpdateRoute::Direct => canonical_endpoint(configured).into_iter().collect(),
        UpdateRoute::Mirror(host) => canonical_endpoint(configured)
            .and_then(|(url, _)| mirror_github_url(&url, host))
            .map(|url| {
                let authority = url_authority(&url);
                vec![(url, authority)]
            })
            .unwrap_or_default(),
        UpdateRoute::Lw => relay
            .map(|relay| {
                let authority = url_authority(relay.base());
                vec![(relay.manifest_url(), authority)]
            })
            .unwrap_or_default(),
    }
}

/// The download sources a route may use for an already-validated asset URL.
fn plan_download_sources(
    route: &UpdateRoute,
    canonical: &Url,
    mirrors: &[String],
    relay: Option<&UpdateProxy>,
) -> Vec<(Url, String)> {
    match route {
        UpdateRoute::Auto => {
            let mut sources = vec![(canonical.clone(), "github.com".to_string())];
            for host in mirrors {
                if let Some(url) = mirror_asset_url(canonical, host) {
                    sources.push((url, host.clone()));
                }
            }
            sources
        }
        UpdateRoute::Direct => vec![(canonical.clone(), "github.com".to_string())],
        UpdateRoute::Mirror(host) => mirror_asset_url(canonical, host)
            .map(|url| {
                let authority = url_authority(&url);
                vec![(url, authority)]
            })
            .unwrap_or_default(),
        UpdateRoute::Lw => relay
            .and_then(|relay| relay.asset_url(canonical, REPOSITORY))
            .map(|url| {
                let authority = url_authority(&url);
                vec![(url, authority)]
            })
            .unwrap_or_default(),
    }
}

/// `Some(true)` when `route` sends its requests to the LW relay, which is the
/// only route that may carry the saved LW key.
fn is_relay_route(route: &UpdateRoute) -> bool {
    matches!(route, UpdateRoute::Lw)
}

/// The `Authorization` value a download may attach, as a plain string.
///
/// `Some` only for the relay route, and only when the install actually holds a
/// credential. Everything else — github.com, a public mirror, the automatic
/// route — gets `None`, so the saved key can never leave for another origin.
fn relay_authorization(route: &UpdateRoute, credential: Option<&UpdateCredential>) -> Option<String> {
    if !is_relay_route(route) {
        return None;
    }
    credential.map(|credential| format!("Bearer {}", credential.api_key))
}

/// Whether a failed request that reported `status` should be read as the relay
/// refusing our credential.
///
/// Only the relay route answers that way: github.com and the public mirrors
/// answer 403 for rate limits and blocks, which is not an authentication
/// verdict about the user's key.
fn is_auth_rejection(route: &UpdateRoute, status: Option<u16>) -> bool {
    is_relay_route(route) && matches!(status, Some(401) | Some(403))
}

/// Download the announced asset over the route's sources, falling back to the
/// configured mirrors only in `Auto` (the sources list already encodes that).
async fn download_with_fallback<R: Runtime>(
    app: &AppHandle<R>,
    update: &Update,
    route: &UpdateRoute,
    relay: Option<&UpdateProxy>,
    credential: Option<&UpdateCredential>,
) -> Result<(Vec<u8>, String), (UpdaterError, Vec<String>)> {
    let version = update.version.clone();
    if let Some(reason) = canonical_asset_error(&update.download_url, &version) {
        // Fail before any request: the manifest named something this build
        // must not fetch.
        return Err((
            UpdaterError::Network(format!(
                "{reason} (announced version {version}, asset {})",
                update.download_url
            )),
            Vec::new(),
        ));
    }

    let canonical = update.download_url.clone();
    let sources = plan_download_sources(route, &canonical, &configured_mirrors(), relay);
    // Only a request to the relay origin carries the saved key; the canonical
    // and mirror candidates below never see it.
    let relay_header = relay_authorization(route, credential);

    let bytes = try_sources(sources, |url, host| {
        let app = app.clone();
        let version = version.clone();
        let relay_header = relay_header.clone();
        let mut candidate = update.clone();
        candidate.download_url = url;
        candidate.timeout = Some(DOWNLOAD_TIMEOUT);
        if let Some(header) = relay_header {
            if let Ok(value) = reqwest::header::HeaderValue::from_str(&header) {
                candidate
                    .headers
                    .insert(reqwest::header::AUTHORIZATION, value);
            }
        }
        Box::pin(async move {
            let counters = Arc::new(Counters::default());
            // A new source starts its own progress: whatever the previous one
            // reported does not apply to these bytes.
            emit_progress(&app, "downloading", &host, 0, None, Some(&version));

            let chunk_app = app.clone();
            let chunk_host = host.clone();
            let chunk_version = version.clone();
            let chunk_counters = Arc::clone(&counters);
            let mut last_emit = Instant::now();
            let on_chunk = move |len: usize, content_length: Option<u64>| {
                chunk_counters.add(len as u64, content_length);
                if last_emit.elapsed() >= PROGRESS_INTERVAL {
                    last_emit = Instant::now();
                    let (downloaded, total) = chunk_counters.snapshot();
                    emit_progress(
                        &chunk_app,
                        "downloading",
                        &chunk_host,
                        downloaded,
                        total,
                        Some(&chunk_version),
                    );
                }
            };
            let finish_app = app.clone();
            let finish_host = host.clone();
            let finish_version = version.clone();
            let finish_counters = Arc::clone(&counters);
            let on_finish = move || {
                // Read the shared counter, not a captured copy: the download
                // has just finished, so reporting zero here would rewind the
                // progress bar right before "installing".
                let (downloaded, total) = finish_counters.snapshot();
                emit_progress(
                    &finish_app,
                    "downloading",
                    &finish_host,
                    downloaded,
                    total,
                    Some(&finish_version),
                );
            };

            candidate.download(on_chunk, on_finish).await
        })
    })
    .await;

    match bytes {
        Sources::Reached(bytes, host) => Ok((bytes, host)),
        Sources::Exhausted(error, attempted) => Err((
            error.unwrap_or_else(|| {
                UpdaterError::Network("no download source was configured".into())
            }),
            attempted,
        )),
    }
}

/// Shared byte counters for one download attempt.
#[derive(Default)]
struct Counters {
    downloaded: AtomicU64,
    /// Zero means "unknown"; a real `Content-Length` always wins.
    total: AtomicU64,
}

impl Counters {
    fn add(&self, bytes: u64, content_length: Option<u64>) {
        self.downloaded.fetch_add(bytes, Ordering::Relaxed);
        if let Some(total) = content_length {
            self.total.store(total, Ordering::Relaxed);
        }
    }

    fn snapshot(&self) -> (u64, Option<u64>) {
        let total = self.total.load(Ordering::Relaxed);
        (
            self.downloaded.load(Ordering::Relaxed),
            (total > 0).then_some(total),
        )
    }
}

fn failure_kind(error: &UpdaterError) -> &'static str {
    match error {
        UpdaterError::Reqwest(_) | UpdaterError::Network(_) | UpdaterError::Io(_) => "transport",
        UpdaterError::Serialization(_)
        | UpdaterError::ReleaseNotFound
        | UpdaterError::UrlParse(_)
        | UpdaterError::Http(_) => "manifest",
        UpdaterError::Minisign(_)
        | UpdaterError::Base64(_)
        | UpdaterError::SignatureUtf8(_)
        | UpdaterError::SignedVersionMismatch { .. }
        | UpdaterError::MissingSignedVersion => "signature",
        UpdaterError::UnsupportedArch
        | UpdaterError::UnsupportedOs
        | UpdaterError::EmptyEndpoints
        | UpdaterError::InsecureTransportProtocol
        | UpdaterError::FailedToDetermineExtractPath
        | UpdaterError::InvalidHeaderValue(_)
        | UpdaterError::InvalidHeaderName(_)
        | UpdaterError::Semver(_)
        | UpdaterError::FormatDate
        | UpdaterError::TargetNotFound(_)
        | UpdaterError::TargetsNotFound(_)
        | UpdaterError::Tauri(_) => "unavailable",
        _ => "install",
    }
}

/// The HTTP status the plugin folded into a failure message, if any.
///
/// `Update::download` reports a non-2xx answer as
/// `Error::Network("Download request failed with status: 401")`, and `check`
/// drops the status entirely. Recovering it is what lets a refused credential
/// be reported as an authentication verdict instead of "the network is down" —
/// there is no retry remedy for the former.
fn network_status(message: &str) -> Option<u16> {
    let (_, tail) = message.rsplit_once("status: ")?;
    tail.split_whitespace().next()?.parse().ok()
}

fn status_of(error: &UpdaterError) -> Option<u16> {
    match error {
        UpdaterError::Network(message) => network_status(message),
        _ => None,
    }
}

/// Turn a plugin failure into what the settings card shows.
///
/// `observed_status` is the answer a follow-up request saw (see
/// [`probe_manifest_status`]) and is only used for the relay route: a 401/403
/// there is the gateway refusing the saved LW key, while github.com and the
/// public mirrors answer 403 for rate limits and blocks.
fn update_failure(
    route: &UpdateRoute,
    error: &UpdaterError,
    attempted: Vec<String>,
    observed_status: Option<u16>,
) -> UpdateFailure {
    let status = observed_status.or_else(|| status_of(error));
    if is_auth_rejection(route, status) {
        let code = status.unwrap_or(401);
        return UpdateFailure::new(
            "auth",
            format!("The LW update relay refused the saved LW key (HTTP {code})."),
        )
        .with_hosts(attempted);
    }
    let kind = if is_manifest_failure(error) {
        "manifest"
    } else {
        failure_kind(error)
    };
    UpdateFailure::new(kind, error.to_string()).with_hosts(attempted)
}

/// The remote release a manifest announced, recorded by the version comparator.
///
/// The plugin answers `Ok(None)` both for a `204 No Content` and for a manifest
/// that is not newer than this build, so the comparator records what it saw:
/// with a probe there was a real manifest, without one the endpoint said
/// nothing at all.
#[derive(Clone, Debug, PartialEq, Eq)]
struct ManifestProbe {
    version: String,
    newer: bool,
}

/// What one manifest walk found.
struct ManifestOutcome {
    /// Present when the announced release is newer than this build.
    update: Option<Update>,
    /// The version the manifest announced, when it could be read.
    latest_version: Option<String>,
    source_host: Option<String>,
}

/// Read the manifest for `route` and compare it against this build.
///
/// Shared by both native commands so a check and the install that follows it
/// resolve the route, the relay credential and the manifest the same way. The
/// comparator accepts every release, so the returned [`Update`] carries the
/// announced version even when it is not newer; callers decide whether to
/// install by looking at [`ManifestOutcome::update`].
async fn find_update<R: Runtime>(
    app: &AppHandle<R>,
    route: &UpdateRoute,
    relay: Option<&UpdateProxy>,
    credential: Option<&UpdateCredential>,
) -> Result<ManifestOutcome, UpdateFailure> {
    let endpoints = plan_manifest_endpoints(route, &configured_endpoints(app), relay);
    if endpoints.is_empty() {
        return Err(UpdateFailure::new(
            "unavailable",
            if is_relay_route(route) {
                "This build has no LW update relay configured."
            } else {
                "This build has no update endpoint configured."
            },
        ));
    }

    let deadline = Instant::now() + METADATA_DEADLINE;
    let mut attempted: Vec<String> = Vec::new();
    let mut last_error: Option<UpdaterError> = None;
    // The last manifest that parsed but named an asset this build refuses.
    let mut rejected: Option<(&'static str, String)> = None;

    for (url, host) in endpoints {
        attempted.push(host.clone());
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(UpdateFailure::new(
                "transport",
                "the update metadata deadline was reached",
            )
            .with_hosts(attempted));
        }

        let probe = Arc::new(std::sync::Mutex::new(None::<ManifestProbe>));
        let mut builder = app
            .updater_builder()
            .timeout(remaining.min(MANIFEST_TIMEOUT))
            .endpoints(vec![url.clone()])
            .map_err(|error| {
                UpdateFailure::new(
                    "manifest",
                    format!("cannot use the update endpoint: {error}"),
                )
                .with_hosts(attempted.clone())
            })?;

        if is_relay_route(route) {
            // The gateway follows GitHub's redirect to the CDN on its own; this
            // process refuses to be redirected off the relay origin.
            builder = builder.configure_client(|client| {
                client.redirect(reqwest::redirect::Policy::none())
            });
            if let Some(credential) = credential {
                builder = builder
                    .header(
                        reqwest::header::AUTHORIZATION,
                        format!("Bearer {}", credential.api_key),
                    )
                    .map_err(|error| {
                        UpdateFailure::new("credentials", error.to_string())
                    })?;
            }
        }

        let recorder = Arc::clone(&probe);
        builder = builder.version_comparator(move |current, release| {
            let newer = release.version > current;
            if let Ok(mut probe) = recorder.lock() {
                *probe = Some(ManifestProbe {
                    version: release.version.to_string(),
                    newer,
                });
            }
            // Accept every manifest: the comparison above is what decides,
            // so a "not newer" answer still yields the release version
            // instead of the plugin's indistinguishable `None`.
            true
        });

        #[cfg(windows)]
        {
            // On Windows `Update::install()` launches the NSIS installer and
            // exits via `std::process::exit(0)`, bypassing `RunEvent::Exit`.
            // Stop the bundled Node server (and its child tree) synchronously
            // right before the installer is launched so old handles under
            // `$INSTDIR\resources` are gone before NSIS clears/writes files.
            let exit_app = app.clone();
            builder = builder.on_before_exit(move || {
                cleanup_before_update_exit(&exit_app);
            });
        }

        let updater = builder.build().map_err(|error| {
            UpdateFailure::new(failure_kind(&error), error.to_string())
                .with_hosts(attempted.clone())
        })?;

        match updater.check().await {
            Ok(Some(update)) => {
                let observed = probe.lock().ok().and_then(|probe| probe.clone());
                let newer = observed.as_ref().map(|probe| probe.newer).unwrap_or(true);
                if !newer {
                    return Ok(ManifestOutcome {
                        latest_version: Some(update.version.clone()),
                        update: None,
                        source_host: Some(host),
                    });
                }
                // A manifest is not signed, so a check may not announce a
                // release whose asset this build would refuse to fetch: the
                // same `canonical_asset_error` gate runs here, before anything
                // is shown as installable. A bad manifest is a dead candidate;
                // another configured source may still answer.
                if let Some(reason) = canonical_asset_error(&update.download_url, &update.version) {
                    rejected = Some((reason, update.version.clone()));
                    continue;
                }
                return Ok(ManifestOutcome {
                    latest_version: Some(update.version.clone()),
                    update: Some(update),
                    source_host: Some(host),
                });
            }
            Ok(None) => {
                // No release was parsed: the endpoint answered `204`. Only the
                // trusted github.com endpoint may mean "you are up to date"; a
                // mirror or the relay saying nothing is a dead candidate.
                if silence_is_authoritative(&url) {
                    return Ok(ManifestOutcome {
                        update: None,
                        latest_version: None,
                        source_host: Some(host),
                    });
                }
                continue;
            }
            Err(error) => {
                // A manifest that parsed but has no entry for this platform:
                // the version is still known, so an older release is simply
                // not an update.
                let observed = probe.lock().ok().and_then(|probe| probe.clone());
                if let Some(observed) = observed {
                    if !observed.newer {
                        return Ok(ManifestOutcome {
                            update: None,
                            latest_version: Some(observed.version),
                            source_host: Some(host),
                        });
                    }
                    return Err(
                        UpdateFailure::new(failure_kind(&error), error.to_string())
                            .with_hosts(attempted),
                    );
                }
                if !is_retryable_failure(&error) {
                    return Err(update_failure(route, &error, attempted, None));
                }
                last_error = Some(error);
            }
        }
    }

    match last_error {
        Some(error) => {
            // `check` reports a non-2xx answer as "no release manifest", so ask
            // the relay once more what it actually said before blaming the
            // network or the key. Only the relay route classifies an answer
            // that way (see `is_auth_rejection`).
            let status = if is_relay_route(route) {
                probe_relay_status(relay, credential, deadline).await
            } else {
                None
            };
            Err(update_failure(route, &error, attempted, status))
        }
        None => {
            if let Some((reason, version)) = rejected {
                // A readable manifest named an asset this build refuses; that
                // is a manifest verdict, not an empty source list and not a
                // network problem.
                return Err(UpdateFailure::new(
                    "manifest",
                    format!("{reason} (announced version {version})"),
                )
                .with_hosts(attempted));
            }
            // Every endpoint answered a non-success status, and the plugin
            // keeps no error for those: that is "the metadata could not be
            // read", not "no source was configured" (the empty list returned
            // earlier) and not a network outage.
            let status = if is_relay_route(route) {
                probe_relay_status(relay, credential, deadline).await
            } else {
                None
            };
            if is_auth_rejection(route, status) {
                return Err(update_failure(
                    route,
                    &UpdaterError::ReleaseNotFound,
                    attempted,
                    status,
                ));
            }
            Err(UpdateFailure::new(
                "manifest",
                "No update source returned a release manifest.",
            )
            .with_hosts(attempted))
        }
    }
}

/// One request to learn the status a failed relay check answered with.
///
/// Never used to read a manifest: this only distinguishes "the relay refused
/// the key" from "the metadata could not be read". A transport error here is
/// `None`, and the original failure keeps its own wording.
async fn probe_relay_status(
    relay: Option<&UpdateProxy>,
    credential: Option<&UpdateCredential>,
    deadline: Instant,
) -> Option<u16> {
    let url = relay?.manifest_url();
    // Same budget as the manifest walk: the extra request may never push the
    // whole check past METADATA_DEADLINE.
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return None;
    }
    let client = crate::update_http::client_builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(remaining.min(Duration::from_secs(10)))
        .build()
        .ok()?;
    let mut request = client
        .get(url)
        .header(reqwest::header::ACCEPT, "application/json");
    if let Some(credential) = credential {
        request = request.header(
            reqwest::header::AUTHORIZATION,
            format!("Bearer {}", credential.api_key),
        );
    }
    let response = request.send().await.ok()?;
    Some(response.status().as_u16())
}

/// Result of a native update check: display state only.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckOutcome {
    /// `available` or `upToDate`.
    status: &'static str,
    current_version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    latest_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_host: Option<String>,
}

/// Read the saved LW key from the bundled server, for the relay route only.
///
/// Other routes never authenticate, so they never ask: the key cannot leak into
/// a github.com or mirror request even if the channel is broken.
async fn relay_credential(
    route: &UpdateRoute,
    relay: Option<&UpdateProxy>,
    channel: &DesktopUpdateChannel,
) -> Result<Option<UpdateCredential>, UpdateFailure> {
    if !is_relay_route(route) {
        return Ok(None);
    }
    let Some(server) = channel.server() else {
        return Err(UpdateFailure::new(
            "credentials",
            "The local service address is unknown, so the LW update relay is unavailable.",
        ));
    };
    let credential =
        update_proxy::fetch_credential(&server, channel.desktop_token(), channel.internal_token())
            .await
            .map_err(|error| UpdateFailure::new("credentials", error.message()))?;
    // The server states which service the key belongs to; a key for another
    // origin is never attached to this build's relay.
    let Some(relay) = relay else {
        return Err(UpdateFailure::new(
            "credentials",
            "This build has no LW update relay configured.",
        ));
    };
    if !relay.owns_credential(&credential) {
        return Err(UpdateFailure::new(
            "credentials",
            "The saved LW key belongs to another service, so the LW update relay is unavailable.",
        ));
    }
    Ok(Some(credential))
}

/// Check for an update over the selected route without downloading anything.
///
/// Returns display state only — a version and where it was read from. It never
/// returns a download URL, a credential or an installable object.
#[tauri::command]
pub async fn check_available_update<R: Runtime>(
    app: AppHandle<R>,
    channel: tauri::State<'_, DesktopUpdateChannel>,
    source: Option<String>,
) -> Result<CheckOutcome, UpdateFailure> {
    if UPDATER_PUBLIC_KEY.map(str::trim).is_none_or(str::is_empty) {
        return Err(UpdateFailure::new(
            "unavailable",
            "This build has no updater key, so it cannot check for updates.",
        ));
    }
    let relay = update_proxy::configured();
    let route = parse_update_route(
        source.as_deref(),
        &configured_mirrors(),
        relay.is_some(),
    )
    .map_err(|message| UpdateFailure::new("source", message))?;

    let credential = relay_credential(&route, relay.as_ref(), &channel).await?;
    let outcome = find_update(&app, &route, relay.as_ref(), credential.as_ref()).await?;

    Ok(CheckOutcome {
        status: if outcome.update.is_some() {
            "available"
        } else {
            "upToDate"
        },
        current_version: app.package_info().version.to_string(),
        latest_version: outcome.latest_version,
        source_host: outcome.source_host,
    })
}

/// Check, download (over the route's sources) and install the signed update.
///
/// Returns `installed: false` when the app is already up to date. `source` is
/// the webview's route id: `None` means the automatic route, and an id this
/// build does not know is rejected before anything is fetched.
#[tauri::command]
pub async fn install_available_update<R: Runtime>(
    app: AppHandle<R>,
    channel: tauri::State<'_, DesktopUpdateChannel>,
    source: Option<String>,
) -> Result<InstallOutcome, UpdateFailure> {
    if UPDATER_PUBLIC_KEY.map(str::trim).is_none_or(str::is_empty) {
        return Err(UpdateFailure::new(
            "unavailable",
            "This build has no updater key, so it cannot install updates.",
        ));
    }

    // Resolve the route against this build's own whitelist before anything
    // else: an id nobody configured is a caller error, never a silent switch
    // to another route.
    let relay = update_proxy::configured();
    let route = parse_update_route(
        source.as_deref(),
        &configured_mirrors(),
        relay.is_some(),
    )
    .map_err(|message| UpdateFailure::new("source", message))?;

    // One install at a time: the renderer also guards its button, but the
    // authoritative bound belongs here, where the installer actually runs.
    if INSTALLING.swap(true, Ordering::SeqCst) {
        return Err(UpdateFailure::new(
            "busy",
            "An update is already being installed.",
        ));
    }

    let result = run_install(&app, &route, relay.as_ref(), &channel).await;
    INSTALLING.store(false, Ordering::SeqCst);
    result
}

/// Stop the bundled Node server (and its child process tree) before the
/// Windows updater launches the NSIS installer and calls `std::process::exit(0)`.
/// The hook runs BEFORE ShellExecuteW, which can fail and return without exit.
/// Keep recovery permitted under the install pause, and do not call Tauri's
/// destructive cleanup_before_exit here (it clears tray/resources and hides
/// Windows windows even if installer launch fails). Success exits immediately;
/// the OS releases this process's native resources then.
#[cfg(any(windows, test))]
fn cleanup_before_update_exit<R: Runtime>(app: &AppHandle<R>) {
    if let Some(server) = app.try_state::<crate::shell::DesktopServer>() {
        server.stop_for_update();
    }
}

fn install_with_recovery_pause<R: Runtime, E>(
    app: &AppHandle<R>,
    install: impl FnOnce() -> Result<(), E>,
) -> Result<(), E> {
    let server = app.try_state::<crate::shell::DesktopServer>();
    let recovery_pause = server.as_ref().map(|server| server.pause_recovery());
    install()?;
    if let Some(pause) = recovery_pause { pause.commit(); }
    Ok(())
}

async fn run_install<R: Runtime>(
    app: &AppHandle<R>,
    route: &UpdateRoute,
    relay: Option<&UpdateProxy>,
    channel: &DesktopUpdateChannel,
) -> Result<InstallOutcome, UpdateFailure> {
    // The saved key is read again here, not taken from the check the page ran
    // before: an install re-reads the configuration it is about to depend on.
    // It stays alive for the whole run — the download needs it — and is simply
    // dropped when this function returns (no claim of wiping memory we cannot
    // make from a `String`).
    let credential = relay_credential(route, relay, channel).await?;
    let outcome = find_update(app, route, relay, credential.as_ref()).await?;
    let Some(update) = outcome.update else {
        return Ok(InstallOutcome {
            installed: false,
            target_version: None,
            source_host: None,
        });
    };

    let (bytes, source_host) = download_with_fallback(app, &update, route, relay, credential.as_ref())
        .await
        .map_err(|(error, attempted)| {
            update_failure(route, &error, attempted, None)
        })?;

    emit_progress(
        app,
        "installing",
        &source_host,
        bytes.len() as u64,
        None,
        Some(&update.version),
    );

    // The bytes are verified at this point. Installation is local: on Windows
    // the installer takes over and the process exits, elsewhere the caller
    // relaunches. Serialize with recovery before any payload is replaced. On
    // failure the pause drops; on success it stays until desktop relaunch.
    install_with_recovery_pause(app, || update.install(&bytes))
        .map_err(|error| UpdateFailure::new("install", error.to_string()))?;

    Ok(InstallOutcome {
        installed: true,
        target_version: Some(update.version.clone()),
        source_host: Some(source_host),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(raw: &str) -> Url {
        Url::parse(raw).expect("test url")
    }

    #[test]
    fn one_mirror_origin_is_a_host_and_optional_port() {
        for host in [
            "gh-proxy.com",
            "ghproxy.cn",
            "mirror.example.org:8443",
            "a-b.c-d.example",
        ] {
            assert!(is_valid_mirror_host(host), "{host} should be accepted");
        }
        // This list is mirrored in lib/update-mirrors.test.mjs and
        // scripts/distro-build.test.mjs: a value rejected by one side must be
        // rejected by all three.
        for host in [
            "",
            "localhost",
            "gh-proxy.com/",
            "https://gh-proxy.com",
            "gh-proxy.com/https://github.com",
            "user:pass@gh-proxy.com",
            "-bad.example.com",
            "bad-.example.com",
            "bad..example.com",
            "gh-proxy.com:abc",
            "gh-proxy.com:123456",
            "gh-proxy.com:0",
            "gh-proxy.com:65536",
            "with space.example.com",
        ] {
            assert!(!is_valid_mirror_host(host), "{host} should be rejected");
        }
    }

    #[test]
    fn mirrors_are_split_normalized_deduplicated_and_bounded() {
        assert_eq!(parse_mirrors(None), Vec::<String>::new());
        assert_eq!(parse_mirrors(Some("")), Vec::<String>::new());
        assert_eq!(
            parse_mirrors(Some(" Gh-Proxy.com , ghproxy.cn ,, https://nope")),
            vec!["gh-proxy.com", "ghproxy.cn"]
        );
        assert_eq!(
            parse_mirrors(Some("a.com,b.com,a.com,c.com")),
            vec!["a.com", "b.com", "c.com"]
        );
        assert_eq!(
            parse_mirrors(Some("a.com,b.com,c.com,d.com")),
            vec!["a.com", "b.com", "c.com"]
        );
    }

    #[test]
    fn only_the_announced_release_asset_may_be_downloaded() {
        let version = "0.7.801";
        let good = url(
            "https://github.com/hao3039032/pi-agent-desktop/releases/download/v0.7.801/Pi.Agent_0.7.801_aarch64.dmg",
        );
        assert_eq!(canonical_asset_error(&good, version), None);
        assert_eq!(
            mirror_asset_url(&good, "gh-proxy.com").unwrap().as_str(),
            format!("https://gh-proxy.com/{good}")
        );

        // Shapes that can never be proxied at all: no mirror is ever asked.
        for (raw, reason) in [
            (
                "http://github.com/hao3039032/pi-agent-desktop/releases/download/v0.7.801/a.dmg",
                "not https",
            ),
            (
                "https://evil.example/hao3039032/pi-agent-desktop/releases/download/v0.7.801/a.dmg",
                "not on github.com",
            ),
            (
                "https://github.com:8443/hao3039032/pi-agent-desktop/releases/download/v0.7.801/a.dmg",
                "non-default port",
            ),
            (
                "https://user:pw@github.com/hao3039032/pi-agent-desktop/releases/download/v0.7.801/a.dmg",
                "credentials",
            ),
            (
                "https://github.com/hao3039032/pi-agent-desktop/releases/download/v0.7.801/a.dmg?x=1",
                "a query",
            ),
            (
                "https://github.com/hao3039032/pi-agent-desktop/releases/download/v0.7.801/a.dmg#x",
                "a query",
            ),
            (
                "https://github.com/hao3039032/pi-agent-desktop/releases/download/v0.7.801/a%2Fb.dmg",
                "encoded path separator",
            ),
        ] {
            let asset = url(raw);
            let message = canonical_asset_error(&asset, version).expect("rejected");
            assert!(message.contains(reason), "{raw}: {message}");
            assert!(mirror_asset_url(&asset, "gh-proxy.com").is_none(), "{raw}");
        }

        // Shapes that are structurally a release asset but belong to another
        // repository or tag. The guard rejects them before any request is made,
        // so no candidate list (and no mirror URL) is ever built from them.
        for raw in [
            "https://github.com/other/repo/releases/download/v0.7.801/a.dmg",
            "https://github.com/hao3039032/pi-agent-desktop/releases/download/v0.6.0/a.dmg",
            "https://github.com/hao3039032/pi-agent-desktop/releases/latest/download/a.dmg",
            "https://github.com/hao3039032/pi-agent-desktop/releases/download/v0.7.801/../a.dmg",
        ] {
            let asset = url(raw);
            let message = canonical_asset_error(&asset, version).expect("rejected");
            assert!(message.contains("not this repository"), "{raw}: {message}");
        }
    }

    #[test]
    fn signature_failures_are_not_transport_failures() {
        for error in [
            UpdaterError::Network("Download request failed with status: 404".into()),
            UpdaterError::Io(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "timed out",
            )),
        ] {
            assert!(is_retryable_failure(&error));
        }

        for error in [
            UpdaterError::SignatureUtf8("bad".into()),
            UpdaterError::SignedVersionMismatch {
                signed: "1.0.0".into(),
                announced: "9.9.9".into(),
            },
            UpdaterError::MissingSignedVersion,
            UpdaterError::TargetNotFound("darwin-aarch64".into()),
            UpdaterError::TargetsNotFound(vec!["darwin-aarch64".into()]),
        ] {
            assert!(!is_retryable_failure(&error), "{error}");
        }

        assert_eq!(
            failure_kind(&UpdaterError::MissingSignedVersion),
            "signature"
        );
        assert_eq!(
            failure_kind(&UpdaterError::ReleaseNotFound),
            "manifest",
            "a manifest that could not be read is not an install failure"
        );
        assert_eq!(failure_kind(&UpdaterError::EmptyEndpoints), "unavailable");
    }

    #[test]
    fn progress_counters_are_shared_with_the_finish_callback() {
        let counters = Counters::default();
        assert_eq!(counters.snapshot(), (0, None));
        counters.add(10, Some(100));
        counters.add(5, None);
        // The last `snapshot` is what the finish callback reports: it must see
        // the bytes the chunk callback added, not a stale zero.
        assert_eq!(counters.snapshot(), (15, Some(100)));
        counters.add(1, Some(200));
        assert_eq!(counters.snapshot(), (16, Some(200)));
    }

    fn transport_error() -> UpdaterError {
        UpdaterError::Network("transport".into())
    }

    fn signature_error() -> UpdaterError {
        UpdaterError::SignatureUtf8("bad signature".into())
    }

    #[tokio::test]
    async fn a_transport_failure_falls_through_to_the_next_source() {
        let sources = vec![
            (
                url("https://github.com/o/r/releases/download/v1/a"),
                "github.com".to_string(),
            ),
            (
                url("https://m1.example/https://github.com/o/r/releases/download/v1/a"),
                "m1.example".to_string(),
            ),
            (
                url("https://m2.example/https://github.com/o/r/releases/download/v1/a"),
                "m2.example".to_string(),
            ),
        ];
        let mut seen = Vec::new();
        let outcome: Sources<&'static str, UpdaterError> = try_sources(sources, |_url, host| {
            seen.push(host.clone());
            Box::pin(async move {
                if host == "m1.example" {
                    Ok("bytes")
                } else {
                    Err(transport_error())
                }
            })
        })
        .await;

        match outcome {
            Sources::Reached(value, host) => {
                assert_eq!(value, "bytes");
                assert_eq!(host, "m1.example");
            }
            Sources::Exhausted(..) => panic!("the second source should have been reached"),
        }
        // The third mirror is never contacted once one succeeds.
        assert_eq!(seen, vec!["github.com", "m1.example"]);
    }

    #[tokio::test]
    async fn a_signature_failure_stops_immediately_without_another_source() {
        let sources = vec![
            (
                url("https://github.com/o/r/releases/download/v1/a"),
                "github.com".to_string(),
            ),
            (
                url("https://m1.example/https://github.com/o/r/releases/download/v1/a"),
                "m1.example".to_string(),
            ),
        ];
        let mut seen = Vec::new();
        let outcome: Sources<Vec<u8>, UpdaterError> = try_sources(sources, |_url, host| {
            seen.push(host.clone());
            Box::pin(async move { Err::<Vec<u8>, _>(signature_error()) })
        })
        .await;

        match outcome {
            Sources::Exhausted(Some(error), attempted) => {
                assert_eq!(failure_kind(&error), "signature");
                assert_eq!(attempted, vec!["github.com"]);
            }
            _ => panic!("a signature verdict must end the run"),
        }
        assert_eq!(
            seen,
            vec!["github.com"],
            "no mirror may be tried after a verdict"
        );
    }

    #[tokio::test]
    async fn every_source_failing_reports_all_hosts() {
        let sources = vec![
            (
                url("https://github.com/o/r/releases/download/v1/a"),
                "github.com".to_string(),
            ),
            (url("https://m1.example/x"), "m1.example".to_string()),
        ];
        let outcome: Sources<Vec<u8>, UpdaterError> = try_sources(sources, |_url, _host| {
            Box::pin(async move { Err::<Vec<u8>, _>(transport_error()) })
        })
        .await;

        match outcome {
            Sources::Exhausted(Some(error), attempted) => {
                assert_eq!(failure_kind(&error), "transport");
                assert_eq!(attempted, vec!["github.com", "m1.example"]);
            }
            _ => panic!("expected every source to fail"),
        }
    }

    #[test]
    fn only_the_trusted_github_endpoint_can_say_there_is_no_update() {
        // A `204 No Content` from the canonical endpoint means "up to date";
        // from a mirror or the relay it is a dead candidate, otherwise one
        // broken accelerator could hide a real release.
        assert!(silence_is_authoritative(&url(
            "https://github.com/hao3039032/pi-agent-desktop/releases/latest/download/latest.json"
        )));
        assert!(!silence_is_authoritative(&url(
            "https://gh-proxy.com/https://github.com/hao3039032/pi-agent-desktop/releases/latest/download/latest.json"
        )));
        assert!(!silence_is_authoritative(&url(
            "https://ai-new-api.91prize.com/pi-agent-desktop/latest/download/latest.json"
        )));
    }

    #[test]
    fn a_download_failure_carries_the_status_it_answered_with() {
        // `Update::download` folds a non-2xx answer into this wording;
        // recovering the status is what keeps a refused key from being
        // reported as a network outage. Anything else is not a status.
        assert_eq!(
            network_status("Download request failed with status: 401"),
            Some(401)
        );
        assert_eq!(
            network_status("Download request failed with status: 403"),
            Some(403)
        );
        assert_eq!(network_status("error sending request for url"), None);
        assert_eq!(network_status("status: oops"), None);
    }

    #[test]
    fn only_the_relay_route_reads_a_401_or_403_as_a_refused_key() {
        for status in [Some(401), Some(403)] {
            assert!(is_auth_rejection(&UpdateRoute::Lw, status));
            // github.com and the public mirrors answer 403 for rate limits and
            // blocks; that says nothing about the user's key.
            assert!(!is_auth_rejection(&UpdateRoute::Auto, status));
            assert!(!is_auth_rejection(&UpdateRoute::Direct, status));
            assert!(!is_auth_rejection(
                &UpdateRoute::Mirror("gh-proxy.com".into()),
                status
            ));
        }
        assert!(!is_auth_rejection(&UpdateRoute::Lw, Some(404)));
        assert!(!is_auth_rejection(&UpdateRoute::Lw, None));
    }

    #[test]
    fn a_refused_key_is_never_reported_as_a_network_or_manifest_problem() {
        let failure = update_failure(
            &UpdateRoute::Lw,
            &UpdaterError::Network("Download request failed with status: 401".into()),
            vec!["ai-new-api.91prize.com".into()],
            None,
        );
        assert_eq!(failure.kind, "auth");
        assert!(failure.message.contains("401"), "{}", failure.message);
        assert!(!failure.message.to_lowercase().contains("network"));

        // The same answer on the canonical route keeps its old classification:
        // there it is not an authentication verdict about a saved key.
        let failure = update_failure(
            &UpdateRoute::Direct,
            &UpdaterError::Network("Download request failed with status: 403".into()),
            vec!["github.com".into()],
            None,
        );
        assert_eq!(failure.kind, "transport");

        // A relay that answered 204 (no manifest) is a manifest problem, not an
        // "up to date" verdict, and not an outage either.
        let failure = update_failure(
            &UpdateRoute::Lw,
            &UpdaterError::ReleaseNotFound,
            vec!["ai-new-api.91prize.com".into()],
            Some(204),
        );
        assert_eq!(failure.kind, "manifest");
    }

    fn route_mirrors() -> Vec<String> {
        vec!["gh-proxy.com".to_string(), "ghproxy.cn".to_string()]
    }

    fn configured_endpoints_fixture() -> Vec<(Url, String)> {
        vec![
            (
                url("https://github.com/o/r/releases/latest/download/latest.json"),
                "github.com".to_string(),
            ),
            (
                url("https://gh-proxy.com/https://github.com/o/r/releases/latest/download/latest.json"),
                "gh-proxy.com".to_string(),
            ),
            (
                url("https://ghproxy.cn/https://github.com/o/r/releases/latest/download/latest.json"),
                "ghproxy.cn".to_string(),
            ),
        ]
    }

    #[test]
    fn route_ids_resolve_against_the_compiled_whitelist_only() {
        let mirrors = route_mirrors();
        assert_eq!(
            parse_update_route(None, &mirrors, false),
            Ok(UpdateRoute::Auto),
            "a page that sends nothing keeps the automatic route"
        );
        assert_eq!(parse_update_route(Some("auto"), &mirrors, false), Ok(UpdateRoute::Auto));
        assert_eq!(parse_update_route(Some("direct"), &mirrors, false), Ok(UpdateRoute::Direct));
        assert_eq!(
            parse_update_route(Some("mirror:GH-PROXY.COM"), &mirrors, false),
            Ok(UpdateRoute::Mirror("gh-proxy.com".to_string()))
        );

        for id in [
            "",
            "https://evil.example/x",
            "mirror:evil.example",
            "mirror:gh-proxy.com/https://github.com",
            "mirror:",
            "github.com",
        ] {
            assert!(
                parse_update_route(Some(id), &mirrors, false).is_err(),
                "{id} must be rejected, not silently rerouted"
            );
        }
        // A mirror removed from a newer build invalidates the saved id.
        assert!(parse_update_route(Some("mirror:old.example"), &[], false).is_err());
    }

    #[test]
    fn a_manual_mirror_route_uses_only_that_mirror_for_the_manifest() {
        let route = UpdateRoute::Mirror("ghproxy.cn".to_string());
        let planned = plan_manifest_endpoints(&route, &configured_endpoints_fixture(), None);
        assert_eq!(planned.len(), 1, "no direct attempt may precede the chosen mirror");
        assert_eq!(planned[0].1, "ghproxy.cn");
        assert_eq!(
            planned[0].0.as_str(),
            "https://ghproxy.cn/https://github.com/o/r/releases/latest/download/latest.json"
        );
        // A mirror endpoint is never the canonical one, so `try_checks` cannot
        // read its "no update" answer as authoritative.
        assert_ne!(planned[0].0.host_str(), Some("github.com"));
    }

    #[test]
    fn a_direct_route_uses_only_the_canonical_manifest_endpoint() {
        let planned = plan_manifest_endpoints(&UpdateRoute::Direct, &configured_endpoints_fixture(), None);
        assert_eq!(planned.len(), 1);
        assert_eq!(planned[0].1, "github.com");
        assert_eq!(
            planned[0].0.as_str(),
            "https://github.com/o/r/releases/latest/download/latest.json"
        );
    }

    #[test]
    fn manual_routes_refuse_a_missing_canonical_manifest() {
        let configured = vec![(
            url("https://ghproxy.cn/https://github.com/o/r/releases/latest/download/latest.json"),
            "ghproxy.cn".to_string(),
        )];
        assert!(plan_manifest_endpoints(&UpdateRoute::Direct, &configured, None).is_empty());
        assert!(plan_manifest_endpoints(&UpdateRoute::Mirror("ghproxy.cn".into()), &configured, None).is_empty());
    }

    #[test]
    fn the_automatic_route_keeps_the_previous_endpoint_list() {
        let configured = configured_endpoints_fixture();
        let planned = plan_manifest_endpoints(&UpdateRoute::Auto, &configured, None);
        assert_eq!(planned, configured);
    }

    #[test]
    fn a_manual_route_downloads_from_exactly_one_source() {
        let asset = url(
            "https://github.com/hao3039032/pi-agent-desktop/releases/download/v0.7.801/Pi.Agent_0.7.801_aarch64.dmg",
        );
        let mirrors = route_mirrors();

        let mirror = plan_download_sources(
            &UpdateRoute::Mirror("gh-proxy.com".to_string()),
            &asset,
            &mirrors,
            None,
        );
        assert_eq!(mirror.len(), 1);
        assert_eq!(mirror[0].1, "gh-proxy.com");
        assert_eq!(
            mirror[0].0.as_str(),
            format!("https://gh-proxy.com/{asset}")
        );

        let direct = plan_download_sources(&UpdateRoute::Direct, &asset, &mirrors, None);
        assert_eq!(direct.len(), 1);
        assert_eq!(direct[0].1, "github.com");
        assert_eq!(direct[0].0, asset);
    }

    #[test]
    fn the_automatic_route_downloads_direct_first_then_every_mirror() {
        let asset = url(
            "https://github.com/hao3039032/pi-agent-desktop/releases/download/v0.7.801/Pi.Agent_0.7.801_aarch64.dmg",
        );
        let sources = plan_download_sources(&UpdateRoute::Auto, &asset, &route_mirrors(), None);
        let hosts: Vec<&str> = sources.iter().map(|(_, host)| host.as_str()).collect();
        assert_eq!(hosts, vec!["github.com", "gh-proxy.com", "ghproxy.cn"]);
    }

    #[test]
    fn a_mirror_host_with_a_port_keeps_its_port_in_the_reported_source() {
        let asset = url("https://github.com/o/r/releases/download/v1/a.dmg");
        let sources = plan_download_sources(
            &UpdateRoute::Mirror("mirror.example.org:8443".to_string()),
            &asset,
            &["mirror.example.org:8443".to_string()],
            None,
        );
        assert_eq!(sources.len(), 1);
        assert_eq!(sources[0].1, "mirror.example.org:8443");
    }

    #[test]
    fn update_source_choices_come_from_the_whitelist_and_start_with_auto() {
        let none = update_source_choices(&[], None, None);
        assert_eq!(
            none.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(),
            vec!["auto", "direct"],
            "a build without mirrors still offers auto and direct"
        );

        let with_mirrors = update_source_choices(&route_mirrors(), None, None);
        assert_eq!(
            with_mirrors.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(),
            vec!["auto", "direct", "mirror:gh-proxy.com", "mirror:ghproxy.cn"]
        );
        assert_eq!(with_mirrors[2].kind, "mirror");
        assert_eq!(with_mirrors[2].host.as_deref(), Some("gh-proxy.com"));
        assert_eq!(with_mirrors[0].host, None);

        // Every offered id parses back to the route it names.
        for choice in &with_mirrors {
            assert!(parse_update_route(Some(&choice.id), &route_mirrors(), false).is_ok());
        }
    }

    #[test]
    fn the_relay_is_a_route_only_when_this_build_and_launch_can_run_it() {
        let relay = UpdateProxy::parse("https://ai-new-api.91prize.com/pi-agent-desktop");
        let channel = DesktopUpdateChannel::new("d".repeat(48), "e".repeat(64));
        channel.set_server(&url("http://127.0.0.1:38471"));

        let choices = update_source_choices(&route_mirrors(), relay.as_ref(), Some(&channel));
        let lw = choices.last().expect("lw entry");
        assert_eq!(lw.id, LW_ROUTE_ID);
        assert_eq!(lw.kind, "lw");
        assert_eq!(lw.host, None, "the relay origin is the shell's, not the page's");
        assert!(lw.available);
        // A build without the compiled-in relay does not offer the route at all.
        assert!(!update_source_choices(&route_mirrors(), None, Some(&channel))
            .iter()
            .any(|choice| choice.id == LW_ROUTE_ID));
        // `lw` is then an unknown id, not a silent downgrade to automatic.
        assert!(parse_update_route(Some(LW_ROUTE_ID), &route_mirrors(), false).is_err());
        assert_eq!(
            parse_update_route(Some(LW_ROUTE_ID), &route_mirrors(), true),
            Ok(UpdateRoute::Lw)
        );

        // Without the local channel the entry is still offered (the saved
        // choice stays) but says it cannot run in this launch.
        let offline = update_source_choices(&[], relay.as_ref(), None);
        assert_eq!(offline.last().map(|choice| choice.available), Some(false));
        assert!(!relay_channel_ready(Some(&DesktopUpdateChannel::new(
            "d".repeat(48),
            "e".repeat(64),
        ))));
    }

    #[test]
    fn the_relay_route_plans_only_relay_urls() {
        let relay = UpdateProxy::parse("https://ai-new-api.91prize.com/pi-agent-desktop");
        let planned = plan_manifest_endpoints(
            &UpdateRoute::Lw,
            &configured_endpoints_fixture(),
            relay.as_ref(),
        );
        assert_eq!(planned.len(), 1, "no direct attempt may precede the relay");
        assert_eq!(
            planned[0].0.as_str(),
            "https://ai-new-api.91prize.com/pi-agent-desktop/latest/download/latest.json"
        );
        assert_eq!(planned[0].1, "ai-new-api.91prize.com");

        let asset = url(
            "https://github.com/hao3039032/pi-agent-desktop/releases/download/v0.8.707/Pi.Agent_0.8.707_aarch64.dmg",
        );
        let sources = plan_download_sources(&UpdateRoute::Lw, &asset, &route_mirrors(), relay.as_ref());
        assert_eq!(sources.len(), 1);
        assert_eq!(
            sources[0].0.as_str(),
            "https://ai-new-api.91prize.com/pi-agent-desktop/download/v0.8.707/Pi.Agent_0.8.707_aarch64.dmg"
        );
        // The automatic route never borrows the relay (and so never the key).
        assert!(!plan_manifest_endpoints(&UpdateRoute::Auto, &configured_endpoints_fixture(), relay.as_ref())
            .iter()
            .any(|(url, _)| url.host_str() == Some("ai-new-api.91prize.com")));
    }
}

#[cfg(test)]
mod install_behavior_tests {
    //! End-to-end checks of the manifest/download path, against a loopback HTTP
    //! server and a mock Tauri app.
    //!
    //! These drive the real plugin (`Updater::check`), the real request the
    //! shell builds for a source and the real minisign refusal. They exist
    //! because the source-level rules alone cannot show that an install sends
    //! the credential it just read: a regression that cleared the key before
    //! the download produced `Authorization: Bearer ` while every unit test
    //! still passed.

    use super::*;
    use std::collections::HashMap;
    use std::io::{BufRead, BufReader, Write};
    use std::net::{SocketAddr, TcpListener, TcpStream};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::thread::JoinHandle;
    use std::time::Duration;

    /// One recorded request: enough to see what the shell actually sent.
    struct Recorded {
        method: String,
        path: String,
        headers: HashMap<String, String>,
    }

    impl Recorded {
        fn header(&self, name: &str) -> Option<&str> {
            self.headers.get(name).map(String::as_str)
        }
    }

    type Responder = Arc<dyn Fn(&Recorded) -> (u16, Vec<u8>) + Send + Sync>;

    struct Fixture {
        address: SocketAddr,
        records: Arc<Mutex<Vec<Recorded>>>,
        stop: Arc<AtomicBool>,
        thread: Option<JoinHandle<()>>,
    }

    impl Fixture {
        fn start(responder: Responder) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind fixture server");
            let address = listener.local_addr().expect("fixture address");
            listener.set_nonblocking(true).expect("nonblocking");
            let records = Arc::new(Mutex::new(Vec::new()));
            let stop = Arc::new(AtomicBool::new(false));
            let thread = {
                let records = Arc::clone(&records);
                let stop = Arc::clone(&stop);
                std::thread::spawn(move || {
                    while !stop.load(Ordering::SeqCst) {
                        match listener.accept() {
                            Ok((stream, _)) => serve(stream, &responder, &records),
                            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                                std::thread::sleep(Duration::from_millis(5));
                            }
                            Err(_) => break,
                        }
                    }
                })
            };
            Self { address, records, stop, thread: Some(thread) }
        }

        fn base(&self) -> String {
            format!("http://127.0.0.1:{}", self.address.port())
        }

        fn requests(&self) -> Vec<Recorded> {
            self.records.lock().expect("records").iter().map(|r| Recorded {
                method: r.method.clone(),
                path: r.path.clone(),
                headers: r.headers.clone(),
            }).collect()
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
            let _ = TcpStream::connect(self.address);
            if let Some(thread) = self.thread.take() {
                let _ = thread.join();
            }
        }
    }

    fn serve(mut stream: TcpStream, responder: &Responder, records: &Mutex<Vec<Recorded>>) {
        stream.set_read_timeout(Some(Duration::from_secs(5))).ok();
        let mut reader = BufReader::new(stream.try_clone().expect("clone stream"));
        let mut line = String::new();
        if reader.read_line(&mut line).is_err() || line.is_empty() {
            return;
        }
        let mut parts = line.split_whitespace();
        let method = parts.next().unwrap_or_default().to_string();
        let path = parts.next().unwrap_or_default().to_string();
        let mut headers = HashMap::new();
        loop {
            let mut header = String::new();
            if reader.read_line(&mut header).is_err() {
                return;
            }
            let trimmed = header.trim_end_matches(['\r', '\n']);
            if trimmed.is_empty() {
                break;
            }
            if let Some((name, value)) = trimmed.split_once(':') {
                headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string());
            }
        }
        let recorded = Recorded { method, path, headers };
        let (status, body) = responder(&recorded);
        records.lock().expect("records").push(recorded);
        let reason = if status == 204 { "No Content" } else { "OK" };
        let response = format!(
            "HTTP/1.1 {status} {reason}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
            body.len()
        );
        stream.write_all(response.as_bytes()).ok();
        stream.write_all(&body).ok();
        stream.flush().ok();
    }

    /// Each path must work as the first HTTP client in a fresh process.
    /// Other updater tests call Updater::check(), which installs a global TLS
    /// provider and would otherwise hide the Settings cold-start crash.
    #[test]
    fn cold_update_clients_initialize_tls_before_the_plugin() {
        const CHILD: &str = "PI_TEST_COLD_UPDATE_CLIENT";
        const TEST: &str = "update_install::install_behavior_tests::cold_update_clients_initialize_tls_before_the_plugin";
        let Ok(mode) = std::env::var(CHILD) else {
            for mode in ["credential", "probe"] {
                let output = std::process::Command::new(std::env::current_exe().unwrap())
                    .args(["--exact", TEST, "--nocapture"])
                    .env(CHILD, mode)
                    .output()
                    .expect("start isolated TLS test");
                assert!(output.status.success(), "{mode}: {}\n{}",
                    String::from_utf8_lossy(&output.stdout),
                    String::from_utf8_lossy(&output.stderr));
            }
            return;
        };
        assert!(rustls::crypto::CryptoProvider::get_default().is_none());
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all().build().unwrap();
        runtime.block_on(async {
            if mode == "credential" {
                let server = Fixture::start(Arc::new(|_| (200, br#"{"apiKey":"test-literal-key","serviceOrigin":"https://ai-new-api.91prize.com"}"#.to_vec())));
                let credential = update_proxy::fetch_credential(
                    &Url::parse(&server.base()).unwrap(),
                    &"d".repeat(32), &"i".repeat(32),
                ).await.expect("cold credential request");
                assert_eq!(credential.api_key, "test-literal-key");
                let requests = server.requests();
                assert_eq!(requests.len(), 1);
                assert_eq!(requests[0].path, "/api/desktop/update-credentials");
                assert_eq!(requests[0].header("authorization"), None);
                assert_eq!(requests[0].header(update_proxy::DESKTOP_TOKEN_HEADER), Some("d".repeat(32).as_str()));
                assert_eq!(requests[0].header(update_proxy::UPDATE_TOKEN_HEADER), Some("i".repeat(32).as_str()));
            } else {
                assert_eq!(mode, "probe");
                let server = Fixture::start(Arc::new(|_| (403, Vec::new())));
                assert_eq!(probe_relay_status(
                    Some(&relay(&server)), None,
                    Instant::now() + Duration::from_secs(5),
                ).await, Some(403));
            }
        });
        let provider = rustls::crypto::CryptoProvider::get_default().unwrap();
        // Repeated calls must keep whichever provider is already installed.
        crate::update_http::client_builder().build().expect("second client");
        assert!(Arc::ptr_eq(provider, rustls::crypto::CryptoProvider::get_default().unwrap()));
    }

    /// A mock app with the updater plugin registered, as the shell has it.
    ///
    /// The plugin deserializes `plugins.updater` from the context, and that
    /// struct has a required `pubkey` field — an empty object fails plugin
    /// initialization, which is not a production behaviour at all. Endpoints
    /// stay empty: the shell overrides them per attempt and never reads the
    /// configured list on this path.
    fn mock_app() -> tauri::App<tauri::test::MockRuntime> {
        const PUBKEY: &str = "dGVzdA==";
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        context.config_mut().plugins.0.insert(
            "updater".into(),
            // This test-only fixture serves loopback HTTP. CI runs `cargo test
            // --release`, where the updater otherwise rejects HTTP endpoints
            // before making the request. Production config stays HTTPS-only.
            serde_json::json!({
                "pubkey": PUBKEY,
                "dangerousInsecureTransportProtocol": true,
            }),
        );
        tauri::test::mock_builder()
            .plugin(tauri_plugin_updater::Builder::new().pubkey(PUBKEY).build())
            .build(context)
            .expect("mock app")
    }

    /// `mock_context` reports version 0.1.0, so 0.1.1 is "newer" and 0.1.0 is not.
    const NEW_VERSION: &str = "0.1.1";
    const ASSET_NAME: &str = "Pi.Agent_0.1.1_x86_64.dmg";

    fn canonical_asset() -> String {
        format!("https://github.com/hao3039032/pi-agent-desktop/releases/download/v{NEW_VERSION}/{ASSET_NAME}")
    }

    fn manifest(version: &str, asset: &str) -> Vec<u8> {
        let targets = ["linux", "darwin", "windows"].iter().flat_map(|os| {
            ["x86_64", "aarch64"]
                .iter()
                .map(move |arch| format!(r#""{os}-{arch}":{{"url":"{asset}","signature":""}}"#))
        });
        format!(
            r#"{{"version":"{version}","notes":"fixture","pub_date":"2026-01-01T00:00:00Z","platforms":{{{}}}}}"#,
            targets.collect::<Vec<_>>().join(",")
        )
        .into_bytes()
    }

    fn relay(server: &Fixture) -> UpdateProxy {
        UpdateProxy::parse_loopback_for_test(&server.base()).expect("loopback relay")
    }

    fn credential(relay: &UpdateProxy, key: &str) -> UpdateCredential {
        UpdateCredential {
            api_key: key.to_string(),
            service_origin: relay.service_origin(),
        }
    }

    /// Manifest + asset bytes (the bytes never verify, so the download ends in a
    /// signature verdict right before installation would run).
    fn manifest_and_asset(version: &str, asset_url: &str) -> Responder {
        let manifest = manifest(version, asset_url);
        Arc::new(move |request: &Recorded| {
            if request.path.ends_with("latest.json") {
                (200, manifest.clone())
            } else {
                (200, b"not a signed installer".to_vec())
            }
        })
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_relay_install_downloads_with_the_same_non_empty_key_and_stops_at_the_signature() {
        const KEY: &str = "sk-lw-behavioral-key";
        let server = Fixture::start(manifest_and_asset(NEW_VERSION, &canonical_asset()));
        let relay = relay(&server);
        let credential = credential(&relay, KEY);
        let app = mock_app();

        // Install preparation reads the manifest over the relay, then downloads.
        let outcome = match find_update(app.handle(), &UpdateRoute::Lw, Some(&relay), Some(&credential)).await {
            Ok(outcome) => outcome,
            Err(failure) => panic!("the relay answers a canonical manifest: {} ({})", failure.message, failure.kind),
        };
        let update = outcome.update.expect("a newer release");
        assert_eq!(update.version, NEW_VERSION);

        // The credential is still the one the check used: the download carries
        // it (a cleared key would send `Bearer ` and the gateway would refuse).
        let downloaded = download_with_fallback(
            app.handle(),
            &update,
            &UpdateRoute::Lw,
            Some(&relay),
            Some(&credential),
        )
        .await;
        let (error, attempted) = downloaded.expect_err("unsigned bytes must never install");
        assert_eq!(failure_kind(&error), "signature", "{error}");
        // One source, named the way the progress event names it (host:port on
        // the loopback fixture).
        assert_eq!(attempted, vec![url_authority(relay.base())]);

        let requests = server.requests();
        let manifest_request = requests
            .iter()
            .find(|request| request.path.ends_with("latest.json"))
            .expect("the manifest request");
        assert_eq!(
            manifest_request.header("authorization"),
            Some(format!("Bearer {KEY}").as_str())
        );
        let asset_request = requests
            .iter()
            .find(|request| request.path == format!("/download/v{NEW_VERSION}/{ASSET_NAME}"))
            .expect("the relay-mapped asset request");
        assert_eq!(
            asset_request.header("authorization"),
            Some(format!("Bearer {KEY}").as_str()),
            "the download must send the key the install just read"
        );
        // Only the relay was asked: no github.com request is ever built for this
        // route, so the key cannot leak to the canonical endpoint.
        assert!(requests
            .iter()
            .all(|request| !request.path.contains("/hao3039032/")));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_readable_manifest_that_is_not_newer_is_up_to_date_not_a_204() {
        let current = "0.1.0";
        let server = Fixture::start(manifest_and_asset(current, &canonical_asset()));
        let relay = relay(&server);
        let credential = credential(&relay, "sk-lw-current");
        let app = mock_app();

        let outcome = match find_update(app.handle(), &UpdateRoute::Lw, Some(&relay), Some(&credential)).await {
            Ok(outcome) => outcome,
            Err(failure) => panic!("a readable manifest is not a failure: {} ({})", failure.message, failure.kind),
        };
        assert!(outcome.update.is_none(), "the current release is not an update");
        assert_eq!(outcome.latest_version.as_deref(), Some(current));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_204_from_the_relay_is_never_reported_as_up_to_date() {
        let server = Fixture::start(Arc::new(|_request: &Recorded| (204, Vec::new())));
        let relay = relay(&server);
        let credential = credential(&relay, "sk-lw-204");
        let app = mock_app();

        let failure = match find_update(app.handle(), &UpdateRoute::Lw, Some(&relay), Some(&credential)).await {
            Ok(_) => panic!("silence from the relay must not read as up to date"),
            Err(failure) => failure,
        };
        assert_eq!(failure.kind, "manifest", "{}", failure.message);
        assert!(!failure.message.to_lowercase().contains("up to date"));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_manifest_naming_a_foreign_asset_is_not_announced_as_available() {
        let foreign = format!("https://evil.example/{ASSET_NAME}");
        let server = Fixture::start(manifest_and_asset(NEW_VERSION, &foreign));
        let relay = relay(&server);
        let credential = credential(&relay, "sk-lw-foreign");
        let app = mock_app();

        let failure = match find_update(app.handle(), &UpdateRoute::Lw, Some(&relay), Some(&credential)).await {
            Ok(_) => panic!("the check must apply the installer's asset rules"),
            Err(failure) => failure,
        };
        assert_eq!(failure.kind, "manifest", "{}", failure.message);
        assert!(
            failure.message.contains("not on github.com"),
            "{}",
            failure.message
        );
        // Nothing was fetched from the announced URL.
        assert!(server
            .requests()
            .iter()
            .all(|request| request.path.ends_with("latest.json")));
    }

    #[test]
    fn only_the_relay_route_ever_builds_a_bearer_header() {
        let credential = UpdateCredential {
            api_key: "sk-lw-header".into(),
            service_origin: "https://ai-new-api.91prize.com".into(),
        };
        for route in [
            UpdateRoute::Auto,
            UpdateRoute::Direct,
            UpdateRoute::Mirror("gh-proxy.com".into()),
        ] {
            assert!(
                relay_authorization(&route, Some(&credential)).is_none(),
                "{route:?} must not carry the saved key"
            );
        }
        let header = relay_authorization(&UpdateRoute::Lw, Some(&credential)).expect("relay header");
        assert_eq!(header, "Bearer sk-lw-header");
        assert!(relay_authorization(&UpdateRoute::Lw, None).is_none());
    }

    #[cfg(feature = "custom-protocol")]
    #[test]
    fn failed_installer_handover_recovers_but_success_and_real_quit_do_not() {
        use crate::shell::{DesktopServer, RestartResult, ServerProcess};
        struct ResourceSentinel(Arc<AtomicBool>);
        impl tauri::Resource for ResourceSentinel {}
        impl Drop for ResourceSentinel {
            fn drop(&mut self) { self.0.store(true, Ordering::SeqCst); }
        }
        let app = mock_app();
        let resources_cleared = Arc::new(AtomicBool::new(false));
        app.resources_table().add(ResourceSentinel(Arc::clone(&resources_cleared)));
        let mut command = std::process::Command::new(std::env::var_os("PI_RECOVERY_TEST_NODE").unwrap_or_else(|| "node".into()));
        command.args(["-e", "setInterval(() => {}, 1000)"])
            .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
        #[cfg(unix)]
        { use std::os::unix::process::CommandExt; command.process_group(0); }
        #[cfg(windows)]
        { use std::os::windows::process::CommandExt; command.creation_flags(crate::CREATE_NO_WINDOW); }
        let child = command.spawn().unwrap();
        app.manage(DesktopServer::restartable(
            ServerProcess::detached(child),
            command,
        ));
        let server = app.state::<DesktopServer>();

        let failed = install_with_recovery_pause(app.handle(), || {
            cleanup_before_update_exit(app.handle());
            assert!(server.recovery_paused());
            assert!(!server.is_stopping());
            assert_eq!(server.restart("too-early").unwrap(), RestartResult::Paused);
            Err::<(), _>("ShellExecuteW failed after pre-exit cleanup")
        });
        assert!(failed.is_err());
        assert!(!resources_cleared.load(Ordering::SeqCst), "failed installer launch must leave Tauri UI resources intact");
        assert!(!server.recovery_paused());
        assert!(server.recovery_reason().unwrap().is_some(), "monitor must notice the absent child");
        assert_eq!(server.restart("after-failed-install").unwrap(), RestartResult::Started);

        install_with_recovery_pause(app.handle(), || {
            cleanup_before_update_exit(app.handle());
            Ok::<(), ()>(())
        }).unwrap();
        assert!(server.recovery_paused());
        assert_eq!(server.restart("after-success").unwrap(), RestartResult::Paused);
        server.stop();
        assert_eq!(server.restart("after-real-quit").unwrap(), RestartResult::Stopped);
    }

    #[test]
    fn cleanup_before_update_exit_stops_managed_desktop_server() {
        use tauri::Manager as _;

        let app = mock_app();

        #[cfg(unix)]
        let child = {
            use std::os::unix::process::CommandExt as _;
            std::process::Command::new("sleep")
                .arg("30")
                .process_group(0)
                .spawn()
                .expect("spawn dummy server")
        };

        #[cfg(windows)]
        let child = {
            use std::os::windows::process::CommandExt as _;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            std::process::Command::new("cmd.exe")
                .args(["/C", "ping -n 30 127.0.0.1 >nul"])
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()
                .expect("spawn dummy server")
        };

        let pid = child.id();
        app.manage(crate::shell::DesktopServer::running(
            crate::shell::ServerProcess::detached(child),
        ));

        cleanup_before_update_exit(app.handle());

        // Pre-install cleanup takes the child out of state and terminates
        // its process tree. On Windows it waits synchronously; on Unix
        // the reaper thread finishes shortly after SIGTERM.
        assert!(
            app.state::<crate::shell::DesktopServer>()
                .try_wait_child()
                .expect("try_wait_child")
                .is_none(),
            "DesktopServer should no longer hold a live child after cleanup"
        );

        #[cfg(unix)]
        {
            let deadline = Instant::now() + Duration::from_secs(3);
            let mut gone = false;
            while Instant::now() < deadline {
                let alive = unsafe { libc::kill(pid as i32, 0) == 0 };
                if !alive {
                    gone = true;
                    break;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            assert!(gone, "dummy server process {pid} should have exited");
        }
        #[cfg(windows)]
        {
            let _ = pid;
        }
    }
}
