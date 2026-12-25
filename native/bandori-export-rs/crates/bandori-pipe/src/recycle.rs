//! Bounded frame / recycle channels and the [`PipeBuf`] buffer type.
//!
//! The writer thread hands every consumed buffer back through a bounded recycle
//! channel (`QUEUED_FRAMES + 2 = 10` slots) so the producer never re-allocates
//! 3.11 MB NV12 frames. When the recycle channel is full the buffer is simply
//! dropped (`try_send`) — the producer never blocks on a recycle.

use std::sync::Arc;
use std::sync::mpsc::{Receiver, SyncSender, TrySendError, sync_channel};

/// Bounded depth of the frame channel (frames in flight between producer and
/// the FFmpeg stdin writer).
pub const QUEUED_FRAMES: usize = 8;

/// Bounded depth of the recycle channel (`QUEUED_FRAMES + 2`).
pub const RECYCLE_SLOTS: usize = QUEUED_FRAMES + 2;

/// A frame buffer that is either owned or a zero-copy slice of a shared `Arc`.
///
/// `Shared` is what the WebSocket bridge hands over (the received `Arc<Vec<u8>>`
/// plus the 16-byte header offset) so no copy happens on the hot path.
#[derive(Debug, Clone)]
pub enum PipeBuf {
    Owned(Vec<u8>),
    Shared {
        data: Arc<Vec<u8>>,
        offset: usize,
    },
}

impl PipeBuf {
    /// Wrap an owned buffer.
    pub fn owned(data: Vec<u8>) -> Self {
        PipeBuf::Owned(data)
    }

    /// Borrow `data` starting at `offset` (clamped to the buffer length).
    pub fn shared(data: Arc<Vec<u8>>, offset: usize) -> Self {
        let offset = offset.min(data.len());
        PipeBuf::Shared { data, offset }
    }

    /// The frame bytes.
    pub fn as_slice(&self) -> &[u8] {
        match self {
            PipeBuf::Owned(data) => data.as_slice(),
            PipeBuf::Shared { data, offset } => &data[*offset..],
        }
    }

    /// Frame length in bytes.
    pub fn len(&self) -> usize {
        self.as_slice().len()
    }

    /// True when the frame is empty.
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// True for the zero-copy `Shared` variant.
    pub fn is_shared(&self) -> bool {
        matches!(self, PipeBuf::Shared { .. })
    }

    /// Byte offset of the frame inside the backing buffer.
    pub fn offset(&self) -> usize {
        match self {
            PipeBuf::Owned(_) => 0,
            PipeBuf::Shared { offset, .. } => *offset,
        }
    }

    /// Reclaim the backing `Vec<u8>` for reuse.
    ///
    /// Only owned buffers and uniquely-owned `Shared` buffers at offset `0` can
    /// be recycled — anything still referenced elsewhere is dropped instead.
    pub fn into_recyclable(self) -> Option<Vec<u8>> {
        match self {
            PipeBuf::Owned(data) => Some(data),
            PipeBuf::Shared { data, offset } if offset == 0 => Arc::try_unwrap(data).ok(),
            PipeBuf::Shared { .. } => None,
        }
    }
}

/// Sending half of the bounded recycle channel.
pub struct RecycleSender {
    tx: SyncSender<Vec<u8>>,
    capacity: usize,
}

/// Receiving half of the bounded recycle channel.
pub struct RecycleReceiver {
    rx: Receiver<Vec<u8>>,
    capacity: usize,
}

impl RecycleSender {
    /// Hand a consumed buffer back. Returns `false` when the channel is full
    /// (the buffer is dropped — never blocks).
    pub fn try_recycle(&self, buf: Vec<u8>) -> bool {
        match self.tx.try_send(buf) {
            Ok(()) => true,
            Err(TrySendError::Full(_)) | Err(TrySendError::Disconnected(_)) => false,
        }
    }

    /// Recycle a [`PipeBuf`] when it is reclaimable.
    pub fn recycle_buf(&self, buf: PipeBuf) -> bool {
        match buf.into_recyclable() {
            Some(data) => self.try_recycle(data),
            None => false,
        }
    }

    /// Channel capacity.
    pub fn capacity(&self) -> usize {
        self.capacity
    }
}

impl RecycleReceiver {
    /// Take a recycled buffer, if any is waiting.
    pub fn try_take(&self) -> Option<Vec<u8>> {
        self.rx.try_recv().ok()
    }

    /// Take a recycled buffer or allocate a fresh one with `min_len` capacity.
    pub fn take_or_alloc(&self, min_len: usize) -> Vec<u8> {
        match self.try_take() {
            Some(mut buf) => {
                buf.clear();
                if buf.capacity() < min_len {
                    buf.reserve(min_len - buf.capacity());
                }
                buf
            }
            None => Vec::with_capacity(min_len),
        }
    }

    /// Channel capacity.
    pub fn capacity(&self) -> usize {
        self.capacity
    }
}

/// Create the bounded recycle channel (default [`RECYCLE_SLOTS`]).
pub fn recycle_channel(capacity: usize) -> (RecycleSender, RecycleReceiver) {
    let capacity = capacity.max(1);
    let (tx, rx) = sync_channel(capacity);
    (
        RecycleSender { tx, capacity },
        RecycleReceiver { rx, capacity },
    )
}

