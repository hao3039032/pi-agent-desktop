//! Recover a confirmed dead packaged server, never a merely busy one.
//! The monitor owns retries; DesktopServer serializes spawn/stop/install.
use std::{
    io,
    net::SocketAddr,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, Url};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

use crate::{
    generate_random_hex,
    logging::desktop_log,
    probe_server, server_identity_matches,
    shell::{DesktopServer, RestartResult, WINDOW_LABEL},
    SERVER_START_TIMEOUT, STARTUP_PROBE_CONNECT_TIMEOUT, STARTUP_PROBE_IO_TIMEOUT,
};

const MONITOR_INTERVAL: Duration = Duration::from_secs(5);
const POLL_INTERVAL: Duration = Duration::from_millis(100);
const STABLE_RESET: Duration = Duration::from_secs(5 * 60);
const BACKOFF: [Duration; 3] = [
    Duration::from_secs(1),
    Duration::from_secs(3),
    Duration::from_secs(10),
];

#[derive(Default)]
struct RecoveryBudget {
    attempts: usize,
    healthy_since: Option<Instant>,
}

impl RecoveryBudget {
    fn healthy(&mut self, now: Instant) {
        if self
            .healthy_since
            .is_some_and(|since| now.duration_since(since) >= STABLE_RESET)
        {
            self.attempts = 0;
        }
        self.healthy_since.get_or_insert(now);
    }

    fn unhealthy(&mut self) {
        self.healthy_since = None;
    }

    fn next_delay(&mut self) -> Option<Duration> {
        self.unhealthy();
        let delay = BACKOFF.get(self.attempts).copied()?;
        self.attempts += 1;
        Some(delay)
    }
}

/// Interruptible backoff: stop() is a terminal state, including during a spawn
/// or readiness handshake. A long startup timeout must not postpone quitting.
fn delay(server: &DesktopServer, duration: Duration) -> bool {
    let deadline = Instant::now() + duration;
    while !server.is_stopping() {
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            return true;
        };
        thread::sleep(remaining.min(POLL_INTERVAL));
    }
    false
}

fn wait_ready(
    server: &DesktopServer,
    mut probe: impl FnMut() -> Result<(), String>,
    timeout: Duration,
) -> io::Result<()> {
    let deadline = Instant::now() + timeout;
    let mut reason = String::from("no probe ran");
    loop {
        if server.is_stopping() {
            return Err(io::Error::new(
                io::ErrorKind::Interrupted,
                "desktop is stopping",
            ));
        }
        // An installer may have started during this handshake. Never kill or
        // reload underneath it; a failed install releases the pause, a successful
        // one keeps it until relaunch (Windows stop() terminates this wait).
        if server.recovery_paused() {
            thread::sleep(POLL_INTERVAL);
            continue;
        }
        if let Some(reason) = server.recovery_reason()? {
            return Err(io::Error::other(format!(
                "replacement unavailable: {reason}"
            )));
        }
        if Instant::now() >= deadline {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                format!("replacement not ready: {reason}"),
            ));
        }
        match probe() {
            Ok(()) => {
                // Matching HTTP alone is not enough: the owned process must
                // still be alive, and shutdown/installation must not have begun.
                if server.is_stopping() || server.recovery_paused() {
                    continue;
                }
                if let Some(reason) = server.recovery_reason()? {
                    return Err(io::Error::other(format!(
                        "replacement unavailable during handshake: {reason}"
                    )));
                }
                return Ok(());
            }
            Err(error) => reason = error,
        }
        if !delay(server, POLL_INTERVAL) {
            return Err(io::Error::new(
                io::ErrorKind::Interrupted,
                "desktop is stopping",
            ));
        }
    }
}

