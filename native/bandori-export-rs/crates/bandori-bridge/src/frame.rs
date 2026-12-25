//! The `/bridge/rs-stream` 16-byte little-endian binary frame header.
//!
//! ```text
//!  offset  size  type    field
//!  0..4    4     u32 LE  streamId
//!  4       1     u8      kind            1 WRITE_FILE_AT | 2 PIPE_FRAME | 3 REPEAT_FRAME | 4 PIPE_FRAME_CHUNK
//!  5       1     u8      flags           kind=2: 0x02 PIPE_FLAG_DEDUP | kind=4: 0x01 FIRST, 0x02 LAST
//!  6..8    2     u16 LE  reserved        always 0
//!  8..16   8     u64 LE  offsetOrCountOrSeq
//!  16..    ..    [u8]    payload
//! ```
//!
//! Byte-for-byte identical to `encodeBridgeHeader` / `decodeBridgeHeader` in
//! `src/common/bridgeProtocol.ts`.

use bandori_core::{BandoriError, Result};

/// Size of the fixed header in bytes.
pub const BRIDGE_HEADER_BYTES: usize = 16;

/// `kind = 1` — write MP4 bytes at `offset` (`u64::MAX` = append).
pub const KIND_WRITE_FILE_AT: u8 = 1;
/// `kind = 2` — one full NV12 / I420 / RGBA frame.
pub const KIND_PIPE_FRAME: u8 = 2;
/// `kind = 3` — repeat the previous frame `count` times (empty payload).
pub const KIND_REPEAT_FRAME: u8 = 3;
/// `kind = 4` — chunk `seq` of a frame split across WS messages.
pub const KIND_PIPE_FRAME_CHUNK: u8 = 4;

/// `kind = 2`: copy-hash dedup path (default `0` = zero-copy `Arc`).
pub const PIPE_FLAG_DEDUP: u8 = 0x02;
/// `kind = 4`: first chunk of a chunked frame.
pub const CHUNK_FLAG_FIRST: u8 = 0x01;
/// `kind = 4`: final chunk of a chunked frame.
pub const CHUNK_FLAG_LAST: u8 = 0x02;

/// `kind = 1`: `u64::MAX` means "append to the end of the file stream".
pub const BRIDGE_APPEND_OFFSET: u64 = u64::MAX;

/// Default chunk size for `kind = 4` (`32 KiB`).
pub const BRIDGE_DEFAULT_CHUNK_BYTES: usize = 32 * 1024;

/// A decoded 16-byte frame header.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BridgeFrameHeader {
    pub stream_id: u32,
    pub kind: u8,
    pub flags: u8,
    pub reserved: u16,
    pub offset_or_count_or_seq: u64,
}

impl BridgeFrameHeader {
    /// Build a header with `reserved = 0`.
    pub const fn new(
        stream_id: u32,
        kind: u8,
        flags: u8,
        offset_or_count_or_seq: u64,
    ) -> Self {
        Self {
            stream_id,
            kind,
            flags,
            reserved: 0,
            offset_or_count_or_seq,
        }
    }

    /// `kind = 1` — write bytes at `offset` (`BRIDGE_APPEND_OFFSET` = append).
    pub const fn write_file_at(stream_id: u32, offset: u64) -> Self {
        Self::new(stream_id, KIND_WRITE_FILE_AT, 0, offset)
    }

    /// `kind = 2` — one full frame (`flags = PIPE_FLAG_DEDUP` for the copy path).
    pub const fn pipe_frame(stream_id: u32, flags: u8) -> Self {
        Self::new(stream_id, KIND_PIPE_FRAME, flags, 1)
    }

    /// `kind = 3` — repeat the previous frame `count` times (`count >= 1`).
    pub fn repeat_frame(stream_id: u32, count: u64) -> Result<Self> {
        if count == 0 {
            return Err(BandoriError::invalid_argument(
                "repeat count must be >= 1",
            ));
        }
        Ok(Self::new(stream_id, KIND_REPEAT_FRAME, 0, count))
    }