/// Create the bounded frame channel (`QUEUED_FRAMES`).
pub fn frame_channel() -> (SyncSender<PipeBuf>, Receiver<PipeBuf>) {
    sync_channel(QUEUED_FRAMES)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn channel_depths_match_the_contract() {
        assert_eq!(QUEUED_FRAMES, 8);
        assert_eq!(RECYCLE_SLOTS, 10);
        assert_eq!(RECYCLE_SLOTS, QUEUED_FRAMES + 2);
    }

    #[test]
    fn owned_buffers_expose_their_bytes() {
        let buf = PipeBuf::owned(vec![1, 2, 3, 4]);
        assert_eq!(buf.as_slice(), &[1, 2, 3, 4]);
        assert_eq!(buf.len(), 4);
        assert!(!buf.is_empty());
        assert!(!buf.is_shared());
        assert_eq!(buf.offset(), 0);
    }

    #[test]
    fn shared_buffers_skip_the_header_offset_without_copying() {
        let data = Arc::new(vec![0u8; 16 + 8]);
        let buf = PipeBuf::shared(data.clone(), 16);
        assert!(buf.is_shared());
        assert_eq!(buf.offset(), 16);
        assert_eq!(buf.len(), 8);
        assert_eq!(buf.as_slice(), &[0u8; 8]);
    }

    #[test]
    fn shared_offset_is_clamped_to_the_buffer_length() {
        let data = Arc::new(vec![7u8; 4]);
        let buf = PipeBuf::shared(data, 999);
        assert_eq!(buf.len(), 0);
        assert!(buf.is_empty());
    }

    #[test]
    fn into_recyclable_accepts_owned_and_unique_shared_at_offset_zero() {
        let owned = PipeBuf::owned(vec![1, 2, 3]);
        assert_eq!(owned.into_recyclable(), Some(vec![1, 2, 3]));

        // A uniquely-owned `Arc` at offset 0 can be reclaimed.
        let unique = PipeBuf::shared(Arc::new(vec![9u8; 16]), 0);
        assert_eq!(unique.into_recyclable(), Some(vec![9u8; 16]));

        // Still referenced elsewhere -> cannot be reclaimed.
        let data = Arc::new(vec![9u8; 16]);
        let shared = PipeBuf::shared(data.clone(), 0);
        assert!(shared.into_recyclable().is_none());
        drop(data);

        // Non-zero offset is never recycled.
        let data = Arc::new(vec![1u8; 32]);
        let offset = PipeBuf::shared(data, 16);
        assert!(offset.into_recyclable().is_none());
    }

    #[test]
    fn recycle_channel_is_bounded_and_never_blocks() {
        let (tx, rx) = recycle_channel(RECYCLE_SLOTS);
        assert_eq!(tx.capacity(), RECYCLE_SLOTS);
        assert_eq!(rx.capacity(), RECYCLE_SLOTS);

        for i in 0..RECYCLE_SLOTS {
            assert!(tx.try_recycle(vec![i as u8; 8]), "slot {i} should fit");
        }
        // The (N+1)-th buffer is dropped instead of blocking.
        assert!(!tx.try_recycle(vec![0u8; 8]));

        let mut taken = 0usize;
        while rx.try_take().is_some() {
            taken += 1;
        }
        assert_eq!(taken, RECYCLE_SLOTS);
        assert!(rx.try_take().is_none());
    }

    #[test]
    fn take_or_alloc_reuses_buffers_and_grows_when_needed() {
        let (tx, rx) = recycle_channel(4);
        let mut buf = rx.take_or_alloc(1024);
        assert!(buf.capacity() >= 1024);
        buf.extend_from_slice(&[1, 2, 3]);
        assert!(tx.try_recycle(buf));

        let reused = rx.take_or_alloc(1024);
        assert!(reused.is_empty(), "recycled buffer must be cleared");
        assert!(reused.capacity() >= 1024);

        let grown = rx.take_or_alloc(4096);
        assert!(grown.capacity() >= 4096);
    }

    #[test]
    fn recycle_buf_skips_non_reclaimable_buffers() {
        let (tx, _rx) = recycle_channel(2);
        assert!(tx.recycle_buf(PipeBuf::owned(vec![1, 2, 3])));

        let data = Arc::new(vec![0u8; 8]);
        let shared = PipeBuf::shared(data.clone(), 4);
        assert!(!tx.recycle_buf(shared));

        let unique = PipeBuf::shared(data, 0);
        assert!(tx.recycle_buf(unique));
    }

    #[test]
    fn frame_channel_holds_exactly_queued_frames() {
        let (tx, rx) = frame_channel();
        for _ in 0..QUEUED_FRAMES {
            assert!(tx.try_send(PipeBuf::owned(vec![0u8; 4])).is_ok());
        }
        assert!(
            tx.try_send(PipeBuf::owned(vec![0u8; 4])).is_err(),
            "frame channel must be bounded to QUEUED_FRAMES"
        );
        let mut count = 0;
        while rx.try_recv().is_ok() {
            count += 1;
        }
        assert_eq!(count, QUEUED_FRAMES);
    }

    #[test]
    fn recycling_works_across_threads() {
        let (tx, rx) = recycle_channel(RECYCLE_SLOTS);
        let handle = std::thread::spawn(move || {
            for i in 0..4u8 {
                assert!(tx.try_recycle(vec![i; 16]));
            }
        });
        handle.join().unwrap();
        let mut seen = 0;
        while let Some(buf) = rx.try_take() {
            assert_eq!(buf.len(), 16);
            seen += 1;
        }
        assert_eq!(seen, 4);
    }
}
