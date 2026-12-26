//! RIFF/WAVE reader and canonical writer.
//!
//! Reads PCM 16/24/32-bit and IEEE float 32-bit (`wFormatTag` 1 and 3, plus
//! `WAVE_FORMAT_EXTENSIBLE`), writes canonical 16-bit PCM with the standard
//! 44-byte header. Samples are exposed as interleaved `f32` in `[-1, 1]`.

use bandori_core::{BandoriError, Result};
use serde::{Deserialize, Serialize};

/// Size of the canonical PCM WAV header.
pub const WAV_HEADER_BYTES: usize = 44;

/// Sample rate / channel layout of a WAV stream.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WavSpec {
    #[serde(alias = "sample_rate")]
    pub sample_rate: u32,
    pub channels: u16,
}

/// Decoded WAV payload (interleaved `f32` samples).
#[derive(Debug, Clone, PartialEq)]
pub struct WavData {
    pub spec: WavSpec,
    pub samples: Vec<f32>,
}

impl WavData {
    /// Frames (samples per channel).
    pub fn frames(&self) -> usize {
        if self.spec.channels == 0 {
            0
        } else {
            self.samples.len() / usize::from(self.spec.channels)
        }
    }

    /// Duration in seconds.
    pub fn duration_sec(&self) -> f64 {
        if self.spec.sample_rate == 0 {
            0.0
        } else {
            self.frames() as f64 / f64::from(self.spec.sample_rate)
        }
    }
}

fn read_u16(bytes: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes([bytes[offset], bytes[offset + 1]])
}

fn read_u32(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
    ])
}

/// Parse a WAV file from memory.
pub fn read_wav(bytes: &[u8]) -> Result<WavData> {
    if bytes.len() < 12 {
        return Err(BandoriError::invalid_input(
            "wav input is shorter than the RIFF header",
        ));
    }
    if &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err(BandoriError::invalid_input(
            "wav input is missing the RIFF/WAVE signature",
        ));
    }

    let mut offset = 12usize;
    let mut audio_format: Option<u16> = None;
    let mut channels: u16 = 0;
    let mut sample_rate: u32 = 0;
    let mut bits_per_sample: u16 = 0;
    let mut data: Option<&[u8]> = None;

    while offset + 8 <= bytes.len() {
        let id = &bytes[offset..offset + 4];
        let size = read_u32(bytes, offset + 4) as usize;
        let body_start = offset + 8;
        let body_end = body_start.saturating_add(size).min(bytes.len());

        if id == b"fmt " {
            if body_end - body_start < 16 {
                return Err(BandoriError::invalid_input("wav fmt chunk is truncated"));
            }
            let mut format = read_u16(bytes, body_start);
            channels = read_u16(bytes, body_start + 2);
            sample_rate = read_u32(bytes, body_start + 4);
            bits_per_sample = read_u16(bytes, body_start + 14);
            if format == 0xFFFE {
                // WAVE_FORMAT_EXTENSIBLE: the real format tag is the first two
                // bytes of the SubFormat GUID at the end of the fmt chunk.
                if body_end - body_start >= 40 {
                    format = read_u16(bytes, body_start + 24);
                }
            }
            audio_format = Some(format);
        } else if id == b"data" {
            data = Some(&bytes[body_start..body_end]);
        }

        // Chunks are word aligned.
        offset = body_start + size + (size & 1);
    }

    let audio_format =
        audio_format.ok_or_else(|| BandoriError::invalid_input("wav file has no fmt chunk"))?;
    let data = data.ok_or_else(|| BandoriError::invalid_input("wav file has no data chunk"))?;
    if channels == 0 || sample_rate == 0 {
        return Err(BandoriError::invalid_input(
            "wav fmt chunk has zero channels or sample rate",
        ));
    }

    let samples = match (audio_format, bits_per_sample) {
        (1, 16) => decode_pcm16(data),
        (1, 24) => decode_pcm24(data),
        (1, 32) => decode_pcm32(data),
        (3, 32) => decode_f32(data),
        (format, bits) => {
            return Err(BandoriError::unsupported(format!(
                "unsupported wav encoding: format={format} bits={bits}"
            )));
        }
    };

    Ok(WavData {
        spec: WavSpec {
            sample_rate,
            channels,
        },
        samples,
    })
}

fn decode_pcm16(data: &[u8]) -> Vec<f32> {
    data.chunks_exact(2)
        .map(|chunk| f32::from(i16::from_le_bytes([chunk[0], chunk[1]])) / 32768.0)
        .collect()
}

fn decode_pcm24(data: &[u8]) -> Vec<f32> {
    data.chunks_exact(3)
        .map(|chunk| {
            let raw = i32::from_le_bytes([0, chunk[0], chunk[1], chunk[2]]) >> 8;
            raw as f32 / 8_388_608.0
        })
        .collect()
}

fn decode_pcm32(data: &[u8]) -> Vec<f32> {
    data.chunks_exact(4)
        .map(|chunk| {
            i32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]) as f32 / 2_147_483_648.0
        })
        .collect()
}

