//! `/bridge/rs-stream` authentication — `x-bandori-bridge-token` (or
//! `?token=<hex>`) checked with a constant-time comparison.
//!
//! The host mints a random 32-byte (64 hex char) token per boot; the renderer
//! echoes it in the `x-bandori-bridge-token` header or the `token` query
//! parameter. Only `/bridge/rs-stream` is a valid target and the host API port
//! (default `9882`) is never bound.

use bandori_core::{BandoriError, Result};

/// Header carrying the per-boot bridge token.
pub const BRIDGE_TOKEN_HEADER: &str = "x-bandori-bridge-token";
/// Query parameter accepted as an alternative to the header.
pub const BRIDGE_TOKEN_QUERY_PARAM: &str = "token";
/// Per-boot random token: 32 bytes -> 64 hex chars.
pub const BRIDGE_TOKEN_BYTES: usize = 32;
/// Hex length of the per-boot bridge token.
pub const BRIDGE_TOKEN_HEX_LENGTH: usize = BRIDGE_TOKEN_BYTES * 2;
/// Hex length of the 16-byte per-pipe capability token.
pub const BRIDGE_PIPE_TOKEN_HEX_LENGTH: usize = 32;
/// The only path the binary stream server accepts.
pub const BRIDGE_RS_STREAM_PATH: &str = "/bridge/rs-stream";
/// Host HTTP API port that must never be bound by the bridge.
pub const DEFAULT_REJECT_PORT: u16 = 9882;

/// Length-independent constant-time byte comparison.
///
/// Only the length is allowed to short-circuit (it is not secret); every byte
/// is always inspected.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Lowercase hex encoding.
pub fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[usize::from(byte >> 4)] as char);
        out.push(HEX[usize::from(byte & 0x0f)] as char);
    }
    out
}

/// Hex decoding (accepts upper and lower case).
pub fn hex_decode(value: &str) -> Result<Vec<u8>> {
    let bytes = value.as_bytes();
    if bytes.len() % 2 != 0 {
        return Err(BandoriError::invalid_input(
            "hex string must have an even length",
        ));
    }
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.chunks_exact(2) {
        let hi = hex_nibble(pair[0])?;
        let lo = hex_nibble(pair[1])?;
        out.push((hi << 4) | lo);
    }
    Ok(out)
}

fn hex_nibble(byte: u8) -> Result<u8> {
    match byte {
        b'0'..=b'9' => Ok(byte - b'0'),
        b'a'..=b'f' => Ok(byte - b'a' + 10),
        b'A'..=b'F' => Ok(byte - b'A' + 10),
        other => Err(BandoriError::invalid_input(format!(
            "invalid hex character: {:?}",
            other as char
        ))),
    }
}

/// Verify a presented token against the expected one (constant time).
///
/// Both sides are compared as decoded bytes, so `AB` and `ab` match. An empty
/// expected token or a non-hex presented token always fails.
pub fn verify_bridge_token(expected: &str, provided: Option<&str>) -> bool {
    let Some(provided) = provided else {
        return false;
    };
    if expected.is_empty() || provided.is_empty() {
        return false;
    }
    let (Ok(expected_bytes), Ok(provided_bytes)) =
        (hex_decode(expected), hex_decode(provided.trim()))
    else {
        return false;
    };
    constant_time_eq(&expected_bytes, &provided_bytes)
}

/// Case-insensitive header lookup.
pub fn header_token<'a>(headers: &[(&str, &'a str)]) -> Option<&'a str> {
    headers
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case(BRIDGE_TOKEN_HEADER))
        .map(|(_, value)| *value)
        .filter(|value| !value.is_empty())
}

/// Pull `token=<hex>` out of a query string.
pub fn query_token(query: Option<&str>) -> Option<&str> {
    let query = query?;
    for pair in query.split('&') {
        let mut parts = pair.splitn(2, '=');
        let name = parts.next().unwrap_or("");
        if name == BRIDGE_TOKEN_QUERY_PARAM {
            let value = parts.next().unwrap_or("");
            if !value.is_empty() {
                return Some(value);
            }
        }
    }
    None
}

/// Header first, then `?token=` — the same precedence as the host bridge.
pub fn extract_token<'a>(headers: &[(&str, &'a str)], query: Option<&'a str>) -> Option<&'a str> {
    header_token(headers).or_else(|| query_token(query))
}

/// Full request authorisation: path allow-list + constant-time token check.
pub fn authorize_bridge_request(
    path: &str,
    headers: &[(&str, &str)],
    query: Option<&str>,
    expected_token: &str,
) -> Result<()> {
    let path = path.split('?').next().unwrap_or(path);
    if path != BRIDGE_RS_STREAM_PATH {
        return Err(BandoriError::invalid_argument(format!(
            "bridge path must be {BRIDGE_RS_STREAM_PATH} (got {path})"
        )));
    }
    if expected_token.is_empty() {
        return Err(BandoriError::invalid_argument(
            "bridge server has no token configured",
        ));
    }
    let provided = extract_token(headers, query);
    if !verify_bridge_token(expected_token, provided) {
        return Err(BandoriError::invalid_argument(
            "missing or invalid x-bandori-bridge-token",
        ));
    }
    Ok(())
}