    /// `kind = 4` — chunk `seq` of a frame.
    pub const fn chunk(stream_id: u32, seq: u64, flags: u8) -> Self {
        Self::new(stream_id, KIND_PIPE_FRAME_CHUNK, flags, seq)
    }

    /// Compose `kind = 4` chunk flags.
    pub const fn chunk_flags(is_first: bool, is_last: bool) -> u8 {
        (if is_first { CHUNK_FLAG_FIRST } else { 0 }) | (if is_last { CHUNK_FLAG_LAST } else { 0 })
    }

    /// Canonical kind name (`write_file_at`, `pipe_frame`, …).
    pub const fn kind_name(&self) -> &'static str {
        match self.kind {
            KIND_WRITE_FILE_AT => "write_file_at",
            KIND_PIPE_FRAME => "pipe_frame",
            KIND_REPEAT_FRAME => "repeat_frame",
            KIND_PIPE_FRAME_CHUNK => "pipe_frame_chunk",
            _ => "unknown",
        }
    }

    /// `kind = 1` and the offset is the append sentinel.
    pub const fn is_append(&self) -> bool {
        self.kind == KIND_WRITE_FILE_AT && self.offset_or_count_or_seq == BRIDGE_APPEND_OFFSET
    }

    /// `kind = 2` with the copy-hash dedup flag.
    pub const fn is_dedup(&self) -> bool {
        self.kind == KIND_PIPE_FRAME && (self.flags & PIPE_FLAG_DEDUP) != 0
    }

    /// `kind = 4` with the FIRST flag.
    pub const fn is_chunk_first(&self) -> bool {
        self.kind == KIND_PIPE_FRAME_CHUNK && (self.flags & CHUNK_FLAG_FIRST) != 0
    }

    /// `kind = 4` with the LAST flag.
    pub const fn is_chunk_last(&self) -> bool {
        self.kind == KIND_PIPE_FRAME_CHUNK && (self.flags & CHUNK_FLAG_LAST) != 0
    }

    /// Validate the header fields (kind range, reserved, repeat count).
    pub fn validate(&self) -> Result<()> {
        if !is_bridge_frame_kind(self.kind) {
            return Err(BandoriError::invalid_input(format!(
                "invalid bridge frame kind: {}",
                self.kind
            )));
        }
        if self.reserved != 0 {
            return Err(BandoriError::invalid_input(format!(
                "bridge frame reserved field must be 0 (got {})",
                self.reserved
            )));
        }
        if self.kind == KIND_REPEAT_FRAME && self.offset_or_count_or_seq == 0 {
            return Err(BandoriError::invalid_input(
                "repeat frame count must be >= 1",
            ));
        }
        Ok(())
    }

    /// Encode the header as 16 little-endian bytes.
    pub fn encode(&self) -> [u8; BRIDGE_HEADER_BYTES] {
        let mut out = [0u8; BRIDGE_HEADER_BYTES];
        out[0..4].copy_from_slice(&self.stream_id.to_le_bytes());
        out[4] = self.kind;
        out[5] = self.flags;
        out[6..8].copy_from_slice(&self.reserved.to_le_bytes());
        out[8..16].copy_from_slice(&self.offset_or_count_or_seq.to_le_bytes());
        out
    }

    /// Encode `header || payload` into one packet.
    pub fn encode_packet(&self, payload: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(BRIDGE_HEADER_BYTES + payload.len());
        out.extend_from_slice(&self.encode());
        out.extend_from_slice(payload);
        out
    }
}

/// True for the four defined frame kinds (`1..=4`).
pub const fn is_bridge_frame_kind(kind: u8) -> bool {
    kind >= KIND_WRITE_FILE_AT && kind <= KIND_PIPE_FRAME_CHUNK
}