fn decode_f32(data: &[u8]) -> Vec<f32> {
    data.chunks_exact(4)
        .map(|chunk| f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]))
        .collect()
}

/// Encode `samples` as a canonical 16-bit PCM WAV file.
pub fn write_wav(spec: WavSpec, samples: &[f32]) -> Result<Vec<u8>> {
    if spec.channels == 0 || spec.sample_rate == 0 {
        return Err(BandoriError::invalid_argument(
            "wav spec requires non-zero channels and sample rate",
        ));
    }

    let data_len = samples.len() * 2;
    let mut out = Vec::with_capacity(WAV_HEADER_BYTES + data_len);

    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&((36u32 + data_len as u32).to_le_bytes()));
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM
    out.extend_from_slice(&spec.channels.to_le_bytes());
    out.extend_from_slice(&spec.sample_rate.to_le_bytes());
    let block_align = spec.channels * 2;
    out.extend_from_slice(&(spec.sample_rate * u32::from(block_align)).to_le_bytes());
    out.extend_from_slice(&block_align.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(data_len as u32).to_le_bytes());

    for sample in samples {
        // Symmetric with `decode_pcm16` (`v / 32768`): scale by 2^15 and
        // saturate, so +1.0 maps to the largest representable positive value
        // instead of wrapping.
        let clamped = sample.clamp(-1.0, 1.0);
        let value = (clamped * 32768.0).round().clamp(-32768.0, 32767.0) as i16;
        out.extend_from_slice(&value.to_le_bytes());
    }
    Ok(out)
}

/// Write a WAV file to disk.
pub fn write_wav_file(path: &str, spec: WavSpec, samples: &[f32]) -> Result<usize> {
    let bytes = write_wav(spec, samples)?;
    if let Some(parent) = std::path::Path::new(path).parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, &bytes)?;
    Ok(bytes.len())
}