fn recover(
    app: &AppHandle,
    server: &DesktopServer,
    address: SocketAddr,
    budget: &mut RecoveryBudget,
) -> Option<String> {
    loop {
        while server.recovery_paused() {
            if !delay(server, POLL_INTERVAL) {
                return None;
            }
        }
        if server.is_stopping() {
            return None;
        }
        let Some(backoff) = budget.next_delay() else {
            desktop_log(
                app,
                "server recovery exhausted after 3 attempts; restart the app manually",
            );
            let logs = app
                .path()
                .app_log_dir()
                .map(|p| p.display().to_string())
                .unwrap_or_default();
            app.dialog()
                .message(format!("The local service stopped and automatic recovery failed. Please quit and reopen Pi Agent. Running tasks may have been interrupted; they will not be resent automatically.\n\nLogs: {logs}"))
                .title("Pi Agent")
                .kind(MessageDialogKind::Error)
                .show(|_| {});
            return None;
        };
        desktop_log(
            app,
            &format!(
                "server recovery attempt {} in {}s",
                budget.attempts,
                backoff.as_secs()
            ),
        );
        if !delay(server, backoff) {
            return None;
        }
        // Fresh per child: another service or a stale process on the original
        // port cannot satisfy readiness for this replacement.
        let instance = match generate_random_hex() {
            Ok(id) => id,
            Err(error) => {
                desktop_log(
                    app,
                    &format!("server recovery identity generation failed: {error}"),
                );
                continue;
            }
        };
        let started = loop {
            match server.restart(&instance) {
                Ok(RestartResult::Stopped) => return None,
                Ok(RestartResult::Paused) => {
                    if !delay(server, POLL_INTERVAL) {
                        return None;
                    }
                }
                result => break result,
            }
        };
        if let Err(error) = started {
            desktop_log(app, &format!("server recovery spawn failed: {error}"));
            continue;
        }
        let result = wait_ready(
            server,
            || {
                probe_server(
                    address,
                    &instance,
                    STARTUP_PROBE_CONNECT_TIMEOUT,
                    STARTUP_PROBE_IO_TIMEOUT,
                )
            },
            SERVER_START_TIMEOUT,
        );
        match result {
            Ok(()) => return Some(instance),
            Err(error) => {
                desktop_log(app, &format!("server recovery failed: {error}"));
                while !server.abandon_recovery() {
                    if !delay(server, POLL_INTERVAL) {
                        return None;
                    }
                }
                if server.is_stopping() {
                    return None;
                }
            }
        }
    }
}

/// Keep navigation pending if installation or a WebView rebuild temporarily
/// prevents it. The next successful identity probe retries without respawning.
fn schedule_reload(app: &AppHandle, url: &Url, instance_id: &str, pending: &Arc<AtomicBool>) {
    if !pending.load(Ordering::SeqCst) {
        return;
    }
    let pending = Arc::clone(pending);
    let on_main = app.clone();
    let trusted_url = url.clone();
    let instance_id = instance_id.to_owned();
    if let Err(error) = app.run_on_main_thread(move || {
        let Some(server) = on_main.try_state::<DesktopServer>() else {
            return;
        };
        if let Some(window) = on_main.get_webview_window(WINDOW_LABEL) {
            server.with_running_instance(&instance_id, || {
                if !pending.swap(false, Ordering::SeqCst) {
                    return;
                }
                // A network error may expose an internal browser URL. Return only
                // to our trusted origin, preserving a valid session query if possible.
                let destination = window
                    .url()
                    .ok()
                    .filter(|current| current.origin() == trusted_url.origin())
                    .unwrap_or(trusted_url);
                if let Err(error) = window.navigate(destination) {
                    pending.store(true, Ordering::SeqCst);
                    desktop_log(
                        &on_main,
                        &format!("server recovery UI navigation failed: {error}"),
                    );
                }
            });
        }
    }) {
        desktop_log(
            app,
            &format!("server recovery UI scheduling failed: {error}"),
        );
    }
}