/// Decode a 16-byte header starting at `byte_offset`.
pub fn parse_bridge_header(bytes: &[u8], byte_offset: usize) -> Result<BridgeFrameHeader> {
    if bytes.len() < byte_offset + BRIDGE_HEADER_BYTES {
        return Err(BandoriError::invalid_input(format!(
            "bridge header requires {BRIDGE_HEADER_BYTES} bytes (got {})",
            bytes.len().saturating_sub(byte_offset)
        )));
    }
    let slice = &bytes[byte_offset..byte_offset + BRIDGE_HEADER_BYTES];
    let header = BridgeFrameHeader {
        stream_id: u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]),
        kind: slice[4],
        flags: slice[5],
        reserved: u16::from_le_bytes([slice[6], slice[7]]),
        offset_or_count_or_seq: u64::from_le_bytes([
            slice[8], slice[9], slice[10], slice[11], slice[12], slice[13], slice[14], slice[15],
        ]),
    };
    header.validate()?;
    Ok(header)
}

/// Split a packet into `(header, payload)`.
pub fn parse_bridge_packet(bytes: &[u8]) -> Result<(BridgeFrameHeader, &[u8])> {
    let header = parse_bridge_header(bytes, 0)?;
    Ok((header, &bytes[BRIDGE_HEADER_BYTES..]))
}

/// Encode a header into a fresh 16-byte array.
pub fn encode_bridge_header(header: &BridgeFrameHeader) -> [u8; BRIDGE_HEADER_BYTES] {
    header.encode()
}

