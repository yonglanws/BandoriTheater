//! `bandori-pipe` — the raw frame pipe engine.
//!
//! * [`format`] — [`PipeFormat`] (`Nv12` / `I420` / `Rgba`) and frame-size math
//! * [`recycle`] — `QUEUED_FRAMES = 8` bounded frame channel, the bounded
//!   recycle channel (`QUEUED_FRAMES + 2 = 10`) and [`PipeBuf`]
//! * [`abort`] — the lock-free [`PipeAbortHandle`]
//! * [`session`] — [`PipeSession`], the FFmpeg child stdin writer with graceful
//!   finish / abort semantics

pub mod abort;
pub mod format;
pub mod recycle;
pub mod session;

pub use abort::PipeAbortHandle;
pub use format::PipeFormat;
pub use recycle::{
    PipeBuf, QUEUED_FRAMES, RECYCLE_SLOTS, RecycleReceiver, RecycleSender, frame_channel,
    recycle_channel,
};
pub use session::{PipeReport, PipeSession, PipeSessionOptions, pipe_ffmpeg_args};

/// Crate name reported by `version`.
pub const CRATE_NAME: &str = "bandori-pipe";