/// Generate a 32-byte (64 hex char) token.
///
/// Reads `/dev/urandom` on Unix; on other platforms it falls back to a
/// time/pid/address-seeded SplitMix64 stream. The host mints the real per-boot
/// token with `crypto.randomBytes`, so this helper only exists for tests and
/// standalone CLI use.
pub fn generate_token_hex() -> String {
    let mut bytes = [0u8; BRIDGE_TOKEN_BYTES];
    #[cfg(unix)]
    {
        use std::io::Read;
        if let Ok(mut file) = std::fs::File::open("/dev/urandom")
            && file.read_exact(&mut bytes).is_ok()
        {
            return hex_encode(&bytes);
        }
    }
    let seed = fallback_seed();
    let mut state = seed;
    for chunk in bytes.chunks_mut(8) {
        state = splitmix64(state);
        let value = state.to_le_bytes();
        for (slot, byte) in chunk.iter_mut().zip(value.iter()) {
            *slot = *byte;
        }
    }
    hex_encode(&bytes)
}

fn fallback_seed() -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0x9E37_79B9_7F4A_7C15);
    let stack = &nanos as *const u64 as u64;
    nanos ^ stack.rotate_left(17) ^ (std::process::id() as u64).rotate_left(33)
}

fn splitmix64(state: u64) -> u64 {
    let mut z = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^ (z >> 31)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn constant_time_eq_matches_byte_slices() {
        assert!(constant_time_eq(b"abc", b"abc"));
        assert!(!constant_time_eq(b"abc", b"abd"));
        assert!(!constant_time_eq(b"abc", b"ab"));
        assert!(constant_time_eq(b"", b""));
    }

    #[test]
    fn hex_round_trips_and_rejects_bad_input() {
        assert_eq!(hex_encode(&[0x00, 0x0f, 0xff]), "000fff");
        assert_eq!(hex_decode("000fff").unwrap(), vec![0x00, 0x0f, 0xff]);
        assert_eq!(hex_decode("ABcd").unwrap(), vec![0xAB, 0xCD]);
        assert!(hex_decode("abc").is_err());
        assert!(hex_decode("zz").is_err());
    }

    #[test]
    fn token_verification_is_case_insensitive_and_constant_time() {
        let token = "a".repeat(64);
        assert!(verify_bridge_token(&token, Some(&token)));
        assert!(verify_bridge_token(&token, Some(&token.to_uppercase())));
        assert!(!verify_bridge_token(&token, Some(&"b".repeat(64))));
        assert!(!verify_bridge_token(&token, Some("short")));
        assert!(!verify_bridge_token(&token, None));
        assert!(!verify_bridge_token("", Some("")));
        // Non-hex presented values never match.
        assert!(!verify_bridge_token(&token, Some(&"z".repeat(64))));
    }

    #[test]
    fn token_is_read_from_the_header_first_then_the_query() {
        let headers = [("x-bandori-bridge-token", "deadbeef")];
        assert_eq!(header_token(&headers), Some("deadbeef"));
        // Header names are matched case-insensitively.
        let mixed = [("X-Bandori-Bridge-Token", "cafe")];
        assert_eq!(header_token(&mixed), Some("cafe"));
        assert_eq!(header_token(&[("x-other", "1")]), None);

        assert_eq!(query_token(Some("token=abc&x=1")), Some("abc"));
        assert_eq!(query_token(Some("x=1&token=abc")), Some("abc"));
        assert_eq!(query_token(Some("x=1")), None);
        assert_eq!(query_token(None), None);

        assert_eq!(extract_token(&headers, Some("token=abc")), Some("deadbeef"));
        assert_eq!(extract_token(&[], Some("token=abc")), Some("abc"));
        assert_eq!(extract_token(&[], None), None);
    }

    #[test]
    fn authorize_accepts_a_valid_header_or_query_token() {
        let token = "0123456789abcdef".repeat(4);
        assert!(
            authorize_bridge_request(
                BRIDGE_RS_STREAM_PATH,
                &[(BRIDGE_TOKEN_HEADER, token.as_str())],
                None,
                &token
            )
            .is_ok()
        );
        assert!(
            authorize_bridge_request(
                BRIDGE_RS_STREAM_PATH,
                &[],
                Some(&format!("token={token}")),
                &token
            )
            .is_ok()
        );
    }

    #[test]
    fn authorize_rejects_wrong_paths_and_tokens() {
        let token = "ab".repeat(32);
        let err = authorize_bridge_request("/bridge/ws", &[], None, &token).unwrap_err();
        assert!(err.message().contains("/bridge/rs-stream"));

        let err = authorize_bridge_request(
            BRIDGE_RS_STREAM_PATH,
            &[(BRIDGE_TOKEN_HEADER, "cd".repeat(32).as_str())],
            None,
            &token,
        )
        .unwrap_err();
        assert!(err.message().contains("x-bandori-bridge-token"));

        assert!(authorize_bridge_request(BRIDGE_RS_STREAM_PATH, &[], None, &token).is_err());
        assert!(authorize_bridge_request(BRIDGE_RS_STREAM_PATH, &[], None, "").is_err());
    }

    #[test]
    fn generated_tokens_are_64_hex_chars_and_unique() {
        let a = generate_token_hex();
        let b = generate_token_hex();
        assert_eq!(a.len(), BRIDGE_TOKEN_HEX_LENGTH);
        assert_eq!(BRIDGE_TOKEN_HEX_LENGTH, 64);
        assert!(hex_decode(&a).is_ok());
        assert_ne!(a, b);
        assert!(verify_bridge_token(&a, Some(&a)));
    }

    #[test]
    fn protocol_constants_match_the_typescript_contract() {
        assert_eq!(BRIDGE_TOKEN_HEADER, "x-bandori-bridge-token");
        assert_eq!(BRIDGE_TOKEN_QUERY_PARAM, "token");
        assert_eq!(BRIDGE_TOKEN_BYTES, 32);
        assert_eq!(BRIDGE_PIPE_TOKEN_HEX_LENGTH, 32);
        assert_eq!(BRIDGE_RS_STREAM_PATH, "/bridge/rs-stream");
        assert_eq!(DEFAULT_REJECT_PORT, 9882);
    }
}
