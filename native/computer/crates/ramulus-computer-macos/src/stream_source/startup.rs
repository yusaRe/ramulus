// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus

//! ScreenCaptureKit's synchronous completion wrappers can wait indefinitely,
//! even after the delegate reports a failure. Neither start nor late teardown
//! may run on a Tokio worker or keep Tokio's blocking pool alive on shutdown.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{anyhow, Result};
use objc2::rc::autoreleasepool;
use screencapturekit::error::SCStreamErrorCode;
use tokio::sync::{oneshot, Notify};

use crate::capture::NativeCaptureGate;

// Bound pending native calls independently of the screenshot gates. Accepted
// sources return their slot, so this does not cap the number of viewers.
pub(super) static STARTS: [NativeCaptureGate; 4] = [const { NativeCaptureGate::new() }; 4];
pub(super) const START_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Default)]
pub(super) struct StartSignal {
    cancelled: AtomicBool,
    interrupted: Notify,
    connection_lost: OnceLock<Instant>,
    terminal: AtomicBool,
}

impl StartSignal {
    pub(super) fn interrupt(&self, code: Option<SCStreamErrorCode>) {
        if matches!(code, Some(SCStreamErrorCode::FailedApplicationConnectionInterrupted)) {
            self.connection_lost.get_or_init(Instant::now);
        } else {
            // Includes user stop, permission denial, a vanished target and unknown errors.
            self.terminal.store(true, Ordering::Release);
        }
        self.cancelled.store(true, Ordering::Release);
        self.interrupted.notify_one();
    }

    pub(super) fn cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }
}

/// Carry the budget across replacement streams. A start that succeeds and immediately
/// loses its connection must consume an attempt too.
#[derive(Default, Clone, Copy)]
pub(super) struct Recovery {
    attempts: usize,
    last_attempt: Option<Instant>,
}

impl Recovery {
    fn due(&self, signal: &StartSignal, now: Instant) -> bool {
        let Some(&lost) = signal.connection_lost.get() else {
            return false;
        };
        let Some(&delay) = [250, 1_000, 4_000].get(self.attempts) else {
            return false;
        };
        !signal.terminal.load(Ordering::Acquire)
            && now.saturating_duration_since(self.last_attempt.unwrap_or(lost).max(lost))
                >= Duration::from_millis(delay)
    }

    pub(super) fn begin(&mut self) {
        self.attempts += 1;
        self.last_attempt = Some(Instant::now());
    }
}

/// Dropping the only sender instructs the owning thread to stop the source.
/// This also covers cancellation after start, before the engine publishes it.
pub(super) struct Owner {
    signal: Arc<StartSignal>,
    adopt: Option<mpsc::Sender<()>>,
    stopped: oneshot::Receiver<Result<()>>,
}

impl Owner {
    pub(super) fn interrupted(&self) -> bool {
        self.signal.cancelled()
    }

    pub(super) fn signal_terminated(&self) -> bool {
        self.signal.terminal.load(Ordering::Acquire)
    }

    pub(super) fn recovery_due(&self, recovery: &Recovery) -> bool {
        recovery.due(&self.signal, Instant::now())
    }

    fn release(&mut self) {
        self.signal.cancelled.store(true, Ordering::Release);
        self.adopt.take();
    }

    pub(super) async fn stop(mut self) -> Result<()> {
        self.release();
        (&mut self.stopped)
            .await
            .map_err(|_| anyhow!("capture worker exited before stop"))?
    }
}

impl Drop for Owner {
    fn drop(&mut self) {
        self.release();
    }
}

