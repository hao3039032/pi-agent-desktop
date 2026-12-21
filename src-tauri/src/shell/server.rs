use std::{
    io,
    process::{Child, Command},
    sync::Mutex,
};

#[cfg(windows)]
use std::{
    io::Write,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    process::Stdio,
};
#[cfg(unix)]
use std::{
    thread,
    time::{Duration, Instant},
};

pub struct DesktopServer {
    state: Mutex<ServerState>,
}

struct ServerState {
    child: Option<ServerProcess>,
    // Reuse the exact launch environment, bind address, tokens and log handles.
    // Recovery must not silently change the origin or apply pending LAN settings.
    command: Option<Command>,
    stopping: bool,
    recovery_pauses: usize,
}

/// The server process and what ends its tree. On Windows that is the job
/// object every descendant is born into: closing our sole handle ends them all
/// with no `taskkill`, so a shutdown or an installer's ShellExecute never waits
/// on another process; when the job could not be made, the child alone is killed.
pub struct ServerProcess {
    child: Child,
    #[cfg(windows)]
    job: Option<OwnedHandle>,
}

impl ServerProcess {
    /// A process the shell did not start through `spawn_process`: the test
    /// fixtures of this crate hold an already-spawned child (dead or live).
    /// Without a job, stopping it kills the child alone.
    #[cfg(test)]
    pub(crate) fn detached(child: Child) -> Self {
        #[cfg(not(windows))]
        {
            ServerProcess { child }
        }
        #[cfg(windows)]
        {
            ServerProcess { child, job: None }
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum RestartResult {
    Started,
    Paused,
    Stopped,
}

/// Failed installations release the pause; successful installs keep it until
/// the desktop relaunches, so a partially replaced payload is never respawned.
pub struct RecoveryPause<'a> {
    server: &'a DesktopServer,
    committed: bool,
}

impl RecoveryPause<'_> {
    pub fn commit(mut self) {
        self.committed = true;
    }
}

impl Drop for RecoveryPause<'_> {
    fn drop(&mut self) {
        if !self.committed {
            if let Ok(mut state) = self.server.state.lock() {
                state.recovery_pauses = state.recovery_pauses.saturating_sub(1);
            }
        }
    }
}

/// When true, closing the main window quits the app; otherwise it hides to tray.
pub struct CloseQuits(pub Mutex<bool>);

pub struct DesktopApiToken(pub String);

#[cfg(all(windows, test))]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

impl DesktopServer {
    #[cfg(not(feature = "custom-protocol"))]
    pub fn empty() -> Self {
        Self::new(None, None)
    }

    fn new(child: Option<ServerProcess>, command: Option<Command>) -> Self {
        Self {
            state: Mutex::new(ServerState {
                child,
                command,
                stopping: false,
                recovery_pauses: 0,
            }),
        }
    }

    /// Start the server from `command` the way the shell launches it. On
    /// Windows the child is put into a job object whose close ends every
    /// descendant, and it waits (`PI_DESKTOP_WAIT_FOR_JOB`, read by
    /// desktop/server-launcher.cjs) for the ready byte before it runs, so it
    /// cannot exit between spawn and assignment and leave a server outside the
    /// job. The same path serves the first start and `restart()`.
    pub fn spawn_process(command: &mut Command) -> io::Result<ServerProcess> {
        #[cfg(windows)]
        command
            .env("PI_DESKTOP_WAIT_FOR_JOB", "1")
            .stdin(Stdio::piped());

        let child = command.spawn()?;
        #[cfg(windows)]
        let process = {
            let mut child = child;
            let job = match server_job(&child) {
                Ok(job) => Some(job),
                Err(error) => {
                    // A restrictive enclosing job can deny nested jobs. Keep the
                    // server usable and fall back to its process handle on exit.
                    eprintln!("Could not assign Pi server to a Windows job: {error}");
                    None
                }
            };
            let mut stdin = child.stdin.take().expect("piped server stdin");
            if let Err(error) = stdin.write_all(&[1]) {
                let _ = child.kill();
                let _ = child.wait();
                return Err(error);
            }
            ServerProcess { child, job }
        };
        #[cfg(unix)]
        let process = ServerProcess { child };
        Ok(process)
    }

    /// A running server that is not restartable (no retained launch command).
    /// The shell starts through `spawn_process` + `restartable`; this is the
    /// plain form the Windows job test uses.
    #[cfg(all(test, windows))]
    pub fn spawn(command: &mut Command) -> io::Result<Self> {
        let process = Self::spawn_process(command)?;
        Ok(Self::new(Some(process), None))
    }

