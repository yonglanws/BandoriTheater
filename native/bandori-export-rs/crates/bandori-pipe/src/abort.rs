//! Lock-free abort signalling for a running pipe session.
//!
//! `abort_now()` only flips an `AtomicBool` — it never takes the session mutex,
//! so a worker blocked on `SyncSender::send` can always be cancelled without
//! deadlocking (the writer notices the flag on its next poll and tears the
//! FFmpeg child down).

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

/// Lock-free abort flag shared between the session and its writer thread.
#[derive(Debug, Clone, Default)]
pub struct PipeAbortHandle {
    flag: Arc<AtomicBool>,
}

impl PipeAbortHandle {
    /// Create a fresh (not aborted) handle.
    pub fn new() -> Self {
        Self {
            flag: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Signal an abort. Lock-free — safe to call from any thread.
    pub fn abort_now(&self) {
        self.flag.store(true, Ordering::SeqCst);
    }

    /// True once [`Self::abort_now`] has been called.
    pub fn is_aborted(&self) -> bool {
        self.flag.load(Ordering::SeqCst)
    }

    /// Clear the flag (only used when a session is reused for a retry).
    pub fn reset(&self) {
        self.flag.store(false, Ordering::SeqCst);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[test]
    fn handle_starts_unaborted_and_flips_once() {
        let handle = PipeAbortHandle::new();
        assert!(!handle.is_aborted());
        handle.abort_now();
        assert!(handle.is_aborted());
        handle.reset();
        assert!(!handle.is_aborted());
    }

    #[test]
    fn clones_share_the_same_flag() {
        let handle = PipeAbortHandle::new();
        let clone = handle.clone();
        clone.abort_now();
        assert!(handle.is_aborted());
    }

    #[test]
    fn abort_from_another_thread_is_visible_immediately() {
        let handle = PipeAbortHandle::new();
        let remote = handle.clone();
        let started = Instant::now();
        let thread = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(5));
            remote.abort_now();
        });
        while !handle.is_aborted() {
            assert!(
                started.elapsed() < Duration::from_secs(5),
                "abort flag was never observed"
            );
            std::thread::yield_now();
        }
        thread.join().unwrap();
        assert!(handle.is_aborted());
    }

    #[test]
    fn default_handle_is_not_aborted() {
        assert!(!PipeAbortHandle::default().is_aborted());
    }
}
