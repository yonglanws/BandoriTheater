//! Lock-free abort signalling for a running pipe session.
//!
//! `abort_now()` only flips an `AtomicBool` — it never takes the session mutex,
//! so a worker blocked on `SyncSender::send` can always be cancelled without
//! deadlocking (the writer notices the flag on its next poll and tears the
//! FFmpeg child down). Optional `on_abort` callbacks let a pipe session kill
//! its FFmpeg child directly from `abort_now()`, which closes the kernel pipe
//! read end and wakes a writer thread blocked inside `stdin.write_all`.

use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

struct AbortShared {
    flag: AtomicBool,
    callbacks: Mutex<Vec<Arc<dyn Fn() + Send + Sync>>>,
}

impl Default for AbortShared {
    fn default() -> Self {
        Self {
            flag: AtomicBool::new(false),
            callbacks: Mutex::new(Vec::new()),
        }
    }
}

/// Lock-free abort flag shared between the session and its writer thread.
#[derive(Clone, Default)]
pub struct PipeAbortHandle {
    inner: Arc<AbortShared>,
}

impl fmt::Debug for PipeAbortHandle {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PipeAbortHandle")
            .field("aborted", &self.is_aborted())
            .finish()
    }
}

impl PipeAbortHandle {
    /// Create a fresh (not aborted) handle.
    pub fn new() -> Self {
        Self::default()
    }

    /// Signal an abort. Sets the atomic flag first (lock-free), then runs any
    /// registered `on_abort` callbacks outside the registry mutex.
    pub fn abort_now(&self) {
        self.inner.flag.store(true, Ordering::SeqCst);
        let callbacks: Vec<Arc<dyn Fn() + Send + Sync>> = self
            .inner
            .callbacks
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .cloned()
            .collect();
        for cb in callbacks {
            cb();
        }
    }

    /// True once [`Self::abort_now`] has been called.
    pub fn is_aborted(&self) -> bool {
        self.inner.flag.load(Ordering::SeqCst)
    }

    /// Clear the flag (only used when a session is reused for a retry).
    pub fn reset(&self) {
        self.inner.flag.store(false, Ordering::SeqCst);
    }

    /// Register a callback invoked when `abort_now()` fires. If the flag is
    /// already set, the callback runs immediately before returning.
    pub fn on_abort<F>(&self, callback: F)
    where
        F: Fn() + Send + Sync + 'static,
    {
        let callback: Arc<dyn Fn() + Send + Sync> = Arc::new(callback);
        {
            let mut cbs = self
                .inner
                .callbacks
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            cbs.push(Arc::clone(&callback));
        }
        if self.is_aborted() {
            callback();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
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

    #[test]
    fn callbacks_fire_once_per_abort_and_immediately_when_already_aborted() {
        let handle = PipeAbortHandle::new();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_clone = Arc::clone(&hits);
        handle.on_abort(move || {
            hits_clone.fetch_add(1, Ordering::SeqCst);
        });
        assert_eq!(hits.load(Ordering::SeqCst), 0);
        handle.abort_now();
        assert_eq!(hits.load(Ordering::SeqCst), 1);

        // Late registration on an already-aborted handle fires immediately.
        let hits_late = Arc::clone(&hits);
        handle.on_abort(move || {
            hits_late.fetch_add(10, Ordering::SeqCst);
        });
        assert_eq!(hits.load(Ordering::SeqCst), 11);
    }
}