/// Encode `header || payload`.
pub fn encode_bridge_packet(header: &BridgeFrameHeader, payload: &[u8]) -> Vec<u8> {
    header.encode_packet(payload)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn header_is_sixteen_bytes_and_little_endian() {
        let header = BridgeFrameHeader::new(0x0102_0304, KIND_PIPE_FRAME, PIPE_FLAG_DEDUP, 7);
        let bytes = header.encode();
        assert_eq!(bytes.len(), BRIDGE_HEADER_BYTES);
        assert_eq!(&bytes[0..4], &[0x04, 0x03, 0x02, 0x01]);
        assert_eq!(bytes[4], 2);
        assert_eq!(bytes[5], 0x02);
        assert_eq!(&bytes[6..8], &[0, 0]);
        assert_eq!(&bytes[8..16], &[7, 0, 0, 0, 0, 0, 0, 0]);
    }

    #[test]
    fn encode_decode_round_trip_for_every_kind() {
        let headers = [
            BridgeFrameHeader::write_file_at(1, BRIDGE_APPEND_OFFSET),
            BridgeFrameHeader::write_file_at(2, 4096),
            BridgeFrameHeader::pipe_frame(3, 0),
            BridgeFrameHeader::pipe_frame(4, PIPE_FLAG_DEDUP),
            BridgeFrameHeader::repeat_frame(5, 60).unwrap(),
            BridgeFrameHeader::chunk(6, 0, BridgeFrameHeader::chunk_flags(true, false)),
            BridgeFrameHeader::chunk(7, 99, BridgeFrameHeader::chunk_flags(false, true)),
        ];
        for header in headers {
            let bytes = header.encode();
            let decoded = parse_bridge_header(&bytes, 0).unwrap();
            assert_eq!(decoded, header);
        }
    }

    #[test]
    fn append_sentinel_is_u64_max() {
        let header = BridgeFrameHeader::write_file_at(9, BRIDGE_APPEND_OFFSET);
        assert!(header.is_append());
        assert_eq!(header.encode()[8..16], [0xff; 8]);
        let decoded = parse_bridge_header(&header.encode(), 0).unwrap();
        assert!(decoded.is_append());
        assert!(!BridgeFrameHeader::write_file_at(9, 10).is_append());
    }

    #[test]
    fn dedup_and_chunk_flags_decode() {
        assert!(BridgeFrameHeader::pipe_frame(1, PIPE_FLAG_DEDUP).is_dedup());
        assert!(!BridgeFrameHeader::pipe_frame(1, 0).is_dedup());
        let first = BridgeFrameHeader::chunk(1, 0, BridgeFrameHeader::chunk_flags(true, false));
        assert!(first.is_chunk_first() && !first.is_chunk_last());
        let last = BridgeFrameHeader::chunk(1, 1, BridgeFrameHeader::chunk_flags(false, true));
        assert!(!last.is_chunk_first() && last.is_chunk_last());
        let single = BridgeFrameHeader::chunk(1, 0, BridgeFrameHeader::chunk_flags(true, true));
        assert!(single.is_chunk_first() && single.is_chunk_last());
        assert_eq!(BridgeFrameHeader::chunk_flags(true, true), 0x03);
    }

    #[test]
    fn packet_round_trip_keeps_the_payload_after_16_bytes() {
        let header = BridgeFrameHeader::pipe_frame(42, 0);
        let payload = vec![1u8, 2, 3, 4, 5];
        let packet = header.encode_packet(&payload);
        assert_eq!(packet.len(), BRIDGE_HEADER_BYTES + payload.len());
        let (decoded, rest) = parse_bridge_packet(&packet).unwrap();
        assert_eq!(decoded, header);
        assert_eq!(rest, payload.as_slice());
    }

    #[test]
    fn header_can_be_decoded_at_a_non_zero_offset() {
        let header = BridgeFrameHeader::pipe_frame(7, 0);
        let mut buffer = vec![0xAAu8; 16];
        buffer.extend_from_slice(&header.encode());
        let decoded = parse_bridge_header(&buffer, 16).unwrap();
        assert_eq!(decoded, header);
    }

    #[test]
    fn short_buffers_are_rejected() {
        let err = parse_bridge_header(&[0u8; 15], 0).unwrap_err();
        assert!(err.message().contains("16 bytes"));
        assert!(parse_bridge_header(&[0u8; 16], 1).is_err());
    }

    #[test]
    fn invalid_kinds_and_non_zero_reserved_are_rejected() {
        let mut bytes = BridgeFrameHeader::pipe_frame(1, 0).encode();
        bytes[4] = 5;
        assert!(parse_bridge_header(&bytes, 0).is_err());
        let mut bytes = BridgeFrameHeader::pipe_frame(1, 0).encode();
        bytes[4] = 0;
        assert!(parse_bridge_header(&bytes, 0).is_err());

        let mut bytes = BridgeFrameHeader::pipe_frame(1, 0).encode();
        bytes[6] = 1;
        let err = parse_bridge_header(&bytes, 0).unwrap_err();
        assert!(err.message().contains("reserved"));
    }

    #[test]
    fn repeat_frames_require_a_positive_count() {
        assert!(BridgeFrameHeader::repeat_frame(1, 0).is_err());
        assert!(BridgeFrameHeader::repeat_frame(1, 1).is_ok());
        let mut bytes = BridgeFrameHeader::new(1, KIND_REPEAT_FRAME, 0, 0).encode();
        assert!(parse_bridge_header(&bytes, 0).is_err());
        // A valid repeat header parses.
        bytes[8..16].copy_from_slice(&3u64.to_le_bytes());
        let decoded = parse_bridge_header(&bytes, 0).unwrap();
        assert_eq!(decoded.offset_or_count_or_seq, 3);
    }

    #[test]
    fn kind_helpers_cover_the_four_kinds() {
        assert!(is_bridge_frame_kind(1));
        assert!(is_bridge_frame_kind(4));
        assert!(!is_bridge_frame_kind(0));
        assert!(!is_bridge_frame_kind(5));
        assert_eq!(BridgeFrameHeader::pipe_frame(1, 0).kind_name(), "pipe_frame");
        assert_eq!(
            BridgeFrameHeader::write_file_at(1, 0).kind_name(),
            "write_file_at"
        );
        assert_eq!(
            BridgeFrameHeader::repeat_frame(1, 2).unwrap().kind_name(),
            "repeat_frame"
        );
        assert_eq!(
            BridgeFrameHeader::chunk(1, 0, 0).kind_name(),
            "pipe_frame_chunk"
        );
    }

    #[test]
    fn free_functions_match_the_methods() {
        let header = BridgeFrameHeader::pipe_frame(11, PIPE_FLAG_DEDUP);
        assert_eq!(encode_bridge_header(&header), header.encode());
        assert_eq!(
            encode_bridge_packet(&header, &[9, 9]),
            header.encode_packet(&[9, 9])
        );
        assert_eq!(BRIDGE_DEFAULT_CHUNK_BYTES, 32 * 1024);
    }
}