    /// A running server with no retained launch command: not restartable. The
    /// fixtures of this crate's tests hold an already-spawned child.
    #[cfg(test)]
    pub fn running(process: ServerProcess) -> Self {
        Self::new(Some(process), None)
    }

    #[cfg(feature = "custom-protocol")]
    pub fn restartable(process: ServerProcess, command: Command) -> Self {
        Self::new(Some(process), Some(command))
    }

    pub fn try_wait_child(&self) -> io::Result<Option<std::process::ExitStatus>> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| io::Error::other("server state poisoned"))?;
        match state.child.as_mut() {
            Some(process) => process.child.try_wait(),
            None => Ok(None),
        }
    }

    pub fn is_stopping(&self) -> bool {
        self.state
            .lock()
            .map(|state| state.stopping)
            .unwrap_or(true)
    }

    pub fn recovery_paused(&self) -> bool {
        self.state
            .lock()
            .map(|state| state.recovery_pauses > 0)
            .unwrap_or(true)
    }

    pub fn pause_recovery(&self) -> RecoveryPause<'_> {
        if let Ok(mut state) = self.state.lock() {
            state.recovery_pauses += 1;
        }
        RecoveryPause {
            server: self,
            committed: false,
        }
    }

    #[cfg(feature = "custom-protocol")]
    pub(crate) fn restart(&self, instance_id: &str) -> io::Result<RestartResult> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| io::Error::other("server state poisoned"))?;
        if state.stopping {
            return Ok(RestartResult::Stopped);
        }
        if state.recovery_pauses > 0 {
            return Ok(RestartResult::Paused);
        }
        if let Some(process) = state.child.as_mut() {
            if process.child.try_wait()?.is_none() {
                return Err(io::Error::new(
                    io::ErrorKind::WouldBlock,
                    "refusing to restart a live server",
                ));
            }
        }
        // The exited child is reaped (and on Windows its job handle released);
        // nothing signals its possibly reused PID.
        state.child.take();
        let command = state
            .command
            .as_mut()
            .ok_or_else(|| io::Error::other("server is not restartable"))?;
        command.env(crate::DESKTOP_INSTANCE_ID_ENV, instance_id);
        let process = Self::spawn_process(command)?;
        // Spawn and publication share stop()'s mutex: quit/update cannot miss
        // an unregistered replacement and leave it running behind the installer.
        state.child = Some(process);
        Ok(RestartResult::Started)
    }

    /// Submit recovery navigation under the same lifecycle lock as pause,
    /// stop and replacement publication. Never split this into check + act.
    /// The callback must be short and must not re-enter DesktopServer.
    #[cfg(feature = "custom-protocol")]
    pub(crate) fn with_running_instance<T>(
        &self,
        instance_id: &str,
        action: impl FnOnce() -> T,
    ) -> Option<T> {
        let Ok(mut state) = self.state.lock() else {
            return None;
        };
        if state.stopping || state.recovery_pauses > 0 {
            return None;
        }
        let matches = state.command.as_ref().is_some_and(|command| {
            command.get_envs().any(|(key, value)| {
                key == crate::DESKTOP_INSTANCE_ID_ENV
                    && value == Some(std::ffi::OsStr::new(instance_id))
            })
        });
        if matches
            && state
                .child
                .as_mut()
                .is_some_and(|process| matches!(process.child.try_wait(), Ok(None)))
        {
            Some(action())
        } else {
            None
        }
    }

    #[cfg(all(test, feature = "custom-protocol"))]
    fn is_running_instance(&self, instance_id: &str) -> bool {
        self.with_running_instance(instance_id, || ()).is_some()
    }

    /// An installer may stop the child then fail to launch. No child with a
    /// retained launch descriptor is recoverable too, unlike a terminal quit.
    #[cfg(feature = "custom-protocol")]
    pub(crate) fn recovery_reason(&self) -> io::Result<Option<String>> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| io::Error::other("server state poisoned"))?;
        if state.stopping {
            return Ok(None);
        }
        let restartable = state.command.is_some();
        match state.child.as_mut() {
            Some(process) => Ok(process
                .child
                .try_wait()?
                .map(|status| format!("process exited ({status})"))),
            None if restartable => Ok(Some(
                "server absent after interrupted recovery or installer handover".into(),
            )),
            None => Ok(None),
        }
    }

    /// Release Windows payload handles before ShellExecute, but do not turn
    /// an installer-launch error into a permanent shutdown. Only a caller
    /// already holding an installation pause may retain recovery permission.
    #[cfg(any(windows, test))]
    pub(crate) fn stop_for_update(&self) {
        let Ok(mut state) = self.state.lock() else {
            return;
        };
        if state.recovery_pauses == 0 {
            state.stopping = true;
            state.command.take();
        }
        if let Some(process) = state.child.take() {
            terminate_process(process);
        }
    }

    /// Kill a failed recovery attempt without enabling recovery after stop().
    #[cfg(feature = "custom-protocol")]
    pub(crate) fn abandon_recovery(&self) -> bool {
        let Ok(mut state) = self.state.lock() else {
            return true;
        };
        if state.recovery_pauses > 0 && !state.stopping {
            return false;
        }
        if let Some(process) = state.child.take() {
            terminate_process(process);
        }
        true
    }

    pub fn stop(&self) {
        let Ok(mut state) = self.state.lock() else {
            return;
        };
        state.stopping = true;
        state.command.take();
        // Keep publication/termination serialized with install's pause and
        // other stop calls. Windows must finish releasing handles before NSIS.
        if let Some(process) = state.child.take() {
            terminate_process(process);
        }
    }
}

