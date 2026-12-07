//! The LW update relay: its compiled-in base URL and the server-only
//! credential channel the shell uses to authenticate against it.
//!
//! `distro/distro.json`'s `updateProxy` is the one configuration source. The
//! release build validates it (`scripts/distro-build-config.mjs`) and compiles
//! `origin + pathPrefix` in as `PI_AGENT_DESKTOP_UPDATE_PROXY`; the shell never
//! reads a relay URL from the webview, a runtime file or an environment variable
//! at launch. The gateway maps that prefix onto
//! `https://github.com/<repository>/releases`, so the two URL shapes this module
//! builds are fixed: `<base>/latest/download/latest.json` and
//! `<base>/download/v<version>/<asset>`, the latter only from an asset URL that
//! already passed [`crate::update_install::canonical_asset_error`].
//!
//! Credentials come from the bundled server, over the trusted loopback address
//! this process started, and only with the two tokens it holds itself. The
//! server generates nothing: it validates both headers, then answers with the
//! saved LW key. Nothing here is returned to the page, logged, or written to
//! disk.

use std::time::Duration;

use serde::Deserialize;
use url::Url;

/// `https://host/prefix` from the release build; `None` on a local build and on
/// a distribution that ships no relay.
const UPDATE_PROXY: Option<&str> = option_env!("PI_AGENT_DESKTOP_UPDATE_PROXY");

/// Header names the bundled server requires in addition to the desktop token.
pub(crate) const UPDATE_TOKEN_HEADER: &str = "x-pi-desktop-update-token";
pub(crate) const DESKTOP_TOKEN_HEADER: &str = "x-pi-desktop-token";

/// Path of the server-side credential channel.
const CREDENTIALS_PATH: &str = "/api/desktop/update-credentials";
/// The route answers a small JSON object; anything larger is not it.
const MAX_CREDENTIAL_BODY: usize = 4096;
/// A loopback request; a hung server must not hang the update check.
const CREDENTIAL_TIMEOUT: Duration = Duration::from_secs(10);

/// A validated relay base: `https://<host>/<segment>`, nothing else.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct UpdateProxy {
    base: Url,
}

impl UpdateProxy {
    /// Parse and re-validate a compiled-in base.
    ///
    /// The build already rejected every malformed shape; validating again keeps
    /// a hand-written or stale `option_env!` value from ever becoming a request
    /// target. `None` means "this build has no usable relay".
    pub(crate) fn parse(raw: &str) -> Option<Self> {
        let raw = raw.trim();
        // Two spellings the URL parser normalizes away are refused before it
        // runs: an explicit port (even the default `:443`) and a `.`/`..`
        // segment. The release build (`scripts/distro-build-config.mjs`) and the
        // server's credential channel (`lib/distro/update-proxy.ts`) refuse the
        // same shapes, so "this exact address" means the same thing everywhere.
        let (_, after_scheme) = raw.split_once("://")?;
        let authority_end = after_scheme
            .find(['/', '?', '#'])
            .unwrap_or(after_scheme.len());
        let authority = &after_scheme[..authority_end];
        if authority.is_empty() || authority.contains(':') {
            return None;
        }
        if has_dot_segment(after_scheme) {
            return None;
        }
        let url = Url::parse(raw).ok()?;
        if url.scheme() != "https" {
            return None;
        }
        if url.port().is_some() || !url.username().is_empty() || url.password().is_some() {
            return None;
        }
        if url.query().is_some() || url.fragment().is_some() {
            return None;
        }
        if !is_host_name(url.host_str()?) {
            return None;
        }
        let path = url.path();
        let segment = path.strip_prefix('/')?;
        // Exactly one path segment, already lower-case-free of separators and
        // without a trailing slash: the prefix the gateway maps onto `releases`.
        if segment.is_empty()
            || segment.contains('/')
            || segment.contains('%')
            || segment.contains('?')
            || segment.contains('#')
        {
            return None;
        }
        if !segment
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_' || byte == b'.')
        {
            return None;
        }
        Some(Self { base: url })
    }

