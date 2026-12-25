//! Error types shared by every crate in the `bandori-export-rs` workspace.
//!
//! Every fallible entry point returns [`Result`], whose error carries a stable
//! machine-readable [`BandoriError::code`] plus a human message. The CLI turns
//! that pair into the single-line `{ "ok": false, "error": "..." }` envelope.

use std::fmt;

/// Convenience alias used across the workspace.
pub type Result<T> = std::result::Result<T, BandoriError>;

/// Stable machine-readable error codes (never localised).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ErrorCode {
    InvalidArgument,
    InvalidInput,
    NotFound,
    Io,
    Json,
    Unsupported,
    Spawn,
    External,
    Aborted,
}

impl ErrorCode {
    /// Kebab-case identifier emitted in CLI JSON envelopes.
    pub const fn as_str(self) -> &'static str {
        match self {
            ErrorCode::InvalidArgument => "invalid-argument",
            ErrorCode::InvalidInput => "invalid-input",
            ErrorCode::NotFound => "not-found",
            ErrorCode::Io => "io",
            ErrorCode::Json => "json",
            ErrorCode::Unsupported => "unsupported",
            ErrorCode::Spawn => "spawn",
            ErrorCode::External => "external",
            ErrorCode::Aborted => "aborted",
        }
    }
}

impl fmt::Display for ErrorCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// The single error type used by the workspace.
#[derive(Debug)]
pub enum BandoriError {
    InvalidArgument(String),
    InvalidInput(String),
    NotFound(String),
    Io {
        message: String,
        source: std::io::Error,
    },
    Json {
        message: String,
        source: serde_json::Error,
    },
    Unsupported(String),
    Spawn {
        program: String,
        message: String,
    },
    External {
        program: String,
        code: Option<i32>,
        stderr: String,
    },
    Aborted,
}

impl BandoriError {
    /// Stable machine-readable code for this error.
    pub fn code(&self) -> ErrorCode {
        match self {
            BandoriError::InvalidArgument(_) => ErrorCode::InvalidArgument,
            BandoriError::InvalidInput(_) => ErrorCode::InvalidInput,
            BandoriError::NotFound(_) => ErrorCode::NotFound,
            BandoriError::Io { .. } => ErrorCode::Io,
            BandoriError::Json { .. } => ErrorCode::Json,
            BandoriError::Unsupported(_) => ErrorCode::Unsupported,
            BandoriError::Spawn { .. } => ErrorCode::Spawn,
            BandoriError::External { .. } => ErrorCode::External,
            BandoriError::Aborted => ErrorCode::Aborted,
        }
    }

    /// Human-readable message (already includes the OS / FFmpeg detail).
    pub fn message(&self) -> String {
        match self {
            BandoriError::InvalidArgument(m)
            | BandoriError::InvalidInput(m)
            | BandoriError::NotFound(m)
            | BandoriError::Unsupported(m) => m.clone(),
            BandoriError::Io { message, source } => format!("{message}: {source}"),
            BandoriError::Json { message, source } => format!("{message}: {source}"),
            BandoriError::Spawn { program, message } => format!("failed to spawn {program}: {message}"),
            BandoriError::External {
                program,
                code,
                stderr,
            } => {
                let code = code
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "signal".to_string());
                if stderr.is_empty() {
                    format!("{program} exited with status {code}")
                } else {
                    format!("{program} exited with status {code}: {stderr}")
                }
            }
            BandoriError::Aborted => "operation aborted".to_string(),
        }
    }

    /// Convenience constructor for `InvalidArgument`.
    pub fn invalid_argument(message: impl Into<String>) -> Self {
        BandoriError::InvalidArgument(message.into())
    }

    /// Convenience constructor for `InvalidInput`.
    pub fn invalid_input(message: impl Into<String>) -> Self {
        BandoriError::InvalidInput(message.into())
    }

    /// Convenience constructor for `NotFound`.
    pub fn not_found(message: impl Into<String>) -> Self {
        BandoriError::NotFound(message.into())
    }

    /// Convenience constructor for `Unsupported`.
    pub fn unsupported(message: impl Into<String>) -> Self {
        BandoriError::Unsupported(message.into())
    }
}

impl fmt::Display for BandoriError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code(), self.message())
    }
}

impl std::error::Error for BandoriError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            BandoriError::Io { source, .. } => Some(source),
            BandoriError::Json { source, .. } => Some(source),
            _ => None,
        }
    }
}

impl From<std::io::Error> for BandoriError {
    fn from(source: std::io::Error) -> Self {
        BandoriError::Io {
            message: "io error".to_string(),
            source,
        }
    }
}

impl From<serde_json::Error> for BandoriError {
    fn from(source: serde_json::Error) -> Self {
        BandoriError::Json {
            message: "json error".to_string(),
            source,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_are_stable_kebab_case() {
        assert_eq!(BandoriError::Aborted.code().as_str(), "aborted");
        assert_eq!(
            BandoriError::invalid_argument("bad").code(),
            ErrorCode::InvalidArgument
        );
        assert_eq!(
            BandoriError::not_found("missing").to_string(),
            "not-found: missing"
        );
    }

    #[test]
    fn external_error_renders_exit_code_and_stderr() {
        let err = BandoriError::External {
            program: "ffmpeg".to_string(),
            code: Some(1),
            stderr: "boom".to_string(),
        };
        assert_eq!(err.code(), ErrorCode::External);
        assert_eq!(err.message(), "ffmpeg exited with status 1: boom");
    }

    #[test]
    fn io_errors_convert_and_keep_source() {
        let io = std::io::Error::new(std::io::ErrorKind::NotFound, "nope");
        let err: BandoriError = io.into();
        assert_eq!(err.code(), ErrorCode::Io);
        assert!(err.message().contains("nope"));
        assert!(std::error::Error::source(&err).is_some());
    }

    #[test]
    fn json_errors_convert() {
        let err: BandoriError = serde_json::from_str::<u32>("nope").unwrap_err().into();
        assert_eq!(err.code(), ErrorCode::Json);
    }
}