/// End the server and whatever it started: the process group on unix, the job
/// on Windows.
fn terminate_process(process: ServerProcess) {
    #[cfg(unix)]
    {
        terminate_process_tree(process.child);
    }
    #[cfg(windows)]
    {
        let ServerProcess { child, job } = process;
        if let Some(job) = job {
            // Closing our sole handle also reaps descendants if Node exited first.
            drop(job);
        } else {
            let mut child = child;
            let _ = child.kill();
        }
    }
}

#[cfg(windows)]
fn server_job(child: &Child) -> io::Result<OwnedHandle> {
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    // SAFETY: null security attributes give us a non-inheritable handle to
    // a new unnamed job. Transfer its single reference to OwnedHandle.
    let raw = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
    if raw.is_null() {
        return Err(io::Error::last_os_error());
    }
    let job = unsafe { OwnedHandle::from_raw_handle(raw) };
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: both handles are live and the buffer matches the information class.
    unsafe {
        if SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            std::ptr::from_ref(&limits).cast(),
            std::mem::size_of_val(&limits) as u32,
        ) == 0
            || AssignProcessToJobObject(job.as_raw_handle(), child.as_raw_handle()) == 0
        {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(job)
}

#[cfg(unix)]
fn terminate_process_tree(mut child: Child) {
    // Never signal a PID after its process has exited (the OS may reuse it).
    if matches!(child.try_wait(), Ok(Some(_))) {
        return;
    }
    let pid = child.id();
    unsafe {
        // The Node server owns its process group, so this also stops any
        // agent/tool subprocesses that are active when the App quits.
        libc::kill(-(pid as i32), libc::SIGTERM);
    }

    // Reap on a detached thread so the quit/exit path never blocks on the
    // Node server's shutdown. The packaged server installs no SIGTERM
    // handler, so it normally dies immediately, but any child that ignores
    // SIGTERM must not stall the UI for the full grace window. If the main
    // process exits before this thread finishes, the server's own parent
    // watchdog (desktop/server-launcher.cjs) exits it within ~1 s, so no
    // orphan is left behind either way.
    thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            match child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) => thread::sleep(Duration::from_millis(50)),
                Err(_) => return,
            }
        }

        unsafe {
            libc::kill(-(pid as i32), libc::SIGKILL);
        }
        let _ = child.kill();
        let _ = child.wait();
    });
}

impl Drop for DesktopServer {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(all(test, feature = "custom-protocol"))]
mod tests {
    use super::*;
    #[cfg(windows)]
    use std::os::windows::process::CommandExt as _;
    use std::{
        sync::{Arc, Barrier},
        thread,
        time::{Duration, Instant},
    };