    /// Test-only constructor: a relay base on a loopback `http` test server.
    ///
    /// Production code only ever builds a relay through [`UpdateProxy::parse`],
    /// which requires https, a real host and one path segment. This exists so
    /// the check/download path can be exercised against `127.0.0.1` without
    /// weakening that parser.
    #[cfg(test)]
    pub(crate) fn parse_loopback_for_test(base: &str) -> Option<Self> {
        let url = Url::parse(base).ok()?;
        (url.scheme() == "http" && url.host_str() == Some("127.0.0.1") && url.path() == "/")
            .then_some(Self { base: url })
    }

    /// The relay's base as configured, for progress reporting.
    pub(crate) fn base(&self) -> &Url {
        &self.base
    }

    /// `https://host[:port]` — what a credential's stated origin must equal.
    pub(crate) fn service_origin(&self) -> String {
        match self.base.port() {
            Some(port) => format!(
                "{}://{}:{port}",
                self.base.scheme(),
                self.base.host_str().unwrap_or_default()
            ),
            None => format!(
                "{}://{}",
                self.base.scheme(),
                self.base.host_str().unwrap_or_default()
            ),
        }
    }

    /// Whether the server says the saved key belongs to this relay. A key for
    /// another service is never attached, even if everything else looks fine.
    pub(crate) fn owns_credential(&self, credential: &UpdateCredential) -> bool {
        credential.service_origin == self.service_origin()
    }

    /// The relay path under the origin: the one compiled prefix, or nothing for
    /// a base whose path is `/` (the loopback test server).
    fn path_prefix(&self) -> &str {
        match self.base.path() {
            "/" => "",
            path => path,
        }
    }

    /// The relay's view of `releases/latest/download/latest.json`.
    pub(crate) fn manifest_url(&self) -> Url {
        let mut url = self.base.clone();
        url.set_path(&format!(
            "{}/latest/download/latest.json",
            self.path_prefix()
        ));
        url
    }

    /// The relay's view of a canonical release asset.
    ///
    /// `asset` must already be this repository's `releases/download/v<version>/`
    /// file (`canonical_asset_error` returned `None`); this only rewrites the
    /// fixed `/releases` prefix the gateway hides, so the relay is never asked
    /// for a URL of another shape.
    pub(crate) fn asset_url(&self, asset: &Url, repository: &str) -> Option<Url> {
        if asset.scheme() != "https" || asset.host_str() != Some("github.com") {
            return None;
        }
        if asset.port().is_some_and(|port| port != 443)
            || !asset.username().is_empty()
            || asset.password().is_some()
            || asset.query().is_some()
            || asset.fragment().is_some()
        {
            return None;
        }
        let releases = format!("/{repository}/releases");
        let tail = asset.path().strip_prefix(&releases)?;
        if !tail.starts_with("/download/") || tail.contains('%') {
            return None;
        }
        let mut url = self.base.clone();
        url.set_path(&format!("{}{tail}", self.path_prefix()));
        Some(url)
    }
}

/// The relay this build compiles in, if any.
pub(crate) fn configured() -> Option<UpdateProxy> {
    UpdateProxy::parse(UPDATE_PROXY?)
}

/// Whether any path segment of `text` is `.` or `..` (or the `%2e` spelling).
///
/// The URL parser resolves those silently, so `https://h/a/../p` would be read
/// as `/p`: one address spelled to look like another.
fn has_dot_segment(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    if lower.contains("%2e") {
        return true;
    }
    lower
        .split(['/', '?', '#'])
        .any(|segment| segment == "." || segment == "..")
}