/// The worker owns teardown until it finishes. On error or cancellation only
/// the worker can release the start permit, even if Apple's callback never runs.
pub(super) async fn open<T, F, C>(
    gates: &'static [NativeCaptureGate],
    timeout: Duration,
    start: F,
    validate: impl FnOnce(&T) -> Result<()>,
) -> Result<(T, Owner)>
where
    T: Send + 'static,
    F: FnOnce(Arc<StartSignal>) -> Result<(T, C)> + Send + 'static,
    C: FnOnce() -> Result<()> + 'static,
{
    let permit = gates
        .iter()
        .find_map(|gate| gate.try_acquire().ok())
        .ok_or_else(|| anyhow!("ScreenCaptureKit stream startup busy"))?;
    let (result, ready) = oneshot::channel();
    let (adopt, commands) = mpsc::channel();
    let (stopped, done) = oneshot::channel();
    let signal = Arc::new(StartSignal::default());
    let owner = Owner {
        signal: Arc::clone(&signal),
        adopt: Some(adopt),
        stopped: done,
    };
    let runtime = tokio::runtime::Handle::try_current()?;
    let deadline = tokio::time::Instant::now() + timeout;
    std::thread::Builder::new()
        .name("ramulus-sck-stream".into())
        .spawn(move || {
            let _runtime = runtime.enter();
            let opened = autoreleasepool(|_| start(signal));
            let (candidate, cleanup) = match opened {
                Ok(pair) => pair,
                Err(err) => {
                    drop(permit);
                    let _ = result.send(Err(err));
                    return;
                }
            };
            if result.send(Ok(candidate)).is_ok() && commands.recv().is_ok() {
                drop(permit);
                // The sender only lives as long as the adopted source.
                let _ = commands.recv();
            }
            let _ = stopped.send(autoreleasepool(|_| cleanup()));
        })?;

    let candidate = tokio::select! {
        biased;
        _ = owner.signal.interrupted.notified() => return Err(anyhow!("ScreenCaptureKit interrupted during startup")),
        _ = tokio::time::sleep_until(deadline) => return Err(anyhow!("ScreenCaptureKit stream startup timed out")),
        result = ready => result.map_err(|_| anyhow!("capture worker exited before startup"))??,
    };
    validate(&candidate)?;
    if owner.signal.cancelled() || tokio::time::Instant::now() >= deadline {
        return Err(anyhow!("ScreenCaptureKit stream startup expired"));
    }
    owner
        .adopt
        .as_ref()
        .expect("new capture owner")
        .send(())
        .map_err(|_| anyhow!("capture worker exited"))?;
    Ok((candidate, owner))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::time::timeout;

    // Blocking fakes have their own wall-clock watchdog independent of Tokio.
    const WATCHDOG: Duration = Duration::from_secs(4);

    #[test]
    fn recovery_only_retries_transient_disconnects_with_a_bounded_backoff() {
        let signal = StartSignal::default();
        let mut recovery = Recovery::default();
        let later = Instant::now() + Duration::from_secs(30);
        assert!(!recovery.due(&signal, later));
        signal.interrupt(Some(SCStreamErrorCode::FailedApplicationConnectionInterrupted));
        for delay in [250, 1_000, 4_000] {
            let start = recovery.last_attempt.unwrap_or(*signal.connection_lost.get().unwrap());
            assert!(!recovery.due(&signal, start + Duration::from_millis(delay - 1)));
            assert!(recovery.due(&signal, start + Duration::from_millis(delay)));
            recovery.begin();
        }
        assert!(!recovery.due(&signal, later));
        for code in [
            Some(SCStreamErrorCode::UserStopped),
            Some(SCStreamErrorCode::UserDeclined),
            None,
        ] {
            let signal = StartSignal::default();
            signal.interrupt(code);
            signal.interrupt(Some(SCStreamErrorCode::FailedApplicationConnectionInterrupted));
            assert!(!Recovery::default().due(&signal, later));
        }
    }

    async fn wait_for_slot(gates: &'static [NativeCaptureGate]) {
        timeout(WATCHDOG, async {
            while gates[0].try_acquire().is_err() {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        })
        .await
        .expect("capture worker leaked its permit");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn stalled_start_times_out_then_rejects_retries_until_late_stop_finishes() {
        static SLOTS: [NativeCaptureGate; 1] = [NativeCaptureGate::new()];
        let (release, blocked) = mpsc::channel();
        let (finish, stopping) = mpsc::channel();
        let (starting, entered) = oneshot::channel();
        let (cleaning, cleanup) = oneshot::channel();
        let tid = std::thread::current().id();
        let launch = tokio::spawn(open(
            &SLOTS,
            Duration::from_millis(100),
            move |state| {
                assert_ne!(std::thread::current().id(), tid);
                starting.send(()).unwrap();
                blocked.recv_timeout(WATCHDOG).unwrap();
                assert!(state.cancelled());
                Ok(((), move || {
                    cleaning.send(()).unwrap();
                    stopping.recv_timeout(WATCHDOG).unwrap();
                    Ok(())
                }))
            },
            |_| panic!("late candidate published"),
        ));
        entered.await.unwrap();
        // The single control worker can run while the native call is parked.
        assert!(!launch.is_finished());
        let result = timeout(WATCHDOG, launch).await.unwrap().unwrap();
        assert!(result.is_err_and(|e| e.to_string().contains("timed out")));
        for _ in 0..8 {
            let retry = open(&SLOTS, WATCHDOG, |_| Ok(((), || Ok(()))), |_| Ok(())).await;
            assert!(retry.is_err_and(|e| e.to_string().contains("busy")));
        }
        release.send(()).unwrap();
        timeout(WATCHDOG, cleanup).await.unwrap().unwrap();
        assert!(SLOTS[0].try_acquire().is_err());
        finish.send(()).unwrap();
        wait_for_slot(&SLOTS).await;
        let (value, owner) = open(&SLOTS, WATCHDOG, |_| Ok((42, || Ok(()))), |_| Ok(()))
            .await
            .unwrap();
        assert_eq!(value, 42);
        owner.stop().await.unwrap();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn delegate_error_or_cancel_wakes_waiter_without_waiting_for_ffi() {
        static SLOTS: [NativeCaptureGate; 1] = [NativeCaptureGate::new()];
        for interrupt in [true, false] {
            let (ready, entered) = oneshot::channel();
            let (release, blocked) = mpsc::channel();
            let (finished, cleaned) = oneshot::channel();
            let launch = tokio::spawn(open(
                &SLOTS,
                WATCHDOG,
                move |signal| {
                    ready.send(Arc::clone(&signal)).ok().unwrap();
                    blocked.recv_timeout(WATCHDOG).unwrap();
                    Ok(((), move || {
                        finished.send(()).unwrap();
                        Ok(())
                    }))
                },
                |_| panic!("retired stream reached publication"),
            ));
            let signal = entered.await.unwrap();
            if interrupt {
                signal.interrupt(None);
                let result = timeout(Duration::from_secs(2), launch).await.unwrap().unwrap();
                assert!(result.is_err_and(|e| e.to_string().contains("interrupted")));
            } else {
                launch.abort();
                assert!(launch.await.is_err_and(|e| e.is_cancelled()));
            }
            assert!(signal.cancelled());
            assert!(SLOTS[0].try_acquire().is_err());
            release.send(()).unwrap();
            timeout(WATCHDOG, cleaned).await.unwrap().unwrap();
            wait_for_slot(&SLOTS).await;
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn rejected_candidate_and_abandoned_owner_retire_on_worker() {
        static SLOTS: [NativeCaptureGate; 1] = [NativeCaptureGate::new()];
        for reject in [true, false] {
            let (stopped, cleaned) = oneshot::channel();
            let caller = std::thread::current().id();
            let result = open(
                &SLOTS,
                WATCHDOG,
                move |_| {
                    Ok(((), move || {
                        assert_ne!(std::thread::current().id(), caller);
                        stopped.send(()).unwrap();
                        Ok(())
                    }))
                },
                |_| if reject { Err(anyhow!("policy changed")) } else { Ok(()) },
            )
            .await;
            assert_eq!(result.is_err(), reject);
            drop(result);
            timeout(WATCHDOG, cleaned).await.unwrap().unwrap();
            wait_for_slot(&SLOTS).await;
        }
    }
}