    pub(crate) fn node(script: &str) -> Command {
        let mut command = Command::new(
            std::env::var_os("PI_RECOVERY_TEST_NODE").unwrap_or_else(|| "node".into()),
        );
        command
            .args(["-e", script])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }
        #[cfg(windows)]
        command.creation_flags(CREATE_NO_WINDOW);
        command
    }

    fn dead_server(command: Command) -> DesktopServer {
        let mut child = node("process.exit(17)").spawn().unwrap();
        assert_eq!(child.wait().unwrap().code(), Some(17));
        DesktopServer::restartable(ServerProcess::detached(child), command)
    }

    #[test]
    fn restart_reuses_launch_environment_but_rotates_instance_identity() {
        let mut command = node("process.exit(process.env.PI_DESKTOP_INSTANCE_ID === 'fresh' && process.env.PORT === '38471' && process.env.PI_DESKTOP_API_TOKEN === 'test-token' ? 0 : 42)");
        command
            .env("PORT", "38471")
            .env("PI_DESKTOP_API_TOKEN", "test-token")
            .env(crate::DESKTOP_INSTANCE_ID_ENV, "old");
        let server = dead_server(command);
        assert_eq!(server.restart("fresh").unwrap(), RestartResult::Started);
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if let Some(status) = server.try_wait_child().unwrap() {
                assert!(status.success());
                break;
            }
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn a_live_server_is_never_replaced_even_if_http_does_not_answer() {
        let mut command = node("setInterval(() => {}, 1000)");
        let child = command.spawn().unwrap();
        let server = DesktopServer::restartable(ServerProcess::detached(child), command);
        assert_eq!(
            server.restart("new").unwrap_err().kind(),
            io::ErrorKind::WouldBlock
        );
        assert!(server.try_wait_child().unwrap().is_none());
        server.stop();
        assert_eq!(server.restart("new").unwrap(), RestartResult::Stopped);
    }

    #[test]
    fn install_pause_blocks_spawn_and_failed_attempt_cleanup_until_released() {
        let server = dead_server(node("setInterval(() => {}, 1000)"));
        let pause = server.pause_recovery();
        assert_eq!(server.restart("new").unwrap(), RestartResult::Paused);
        assert!(!server.abandon_recovery());
        drop(pause); // installation failed
        assert_eq!(server.restart("new").unwrap(), RestartResult::Started);
        assert!(server.is_running_instance("new"));
        server.pause_recovery().commit(); // installation succeeded: await relaunch
        assert!(server.recovery_paused());
        assert!(!server.is_running_instance("new"));
        assert_eq!(server.restart("newer").unwrap(), RestartResult::Paused);
        server.stop(); // Windows on_before_exit overrides a committed pause
        assert_eq!(server.restart("newer").unwrap(), RestartResult::Stopped);
    }

    #[test]
    fn a_failed_recovery_can_retry_but_intentional_shutdown_is_terminal() {
        let server = dead_server(node("setInterval(() => {}, 1000)"));
        assert_eq!(server.restart("attempt1").unwrap(), RestartResult::Started);
        assert!(server.is_running_instance("attempt1"));
        assert!(server.abandon_recovery());
        assert!(!server.is_stopping());
        assert_eq!(server.restart("attempt2").unwrap(), RestartResult::Started);
        assert!(
            !server.is_running_instance("attempt1"),
            "stale UI callbacks must not navigate"
        );
        assert!(server.is_running_instance("attempt2"));
        server.stop();
        assert!(!server.is_running_instance("attempt2"));
        assert_eq!(server.restart("late").unwrap(), RestartResult::Stopped);
        assert!(server.state.lock().unwrap().child.is_none());
    }

    #[test]
    fn failed_update_cleanup_never_reenables_a_concurrent_real_quit() {
        let server = dead_server(node("setInterval(() => {}, 1000)"));
        assert_eq!(
            server.restart("before-update").unwrap(),
            RestartResult::Started
        );
        let pause = server.pause_recovery();
        server.stop_for_update();
        server.stop();
        drop(pause);
        assert!(server.is_stopping());
        assert_eq!(server.restart("late").unwrap(), RestartResult::Stopped);
    }

    #[test]
    fn install_pause_and_navigation_commit_are_serialized_without_losing_pending_reload() {
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            mpsc,
        };
        let server = Arc::new(dead_server(node("setInterval(() => {}, 1000)")));
        server.restart("verified").unwrap();
        let pending = Arc::new(AtomicBool::new(true));

        // Pause wins: a queued UI callback must not run or consume pending.
        let pause = server.pause_recovery();
        let barrier = Arc::new(Barrier::new(2));
        let worker = Arc::clone(&server);
        let waiting = Arc::clone(&pending);
        let ready = Arc::clone(&barrier);
        let navigation = thread::spawn(move || {
            ready.wait();
            worker.with_running_instance("verified", || waiting.store(false, Ordering::SeqCst))
        });
        barrier.wait();
        assert!(navigation.join().unwrap().is_none());
        assert!(pending.load(Ordering::SeqCst));
        drop(pause);

        // Navigation wins: installation cannot acquire its pause halfway
        // between the predicate and actual navigation submission.
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let worker = Arc::clone(&server);
        let waiting = Arc::clone(&pending);
        let navigation = thread::spawn(move || {
            worker.with_running_instance("verified", || {
                entered_tx.send(()).unwrap();
                release_rx.recv().unwrap();
                waiting.store(false, Ordering::SeqCst);
            })
        });
        entered_rx.recv().unwrap();
        let (paused_tx, paused_rx) = mpsc::channel();
        let worker = Arc::clone(&server);
        let barrier = Arc::new(Barrier::new(2));
        let ready = Arc::clone(&barrier);
        let installer = thread::spawn(move || {
            ready.wait();
            let pause = worker.pause_recovery();
            paused_tx.send(()).unwrap();
            pause.commit();
        });
        barrier.wait();
        assert!(matches!(
            paused_rx.try_recv(),
            Err(mpsc::TryRecvError::Empty)
        ));
        release_tx.send(()).unwrap();
        assert!(navigation.join().unwrap().is_some());
        paused_rx.recv().unwrap();
        installer.join().unwrap();
        assert!(!pending.load(Ordering::SeqCst));
        assert!(server.recovery_paused());
        server.stop();
    }

    #[test]
    fn concurrent_quit_cannot_miss_an_in_flight_replacement() {
        for _ in 0..8 {
            let server = Arc::new(dead_server(node("setInterval(() => {}, 1000)")));
            let barrier = Arc::new(Barrier::new(2));
            let runner = Arc::clone(&server);
            let ready = Arc::clone(&barrier);
            let restart = thread::spawn(move || {
                ready.wait();
                runner.restart("racing").unwrap()
            });
            barrier.wait();
            server.stop();
            let result = restart.join().unwrap();
            assert!(matches!(
                result,
                RestartResult::Started | RestartResult::Stopped
            ));
            assert!(server.is_stopping());
            assert!(server.state.lock().unwrap().child.is_none());
            assert_eq!(server.restart("late").unwrap(), RestartResult::Stopped);
        }
    }
}