/// `host` with at least two labels; the same shape the release build accepts.
fn is_host_name(host: &str) -> bool {
    if host.is_empty() || host.len() > 253 {
        return false;
    }
    let labels: Vec<&str> = host.split('.').collect();
    if labels.len() < 2 {
        return false;
    }
    labels.iter().all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && label
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
            && !label.starts_with('-')
            && !label.ends_with('-')
    })
}

/// What this process holds to reach its own bundled server.
///
/// `internal_token` is generated once per launch, handed to the server through
/// its process environment and never exposed to the webview: no command returns
/// it, it is not serialized and it is not logged. The server-side channel is the
/// only thing that accepts it, which is what keeps a normal browser (or the
/// WebView's own desktop token) from reading the saved LW key in plain text.
pub(crate) struct DesktopUpdateChannel {
    desktop_token: String,
    internal_token: String,
    server: std::sync::Mutex<Option<Url>>,
}

impl DesktopUpdateChannel {
    pub(crate) fn new(desktop_token: String, internal_token: String) -> Self {
        Self {
            desktop_token,
            internal_token,
            server: std::sync::Mutex::new(None),
        }
    }

    /// Remember the server this launch actually started. This is the only URL
    /// the credential request is derived from, and only its port is used.
    pub(crate) fn set_server(&self, url: &Url) {
        if let Ok(mut server) = self.server.lock() {
            *server = Some(url.clone());
        }
    }

    pub(crate) fn server(&self) -> Option<Url> {
        self.server.lock().ok().and_then(|server| server.clone())
    }

    pub(crate) fn desktop_token(&self) -> &str {
        &self.desktop_token
    }

    pub(crate) fn internal_token(&self) -> &str {
        &self.internal_token
    }
}

/// The loopback address the credential channel is read from.
///
/// Only the port of the trusted startup URL is reused: the host is a fixed
/// loopback address, so this request cannot be pointed at another machine even
/// if the startup URL was configured for LAN listening (`0.0.0.0`).
pub(crate) fn loopback_server_url(server: &Url) -> Option<Url> {
    let port = server.port()?;
    Url::parse(&format!("http://127.0.0.1:{port}{CREDENTIALS_PATH}")).ok()
}

#[derive(Deserialize)]
struct CredentialBody {
    /// Present only in a successful answer; a refusal carries a reason instead.
    #[serde(default, rename = "apiKey")]
    api_key: Option<String>,
    /// The service origin the server says this key belongs to. Required with a
    /// key: the shell refuses a key whose stated origin is not the relay it
    /// compiled in, so a mixed-up build cannot send it elsewhere.
    #[serde(default, rename = "serviceOrigin")]
    service_origin: Option<String>,
    /// Machine-readable reason the server could not answer with a key.
    #[serde(default)]
    reason: Option<String>,
}

/// Why the credential channel did not produce a usable key.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum CredentialError {
    /// This process holds no internal token (a development server, or the
    /// channel failed to start): never fall back to a weaker check.
    Unavailable,
    /// The bundled server did not answer.
    Unreachable,
    /// The server refused both tokens: the channel is not the one this process
    /// opened.
    Refused,
    /// The saved LW service is missing or does not match this build.
    Config(&'static str),
    /// A 200 whose body is not the minimal credential object.
    Malformed,
}

impl CredentialError {
    /// One sentence the settings card can show. None of these is a network
    /// problem, so none may be worded as "unreachable GitHub".
    pub(crate) fn message(&self) -> String {
        match self {
            Self::Unavailable => {
                "This build has no update credential channel, so the LW update relay is unavailable."
                    .into()
            }
            Self::Unreachable => {
                "The local service did not answer for update credentials.".into()
            }
            Self::Refused => "The local service refused the update credential request.".into(),
            Self::Config(reason) => (*reason).to_string(),
            Self::Malformed => "The local service answered with no usable update credential.".into(),
        }
    }
}

