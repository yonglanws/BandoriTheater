//! `P2-8` golden vector tests for `bandori-bridge` 16-byte LE frame header.
//!
//! Asserts Rust `encode_bridge_header` == JSON `hex` and `parse_bridge_header` roundtrip
//! == JSON `hex`. TS `tests/unit/golden-vectors.test.ts` independently asserts
//! `encodeBridgeHeader` hex == the same JSON `hex` — transitively proving Rust and TS
//! encoders emit byte-identical headers without adding any new NAPI exports.

use bandori_bridge::{
    encode_bridge_header, parse_bridge_header, BridgeFrameHeader, BRIDGE_APPEND_OFFSET,
    BRIDGE_HEADER_BYTES, CHUNK_FLAG_FIRST, CHUNK_FLAG_LAST, KIND_PIPE_FRAME, KIND_PIPE_FRAME_CHUNK,
    KIND_REPEAT_FRAME, KIND_WRITE_FILE_AT, PIPE_FLAG_DEDUP,
};
use serde::Deserialize;
use std::fmt::Write as _;

const BRIDGE_HEADER_JSON: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../../test-vectors/bridge-header-16b.json"
));

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BridgeVector {
    header_bytes: usize,
    kinds: KindMap,
    flags: FlagMap,
    append_offset_decimal: String,
    cases: Vec<HeaderCase>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KindMap {
    write_file_at: u8,
    pipe_frame: u8,
    repeat_frame: u8,
    pipe_frame_chunk: u8,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FlagMap {
    write_file_at: u8,
    chunk_first: u8,
    pipe_dedup: u8,
    chunk_last: u8,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HeaderCase {
    name: String,
    stream_id: u32,
    kind: u8,
    flags: u8,
    reserved: u16,
    offset_or_count_decimal: String,
    hex: String,
}

fn bytes_to_hex(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        write!(s, "{:02x}", b).expect("write hex");
    }
    s
}

fn hex_to_bytes(hex: &str) -> Vec<u8> {
    assert_eq!(hex.len() % 2, 0, "hex length must be even");
    let mut out = Vec::with_capacity(hex.len() / 2);
    let raw = hex.as_bytes();
    for i in (0..raw.len()).step_by(2) {
        let hi = (raw[i] as char).to_digit(16).expect("valid hex digit");
        let lo = (raw[i + 1] as char).to_digit(16).expect("valid hex digit");
        out.push(((hi << 4) | lo) as u8);
    }
    out
}

#[test]
fn golden_bridge_header_16b_rust_encode_and_parse_roundtrip() {
    let v: BridgeVector = serde_json::from_str(BRIDGE_HEADER_JSON).expect("parse bridge-header-16b.json");
    assert_eq!(v.header_bytes, 16);
    assert_eq!(BRIDGE_HEADER_BYTES, v.header_bytes);
    assert_eq!(BRIDGE_HEADER_BYTES, 16);

    // Kind and flag constants match vector's published protocol map.
    assert_eq!(KIND_WRITE_FILE_AT, v.kinds.write_file_at);
    assert_eq!(KIND_PIPE_FRAME, v.kinds.pipe_frame);
    assert_eq!(KIND_REPEAT_FRAME, v.kinds.repeat_frame);
    assert_eq!(KIND_PIPE_FRAME_CHUNK, v.kinds.pipe_frame_chunk);
    assert_eq!(PIPE_FLAG_DEDUP, v.flags.pipe_dedup);
    assert_eq!(CHUNK_FLAG_FIRST, v.flags.chunk_first);
    assert_eq!(CHUNK_FLAG_LAST, v.flags.chunk_last);
    assert_eq!(v.flags.write_file_at, 0);

    // u64 decimal parse handles u64::MAX without any f64 precision loss.
    let append_u64: u64 = v
        .append_offset_decimal
        .parse::<u64>()
        .expect("append offset decimal parses into u64");
    assert_eq!(append_u64, u64::MAX);
    assert_eq!(BRIDGE_APPEND_OFFSET, append_u64);

    assert_eq!(v.cases.len(), 8, "expected 8 bridge header cases");

    for c in &v.cases {
        // u64 decimal parse — never f64 (case has 18446744073709551615 and 72623859724405768).
        let offset_or_count_or_seq: u64 = c
            .offset_or_count_decimal
            .parse::<u64>()
            .expect("offsetOrCountDecimal parses into u64");
        let header = BridgeFrameHeader {
            stream_id: c.stream_id,
            kind: c.kind,
            flags: c.flags,
            reserved: c.reserved,
            offset_or_count_or_seq,
        };

        let expected_bytes = hex_to_bytes(&c.hex);
        assert_eq!(expected_bytes.len(), BRIDGE_HEADER_BYTES, "case '{}' hex byte length", c.name);

        // 1) Direct Rust encode equals exact JSON hex bytes.
        let direct = encode_bridge_header(&header);
        assert_eq!(
            bytes_to_hex(&direct),
            c.hex,
            "case '{}' direct encode hex mismatch (encoded={})",
            c.name,
            bytes_to_hex(&direct)
        );

        // 2) parse_bridge_header on case hex succeeds and roundtrips byte-exact.
        let parsed = parse_bridge_header(&expected_bytes, 0)
            .unwrap_or_else(|e| panic!("case '{}' parse_bridge_header failed: {e}", c.name));
        assert_eq!(parsed, header, "case '{}' decoded header fields mismatch", c.name);
        assert_eq!(parsed.offset_or_count_or_seq, offset_or_count_or_seq);
        assert_eq!(parsed.reserved, 0, "reserved bytes 6..8 are 0 in vector");

        let reencoded = encode_bridge_header(&parsed);
        assert_eq!(
            reencoded.to_vec(),
            expected_bytes,
            "case '{}' parse->encode roundtrip bytes mismatch",
            c.name
        );

        println!(
            "bridge-header case '{}' PASS: streamId={} kind={} flags={} offset={} hex={}",
            c.name, c.stream_id, c.kind, c.flags, c.offset_or_count_decimal, c.hex
        );
    }
}