#[cfg(all(test, windows))]
mod windows_job_tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::os::windows::process::CommandExt;
    use windows_sys::Win32::{
        Foundation::WAIT_OBJECT_0,
        System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE},
    };

    #[test]
    fn stop_reaps_the_entire_windows_server_job() {
        // Mirror the launcher's ready byte, then start a long-lived grandchild.
        // Both fixtures self-expire even if an assertion fails.
        let mut command = Command::new("node.exe");
        command
            .creation_flags(0x0800_0000)
            .stdout(Stdio::piped())
            .arg("-e")
            .arg(
                r#"
                const ready = Buffer.alloc(1);
                require('node:fs').readSync(0, ready, 0, 1, null);
                if (ready[0] !== 1) process.exit(2);
                const child = require('node:child_process').spawn(
                    process.execPath, ['-e', 'setTimeout(() => {}, 15000)'],
                    { stdio: 'ignore', windowsHide: true }
                );
                console.log(child.pid);
            "#,
            );
        let server = DesktopServer::spawn(&mut command).unwrap();
        let stdout = {
            let mut state = server.state.lock().unwrap();
            let process = state.child.as_mut().unwrap();
            assert!(process.job.is_some());
            process.child.stdout.take().unwrap()
        };
        let pid = BufReader::new(stdout)
            .lines()
            .next()
            .unwrap()
            .unwrap()
            .parse::<u32>()
            .unwrap();
        // SAFETY: request only wait access and take ownership of the returned handle.
        let raw = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
        assert!(!raw.is_null());
        let grandchild = unsafe { OwnedHandle::from_raw_handle(raw) };
        assert!(server.try_wait_child().unwrap().is_none());
        server.stop();
        server.stop();
        // SAFETY: grandchild owns the handle throughout this bounded wait.
        assert_eq!(
            unsafe { WaitForSingleObject(grandchild.as_raw_handle(), 5000) },
            WAIT_OBJECT_0
        );
    }
}
