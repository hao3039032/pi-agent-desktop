//! HTTP clients that may run before the updater plugin's first check.
//!
//! The plugin enables reqwest's `rustls-no-provider` and installs ring lazily
//! in `Updater::check()`. The LW credential request happens earlier (even its
//! loopback HTTP client initializes TLS), so relying on that ordering panics
//! on a cold Settings open. Release builds turn that panic into SIGABRT.

pub(crate) fn client_builder() -> reqwest::ClientBuilder {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        // Same provider as tauri-plugin-updater. Installation is process-wide
        // and atomic: a concurrent winner is fine; never replace an existing
        // provider or unwrap the losing install's result.
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    reqwest::Client::builder()
}