/// Read and decode a WAV file from disk.
pub fn read_wav_file(path: &str) -> Result<WavData> {
    let bytes = std::fs::read(path).map_err(|source| BandoriError::Io {
        message: format!("read {path}"),
        source,
    })?;
    read_wav(&bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec() -> WavSpec {
        WavSpec {
            sample_rate: 48_000,
            channels: 2,
        }
    }

    #[test]
    fn canonical_header_is_44_bytes() {
        let bytes = write_wav(spec(), &[0.0; 4]).unwrap();
        assert_eq!(&bytes[0..4], b"RIFF");
        assert_eq!(&bytes[8..12], b"WAVE");
        assert_eq!(&bytes[12..16], b"fmt ");
        assert_eq!(read_u32(&bytes, 16), 16);
        assert_eq!(read_u16(&bytes, 20), 1); // PCM
        assert_eq!(read_u16(&bytes, 22), 2); // channels
        assert_eq!(read_u32(&bytes, 24), 48_000);
        assert_eq!(read_u16(&bytes, 34), 16); // bits
        assert_eq!(&bytes[36..40], b"data");
        assert_eq!(read_u32(&bytes, 40), 8);
        assert_eq!(bytes.len(), WAV_HEADER_BYTES + 8);
        assert_eq!(read_u32(&bytes, 4) as usize, bytes.len() - 8);
    }

    #[test]
    fn round_trip_16_bit_stays_within_one_lsb() {
        let samples: Vec<f32> = vec![0.0, 0.5, -0.5, 1.0, -1.0, 0.25, -0.25, 0.1234];
        let bytes = write_wav(spec(), &samples).unwrap();
        let decoded = read_wav(&bytes).unwrap();
        assert_eq!(decoded.spec, spec());
        assert_eq!(decoded.samples.len(), samples.len());
        for (a, b) in samples.iter().zip(&decoded.samples) {
            // 16-bit PCM quantises to whole LSBs, and +1.0 saturates at 32767
            // (`1.0 - 32767/32768 == 1/32768`), so the bound is inclusive.
            assert!((a - b).abs() <= 1.0 / 32768.0, "{a} vs {b}");
        }
        assert_eq!(decoded.frames(), 4);
        assert!((decoded.duration_sec() - 4.0 / 48_000.0).abs() < 1e-12);
    }

    #[test]
    fn out_of_range_samples_are_clipped() {
        let bytes = write_wav(spec(), &[2.0, -2.0]).unwrap();
        let decoded = read_wav(&bytes).unwrap();
        assert!((decoded.samples[0] - 1.0).abs() < 1e-4);
        assert!((decoded.samples[1] + 1.0).abs() < 1e-4);
    }

    #[test]
    fn reads_24_bit_and_float_32_payloads() {
        // 24-bit PCM: 0x400000 -> 0.5, 0xC00000 -> -0.5
        let mut wav24 = Vec::new();
        wav24.extend_from_slice(b"RIFF");
        wav24.extend_from_slice(&(36u32 + 6).to_le_bytes());
        wav24.extend_from_slice(b"WAVEfmt ");
        wav24.extend_from_slice(&16u32.to_le_bytes());
        wav24.extend_from_slice(&1u16.to_le_bytes());
        wav24.extend_from_slice(&1u16.to_le_bytes());
        wav24.extend_from_slice(&48_000u32.to_le_bytes());
        wav24.extend_from_slice(&144_000u32.to_le_bytes());
        wav24.extend_from_slice(&3u16.to_le_bytes());
        wav24.extend_from_slice(&24u16.to_le_bytes());
        wav24.extend_from_slice(b"data");
        wav24.extend_from_slice(&6u32.to_le_bytes());
        wav24.extend_from_slice(&[0x00, 0x00, 0x40]);
        wav24.extend_from_slice(&[0x00, 0x00, 0xC0]);
        let decoded = read_wav(&wav24).unwrap();
        assert_eq!(decoded.spec.channels, 1);
        assert!((decoded.samples[0] - 0.5).abs() < 1e-6);
        assert!((decoded.samples[1] + 0.5).abs() < 1e-6);

        // IEEE float32
        let mut wavf = Vec::new();
        wavf.extend_from_slice(b"RIFF");
        wavf.extend_from_slice(&(36u32 + 8).to_le_bytes());
        wavf.extend_from_slice(b"WAVEfmt ");
        wavf.extend_from_slice(&16u32.to_le_bytes());
        wavf.extend_from_slice(&3u16.to_le_bytes());
        wavf.extend_from_slice(&1u16.to_le_bytes());
        wavf.extend_from_slice(&44_100u32.to_le_bytes());
        wavf.extend_from_slice(&176_400u32.to_le_bytes());
        wavf.extend_from_slice(&4u16.to_le_bytes());
        wavf.extend_from_slice(&32u16.to_le_bytes());
        wavf.extend_from_slice(b"data");
        wavf.extend_from_slice(&8u32.to_le_bytes());
        wavf.extend_from_slice(&0.75f32.to_le_bytes());
        wavf.extend_from_slice(&(-0.25f32).to_le_bytes());
        let decoded = read_wav(&wavf).unwrap();
        assert_eq!(decoded.spec.sample_rate, 44_100);
        assert!((decoded.samples[0] - 0.75).abs() < 1e-6);
        assert!((decoded.samples[1] + 0.25).abs() < 1e-6);
    }

    #[test]
    fn rejects_broken_inputs() {
        assert!(read_wav(b"short").is_err());
        assert!(read_wav(b"RIFF\x00\x00\x00\x00AVI ").is_err());
        let mut no_data = write_wav(spec(), &[0.0; 4]).unwrap();
        // Rename the data chunk so the parser cannot find it.
        let pos = no_data
            .windows(4)
            .position(|w| w == b"data")
            .expect("data chunk");
        no_data[pos..pos + 4].copy_from_slice(b"junk");
        assert!(read_wav(&no_data).is_err());
    }

    #[test]
    fn write_wav_rejects_an_empty_spec() {
        assert!(
            write_wav(
                WavSpec {
                    sample_rate: 0,
                    channels: 2
                },
                &[]
            )
            .is_err()
        );
        assert!(
            write_wav(
                WavSpec {
                    sample_rate: 48_000,
                    channels: 0
                },
                &[]
            )
            .is_err()
        );
    }

    #[test]
    fn file_round_trip_uses_a_temp_path() {
        let dir = std::env::temp_dir().join("bandori-audio-wav-test");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("roundtrip.wav");
        let path_str = path.to_string_lossy().to_string();
        let samples = vec![0.1, -0.2, 0.3, -0.4];
        let written = write_wav_file(&path_str, spec(), &samples).unwrap();
        assert_eq!(written, WAV_HEADER_BYTES + samples.len() * 2);
        let decoded = read_wav_file(&path_str).unwrap();
        assert_eq!(decoded.samples.len(), samples.len());
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn spec_serialises_camel_case() {
        let json = serde_json::to_string(&spec()).unwrap();
        assert_eq!(json, "{\"sampleRate\":48000,\"channels\":2}");
    }

    #[test]
    fn write_wav_quantization_rounds_half_lsb_instead_of_truncating() {
        // Half-LSB input (+0.5/32768 and -0.5/32768) must round away from zero (1, -1),
        // whereas truncating without round would emit (0, 0). Clamp to [-1, 1] stays intact.
        let input = [0.5 / 32768.0, -0.5 / 32768.0, 1.5, -1.5];
        let bytes = write_wav(spec(), &input).unwrap();
        let decoded = read_wav(&bytes).unwrap();
        let lsb = 1.0 / 32768.0;
        assert!((decoded.samples[0] - lsb).abs() < 1e-7, "{}", decoded.samples[0]);
        assert!((decoded.samples[1] + lsb).abs() < 1e-7, "{}", decoded.samples[1]);
        assert!((decoded.samples[2] - 32767.0 / 32768.0).abs() < 1e-7);
        assert!((decoded.samples[3] + 1.0).abs() < 1e-7);
    }
}
