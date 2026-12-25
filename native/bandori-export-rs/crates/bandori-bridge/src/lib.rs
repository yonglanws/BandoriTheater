//! `bandori-bridge` — the `/bridge/rs-stream` wire contract.
//!
//! * [`frame`] — the 16-byte little-endian binary frame header (kinds 1–4)
//! * [`auth`] — `x-bandori-bridge-token` / `?token=` verification with a
//!   constant-time comparison

pub mod auth;
pub mod frame;

pub use auth::{
    BRIDGE_PIPE_TOKEN_HEX_LENGTH, BRIDGE_RS_STREAM_PATH, BRIDGE_TOKEN_BYTES, BRIDGE_TOKEN_HEADER,
    BRIDGE_TOKEN_HEX_LENGTH, BRIDGE_TOKEN_QUERY_PARAM, DEFAULT_REJECT_PORT, authorize_bridge_request,
    constant_time_eq, extract_token, generate_token_hex, header_token, hex_decode, hex_encode,
    query_token, verify_bridge_token,
};
pub use frame::{
    BRIDGE_APPEND_OFFSET, BRIDGE_DEFAULT_CHUNK_BYTES, BRIDGE_HEADER_BYTES, BridgeFrameHeader,
    CHUNK_FLAG_FIRST, CHUNK_FLAG_LAST, KIND_PIPE_FRAME, KIND_PIPE_FRAME_CHUNK, KIND_REPEAT_FRAME,
    KIND_WRITE_FILE_AT, PIPE_FLAG_DEDUP, encode_bridge_header, encode_bridge_packet,
    is_bridge_frame_kind, parse_bridge_header, parse_bridge_packet,
};

/// Crate name reported by `version`.
pub const CRATE_NAME: &str = "bandori-bridge";