/// The saved LW key together with the service origin it belongs to.
///
/// The origin is the server's own statement about where this key came from;
/// the shell compares it with the relay it compiled in, so two mismatched
/// builds (or a hand-edited service address) cannot send one deployment's key
/// to another one's gateway. Held in memory for one check or download and never
/// stored, logged or serialized. Dropping it is ordinary `Drop`: this type does
/// not claim to wipe a `String`'s buffer, which Rust cannot promise.
#[derive(Clone)]
pub(crate) struct UpdateCredential {
    pub(crate) api_key: String,
    pub(crate) service_origin: String,
}

/// A literal credential: no interpolation marker anywhere (`$ENV`, `!command`
/// and spliced forms like `prefix-${ENV}` all stay unevaluated), no whitespace
/// or control characters. Same rule as `lib/distro/update-proxy.ts`; the server
/// rejects those values and this keeps a broken answer from being sent.
pub(crate) fn is_literal_key(value: &str) -> bool {
    let key = value.trim();
    if key.is_empty() || key.len() > 4096 {
        return false;
    }
    if key.contains('$') || key.contains('!') || key.contains('`') {
        return false;
    }
    !key.chars().any(|ch| ch.is_whitespace() || ch.is_control())
}

/// The normalized `scheme://host[:port]` of a stated service origin, or `None`
/// for a shape that is not a plain https origin.
pub(crate) fn service_origin_url(raw: &str) -> Option<String> {
    let url = Url::parse(raw.trim()).ok()?;
    if url.scheme() != "https" && url.scheme() != "http" {
        return None;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    if url.query().is_some() || url.fragment().is_some() {
        return None;
    }
    if url.path() != "/" && !url.path().is_empty() {
        return None;
    }
    let host = url.host_str()?;
    Some(match url.port() {
        Some(port) => format!("{}://{host}:{port}", url.scheme().trim_end_matches(':')),
        None => format!("{}://{host}", url.scheme()),
    })
}

/// Read the saved LW key from the bundled server.
///
/// Both tokens are required and neither is derived from the page: the desktop
/// token identifies the shell to the server, the internal token proves the
/// request came from this process's own startup. The request is fixed to the
/// loopback address, follows no proxy and no redirect, and reads a bounded body.
pub(crate) async fn fetch_credential(
    server: &Url,
    desktop_token: &str,
    internal_token: &str,
) -> Result<UpdateCredential, CredentialError> {
    if internal_token.trim().len() < 32 || desktop_token.trim().len() < 32 {
        return Err(CredentialError::Unavailable);
    }
    let url = loopback_server_url(server).ok_or(CredentialError::Unavailable)?;
    let client = crate::update_http::client_builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(CREDENTIAL_TIMEOUT)
        .build()
        .map_err(|_| CredentialError::Unavailable)?;
    let response = client
        .get(url)
        .header(DESKTOP_TOKEN_HEADER, desktop_token.trim())
        .header(UPDATE_TOKEN_HEADER, internal_token.trim())
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|_| CredentialError::Unreachable)?;

    let status = response.status();
    if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
        return Err(CredentialError::Refused);
    }

    let mut body = Vec::new();
    let mut response = response;
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| CredentialError::Unreachable)?
    {
        if body.len() + chunk.len() > MAX_CREDENTIAL_BODY {
            return Err(CredentialError::Malformed);
        }
        body.extend_from_slice(&chunk);
    }
    let parsed: CredentialBody =
        serde_json::from_slice(&body).map_err(|_| CredentialError::Malformed)?;

    if let Some(reason) = parsed.reason.as_deref() {
        return Err(CredentialError::Config(match reason {
            "not-configured" => {
                "The LW service is not configured, so the LW update relay is unavailable."
            }
            "base-url" => {
                "The saved LW service address is not this build's relay origin, so the LW update relay is unavailable."
            }
            "api-key" => {
                "The saved LW key is missing or not a literal key, so the LW update relay is unavailable."
            }
            _ => "The saved LW service configuration is not usable for updates.",
        }));
    }
    if status != reqwest::StatusCode::OK {
        return Err(CredentialError::Malformed);
    }
    let Some(api_key) = parsed.api_key else {
        return Err(CredentialError::Malformed);
    };
    let api_key = api_key.trim().to_string();
    // A literal key never carries whitespace or a reference sigil; the server
    // already rejected those, and this keeps a broken answer from being sent.
    if !is_literal_key(&api_key) {
        return Err(CredentialError::Malformed);
    }
    let Some(service_origin) = parsed.service_origin.as_deref().map(str::trim) else {
        return Err(CredentialError::Malformed);
    };
    let Some(service_origin) = service_origin_url(service_origin) else {
        return Err(CredentialError::Malformed);
    };
    Ok(UpdateCredential {
        api_key,
        service_origin,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(raw: &str) -> Url {
        Url::parse(raw).expect("test url")
    }

    fn proxy() -> UpdateProxy {
        UpdateProxy::parse("https://ai-new-api.91prize.com/pi-agent-desktop").expect("relay")
    }

    #[test]
    fn the_compiled_base_is_one_origin_plus_one_segment() {
        assert!(UpdateProxy::parse("https://ai-new-api.91prize.com/pi-agent-desktop").is_some());
        assert!(UpdateProxy::parse("https://gw.example/p_1.2").is_some());
        // Scheme and host are case-insensitive; the compiled base is normalized.
        let upper = UpdateProxy::parse("https://AI-NEW-API.91prize.com/pi-agent-desktop")
            .expect("case-insensitive host");
        assert_eq!(
            upper.base().as_str(),
            "https://ai-new-api.91prize.com/pi-agent-desktop"
        );

        for raw in [
            "",
            "ai-new-api.91prize.com/pi-agent-desktop",
            "http://ai-new-api.91prize.com/pi-agent-desktop",
            "https://user:pw@ai-new-api.91prize.com/pi-agent-desktop",
            "https://ai-new-api.91prize.com:8443/pi-agent-desktop",
            "https://ai-new-api.91prize.com:443/pi-agent-desktop",
            "https://ai-new-api.91prize.com/a/../pi-agent-desktop",
            "https://ai-new-api.91prize.com/./pi-agent-desktop",
            "https://ai-new-api.91prize.com/%2e/pi-agent-desktop",
            "https://ai-new-api.91prize.com/pi-agent-desktop?x=1",
            "https://ai-new-api.91prize.com/pi-agent-desktop#x",
            "https://ai-new-api.91prize.com/",
            "https://ai-new-api.91prize.com//pi-agent-desktop",
            "https://ai-new-api.91prize.com/a/pi-agent-desktop",
            "https://ai-new-api.91prize.com/pi-agent-desktop/",
            "https://ai-new-api.91prize.com/pi%2Fagent",
            "https://localhost/pi-agent-desktop",
        ] {
            assert!(UpdateProxy::parse(raw).is_none(), "{raw} must be rejected");
        }
    }

    #[test]
    fn the_manifest_lives_at_a_fixed_path_under_the_prefix() {
        assert_eq!(
            proxy().manifest_url(),
            url("https://ai-new-api.91prize.com/pi-agent-desktop/latest/download/latest.json"),
        );
    }

    #[test]
    fn only_this_repository_release_assets_are_rewritten() {
        let relay = proxy();
        let asset = url(
            "https://github.com/hao3039032/pi-agent-desktop/releases/download/v0.8.707/Pi.Agent_0.8.707_aarch64.dmg",
        );
        assert_eq!(
            relay
                .asset_url(&asset, "hao3039032/pi-agent-desktop")
                .expect("mapped")
                .as_str(),
            "https://ai-new-api.91prize.com/pi-agent-desktop/download/v0.8.707/Pi.Agent_0.8.707_aarch64.dmg",
        );

        for raw in [
            "https://github.com/other/repo/releases/download/v1/a.dmg",
            "https://github.com/hao3039032/pi-agent-desktop/releases/latest/download/a.dmg",
            "https://github.com/hao3039032/pi-agent-desktop/archive/v1.tar.gz",
            "https://evil.example/hao3039032/pi-agent-desktop/releases/download/v1/a.dmg",
            "http://github.com/hao3039032/pi-agent-desktop/releases/download/v1/a.dmg",
            "https://github.com:8443/hao3039032/pi-agent-desktop/releases/download/v1/a.dmg",
            "https://user:pw@github.com/hao3039032/pi-agent-desktop/releases/download/v1/a.dmg",
            "https://github.com/hao3039032/pi-agent-desktop/releases/download/v1/a.dmg?x=1",
            "https://github.com/hao3039032/pi-agent-desktop/releases/download/v1/a%2Fb.dmg",
        ] {
            assert!(
                relay
                    .asset_url(&url(raw), "hao3039032/pi-agent-desktop")
                    .is_none(),
                "{raw} must not be relayed",
            );
        }
    }

    #[test]
    fn credentials_are_read_from_a_fixed_loopback_address() {
        assert_eq!(
            loopback_server_url(&url("http://127.0.0.1:38471")).expect("url"),
            url("http://127.0.0.1:38471/api/desktop/update-credentials"),
        );
        // The host of the startup URL is not reused: a LAN-listening server is
        // still asked at loopback, and a URL without a port cannot answer.
        assert_eq!(
            loopback_server_url(&url("http://0.0.0.0:38471")).expect("url"),
            url("http://127.0.0.1:38471/api/desktop/update-credentials"),
        );
        assert!(loopback_server_url(&url("https://evil.example")).is_none());
    }

    #[test]
    fn a_missing_internal_token_fails_closed_before_any_request() {
        let server = url("http://127.0.0.1:38471");
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime");
        let outcome = runtime.block_on(fetch_credential(&server, &"d".repeat(48), "short"));
        assert_eq!(outcome.err(), Some(CredentialError::Unavailable));
    }

    #[test]
    fn a_credential_states_the_service_it_belongs_to() {
        let relay = proxy();
        let own = UpdateCredential {
            api_key: "sk-lw".into(),
            service_origin: "https://ai-new-api.91prize.com".into(),
        };
        assert!(relay.owns_credential(&own));
        // A key saved for another address is never attached to this relay: the
        // shell compares the origin the server stated with its own compiled one.
        for origin in [
            "https://other.example",
            "http://ai-new-api.91prize.com",
            "https://ai-new-api.91prize.com:443",
            "https://ai-new-api.91prize.com/pi-agent-desktop",
        ] {
            let foreign = UpdateCredential {
                api_key: "sk-lw".into(),
                service_origin: origin.into(),
            };
            assert!(!relay.owns_credential(&foreign), "{origin} must not match");
        }
        // The shape the channel accepts is exactly one plain https origin.
        assert_eq!(
            service_origin_url("https://ai-new-api.91prize.com/").as_deref(),
            Some("https://ai-new-api.91prize.com")
        );
        for raw in [
            "ai-new-api.91prize.com",
            "ftp://ai-new-api.91prize.com",
            "https://user:pw@ai-new-api.91prize.com",
            "https://ai-new-api.91prize.com/x",
            "https://ai-new-api.91prize.com?x=1",
            "",
        ] {
            assert!(service_origin_url(raw).is_none(), "{raw} must be refused");
        }
    }

    #[test]
    fn credential_errors_are_never_worded_as_a_network_outage() {
        for error in [
            CredentialError::Unavailable,
            CredentialError::Unreachable,
            CredentialError::Refused,
            CredentialError::Malformed,
            CredentialError::Config("The LW service is not configured."),
        ] {
            let message = error.message().to_lowercase();
            assert!(!message.contains("github"), "{message}");
            assert!(!message.contains("mirror"), "{message}");
        }
    }
}