pub(crate) fn spawn_monitor(
    app: AppHandle,
    address: SocketAddr,
    mut instance_id: String,
    url: Url,
) {
    let _ = thread::Builder::new().name("server-monitor".into()).spawn(move || {
        let mut failures = 0_u32;
        let mut first_failure: Option<Instant> = None;
        let mut budget = RecoveryBudget::default();
        let pending_reload = Arc::new(AtomicBool::new(false));
        loop {
            let Some(server) = app.try_state::<DesktopServer>() else { return; };
            if !delay(&server, MONITOR_INTERVAL) { return; }
            // A true quit is permanent. Failed installer handover is not.
            if server.is_stopping() { return; }
            if server.recovery_paused() { continue; }
            match server.recovery_reason() {
                Ok(None) => {}
                Ok(Some(reason)) => {
                    desktop_log(&app, &format!("server recovery needed: {reason}; see server.log"));
                    let Some(id) = recover(&app, &server, address, &mut budget) else { return; };
                    instance_id = id;
                    budget.healthy(Instant::now());
                    failures = 0;
                    first_failure = None;
                    desktop_log(&app, "server recovery ready; reloading UI; running tasks may have been interrupted (no automatic replay)");
                    pending_reload.store(true, Ordering::SeqCst);
                    schedule_reload(&app, &url, &instance_id, &pending_reload);
                    continue;
                }
                Err(error) => {
                    desktop_log(&app, &format!("server status check failed: {error}"));
                    return; // no proof it exited: never spawn a competing server
                }
            }
            if server_identity_matches(address, &instance_id) {
                schedule_reload(&app, &url, &instance_id, &pending_reload);
                budget.healthy(Instant::now());
                if let Some(since) = first_failure.take() {
                    if failures >= 2 { desktop_log(&app, &format!("server answering again after {:.1}s", since.elapsed().as_secs_f32())); }
                }
                failures = 0;
            } else {
                budget.unhealthy();
                failures = failures.saturating_add(1);
                let since = *first_failure.get_or_insert_with(Instant::now);
                if failures == 2 {
                    desktop_log(&app, &format!("server process is alive but not answering ({failures} probes failed over {:.1}s); not restarting a live process", since.elapsed().as_secs_f32()));
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shell::ServerProcess;
    use std::{
        net::{IpAddr, Ipv4Addr, TcpListener},
        process::{Command, Stdio},
        sync::Arc,
    };

    fn node(script: &str) -> Command {
        let mut command = Command::new(
            std::env::var_os("PI_RECOVERY_TEST_NODE").unwrap_or_else(|| "node".into()),
        );
        command
            .args(["-e", script])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(crate::CREATE_NO_WINDOW);
        }
        command
    }

    #[test]
    fn real_exited_child_recovers_on_same_port_and_requires_fresh_identity() {
        let port = TcpListener::bind(("127.0.0.1", 0))
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let address = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port);
        let mut dead = node("process.exit(23)").spawn().unwrap();
        assert_eq!(dead.wait().unwrap().code(), Some(23));
        let mut command = node("require('node:http').createServer((req,res) => { res.writeHead(204, {'x-pi-desktop-instance':process.env.PI_DESKTOP_INSTANCE_ID}); res.end(); }).listen(Number(process.env.PORT), '127.0.0.1')");
        command.env("PORT", port.to_string());
        let server = DesktopServer::restartable(ServerProcess::detached(dead), command);
        assert_eq!(
            server.restart("replacement-id").unwrap(),
            RestartResult::Started
        );
        wait_ready(
            &server,
            || {
                probe_server(
                    address,
                    "replacement-id",
                    Duration::from_millis(100),
                    Duration::from_millis(100),
                )
            },
            Duration::from_secs(5),
        )
        .unwrap();
        // A healthy service on the correct port is not proof of ownership.
        let error = wait_ready(
            &server,
            || {
                probe_server(
                    address,
                    "old-id",
                    Duration::from_millis(100),
                    Duration::from_millis(100),
                )
            },
            Duration::from_millis(250),
        )
        .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
        assert!(server.try_wait_child().unwrap().is_none());
        server.stop();
    }

    #[test]
    fn successful_http_probe_cannot_hide_child_exit_or_quit() {
        let mut child = node("process.exit(12)").spawn().unwrap();
        child.wait().unwrap();
        let server = DesktopServer::running(ServerProcess::detached(child));
        assert!(wait_ready(&server, || Ok(()), Duration::from_secs(1)).is_err());

        let child = node("setInterval(() => {}, 1000)").spawn().unwrap();
        let server = DesktopServer::running(ServerProcess::detached(child));
        let result = wait_ready(
            &server,
            || {
                server.stop();
                Ok(())
            },
            Duration::from_secs(1),
        );
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::Interrupted);
    }

    #[test]
    fn quit_interrupts_backoff_and_readiness_instead_of_waiting_for_startup_timeout() {
        for readiness in [false, true] {
            let server = Arc::new(DesktopServer::running(ServerProcess::detached(
                node("setInterval(() => {}, 1000)").spawn().unwrap(),
            )));
            let waiting = Arc::clone(&server);
            let start = Instant::now();
            let thread = thread::spawn(move || {
                if readiness {
                    assert_eq!(
                        wait_ready(&waiting, || Err("no HTTP".into()), Duration::from_secs(90))
                            .unwrap_err()
                            .kind(),
                        io::ErrorKind::Interrupted
                    );
                } else {
                    assert!(!delay(&waiting, Duration::from_secs(90)));
                }
            });
            server.stop();
            thread.join().unwrap();
            assert!(start.elapsed() < Duration::from_secs(5));
        }
    }

    #[test]
    fn crash_loop_backoff_is_bounded_and_only_sustained_health_resets_it() {
        let mut budget = RecoveryBudget::default();
        let now = Instant::now();
        assert_eq!(budget.next_delay(), Some(BACKOFF[0]));
        budget.healthy(now);
        budget.healthy(now + Duration::from_secs(10));
        assert_eq!(budget.next_delay(), Some(BACKOFF[1]));
        assert_eq!(budget.next_delay(), Some(BACKOFF[2]));
        assert_eq!(budget.next_delay(), None);
        budget.healthy(now);
        budget.healthy(now + STABLE_RESET);
        assert_eq!(budget.next_delay(), Some(BACKOFF[0]));
        budget.healthy(now);
        budget.unhealthy();
        budget.healthy(now + STABLE_RESET);
        assert_eq!(budget.next_delay(), Some(BACKOFF[1]));
    }
}
