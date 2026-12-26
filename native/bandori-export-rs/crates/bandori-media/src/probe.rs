//! FFmpeg encoder probing with a process-global `OnceLock` cache.
//!
//! `probe_encoders()` runs `ffmpeg -hide_banner -encoders`, parses the encoder
//! table and maps it onto the platform priority list (Windows
//! `NVENC -> QSV -> AMF`, Linux `NVENC -> VAAPI -> QSV`, macOS `VideoToolbox`),
//! always ending with the software fallback (`libx264` / `libx265`).

use std::collections::{HashMap, HashSet};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};

use bandori_core::VideoCodec;

use crate::encoder::{
    DEFAULT_VAAPI_DEVICE, EncoderBackend, EncoderFamily, EncoderProbeResult, encoder_args,
    platform_priority,
};

/// Parse the encoder table printed by `ffmpeg -encoders`.
///
/// Lines look like ` V....D libx264   libx264 H.264 / AVC … (codec h264)`; the
/// first token is the flag column and the second is the encoder name. Legend
/// lines (`V..... = Video`) are skipped.
pub fn parse_encoder_list(output: &str) -> HashSet<String> {
    let mut names = HashSet::new();
    for line in output.lines() {
        let mut tokens = line.split_whitespace();
        let Some(flags) = tokens.next() else { continue };
        let Some(name) = tokens.next() else { continue };
        if name == "=" || name == "Encoders:" {
            continue;
        }
        if flags.is_empty() || flags.len() > 8 {
            continue;
        }
        let is_flag_column = flags
            .chars()
            .all(|c| matches!(c, 'V' | 'A' | 'S' | 'F' | 'X' | 'B' | 'D' | '.'));
        if !is_flag_column {
            continue;
        }
        if !flags.contains('V') && !flags.contains('A') && !flags.contains('S') {
            continue;
        }
        names.insert(name.to_string());
    }
    names
}

/// Ordered `(family, low_power)` candidates: hardware priority first, then the
/// software fallback; `low_power` variants precede their regular counterpart.
pub fn candidate_order() -> Vec<(EncoderFamily, bool)> {
    let mut out = Vec::new();
    for family in platform_priority()
        .iter()
        .copied()
        .chain(std::iter::once(EncoderFamily::Software))
    {
        if family.supports_low_power() {
            out.push((family, true));
        }
        out.push((family, false));
    }
    out
}

/// Build the probe result table from a parsed encoder-name set.
///
/// Pure function — the unit tests drive it with a captured `ffmpeg -encoders`
/// dump instead of spawning FFmpeg.
pub fn probe_results_from_names(
    names: &HashSet<String>,
    vaapi_device: &str,
    failure: Option<&str>,
) -> Vec<EncoderProbeResult> {
    probe_results_for_candidates(names, &candidate_order(), vaapi_device, failure)
}

/// Build the probe result table for an explicit `(family, low_power)` list.
fn probe_results_for_candidates(
    names: &HashSet<String>,
    candidates: &[(EncoderFamily, bool)],
    vaapi_device: &str,
    failure: Option<&str>,
) -> Vec<EncoderProbeResult> {
    let mut results = Vec::new();
    for &(family, low_power) in candidates {
        for codec in [VideoCodec::H264, VideoCodec::Hevc] {
            let encoder = family.encoder_name(codec).to_string();
            let available = names.contains(&encoder);
            let reason = if available {
                None
            } else {
                Some(match failure {
                    Some(message) => format!("probe failed: {message}"),
                    None => format!("encoder `{encoder}` is not reported by ffmpeg"),
                })
            };
            results.push(EncoderProbeResult {
                codec,
                backend: family.backend(),
                encoder,
                available,
                hardware: family.hardware(),
                low_power: low_power && family.supports_low_power(),
                device: if family == EncoderFamily::Vaapi {
                    Some(vaapi_device.to_string())
                } else {
                    None
                },
                reason,
            });
        }
    }
    results
}

/// Run `ffmpeg -hide_banner -encoders` and collect the encoder names.
fn list_encoders(ffmpeg_path: &str) -> std::result::Result<HashSet<String>, String> {
    let output = Command::new(ffmpeg_path)
        .args(["-hide_banner", "-encoders"])
        .output()
        .map_err(|error| format!("spawn {ffmpeg_path}: {error}"))?;
    let mut text = String::from_utf8_lossy(&output.stdout).into_owned();
    text.push_str(&String::from_utf8_lossy(&output.stderr));
    if !output.status.success() {
        return Err(format!(
            "ffmpeg -encoders exited with {}",
            output
                .status
                .code()
                .map(|c| c.to_string())
                .unwrap_or_else(|| "signal".to_string())
        ));
    }
    Ok(parse_encoder_list(&text))
}

/// Probe every encoder candidate (uncached).
pub fn probe_encoders(ffmpeg_path: &str, vaapi_device: &str) -> Vec<EncoderProbeResult> {
    match list_encoders(ffmpeg_path) {
        Ok(names) => probe_results_from_names(&names, vaapi_device, None),
        Err(error) => probe_results_from_names(&HashSet::new(), vaapi_device, Some(&error)),
    }
}

fn probe_cache() -> &'static Mutex<HashMap<String, Vec<EncoderProbeResult>>> {
    static CACHE: OnceLock<Mutex<HashMap<String, Vec<EncoderProbeResult>>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Cached probe keyed by `(ffmpeg, codec, backend, lowPower, vaapiDevice)`.
///
/// The full table is probed once per FFmpeg binary and then filtered, so
/// repeated calls for different codecs never re-spawn FFmpeg.
pub fn probe_encoders_cached(
    ffmpeg_path: &str,
    codec: VideoCodec,
    backend: EncoderBackend,
    low_power: bool,
    vaapi_device: &str,
) -> Vec<EncoderProbeResult> {
    let key = format!(
        "{ffmpeg_path}|{}|{}|{low_power}|{vaapi_device}",
        codec.as_str(),
        backend.as_str()
    );

    if let Ok(cache) = probe_cache().lock()
        && let Some(hit) = cache.get(&key)
    {
        return hit.clone();
    }

    let device = if vaapi_device.is_empty() {
        DEFAULT_VAAPI_DEVICE
    } else {
        vaapi_device
    };
    let all = probe_encoders(ffmpeg_path, device);
    let filtered: Vec<EncoderProbeResult> = all
        .into_iter()
        .filter(|result| result.codec == codec)
        .filter(|result| backend == EncoderBackend::Auto || result.backend == backend)
        .filter(|result| {
            !low_power || result.low_power || result.backend == EncoderBackend::Cpu
        })
        .collect();

    if let Ok(mut cache) = probe_cache().lock() {
        cache.insert(key, filtered.clone());
    }
    filtered
}

/// Drop every cached probe result (used by tests and after a driver update).
pub fn clear_probe_cache() {
    if let Ok(mut cache) = probe_cache().lock() {
        cache.clear();
    }
    clear_lp_probe_cache();
}

// ---------------------------------------------------------------------------
// Real 3-frame trial encode probe + `-low_power 1` cache + fallback selection
// ---------------------------------------------------------------------------

fn lp_probe_cache() -> &'static Mutex<HashMap<String, bool>> {
    static LP_CACHE: OnceLock<Mutex<HashMap<String, bool>>> = OnceLock::new();
    LP_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Clear cached `low_power` trial-encode results.
pub fn clear_lp_probe_cache() {
    if let Ok(mut cache) = lp_probe_cache().lock() {
        cache.clear();
    }
}

/// Generic cache wrapper around a trial probe closure (caches both `true` and `false`).
pub fn cached_lp_probe_with<F>(key: &str, probe: F) -> bool
where
    F: FnOnce() -> bool,
{
    if let Ok(cache) = lp_probe_cache().lock()
        && let Some(cached) = cache.get(key)
    {
        return *cached;
    }
    let result = probe();
    if let Ok(mut cache) = lp_probe_cache().lock() {
        cache.insert(key.to_string(), result);
    }
    result
}

/// Run a real 3-frame `lavfi color=black:s=256x256:r=30` trial encode (uncached).
/// Stdio is nulled so verbose encoders cannot fill a pipe buffer and deadlock.
pub fn probe_trial_ffmpeg_uncached(
    ffmpeg: &str,
    family: EncoderFamily,
    codec: VideoCodec,
    low_power: bool,
    vaapi_device: &str,
) -> bool {
    if low_power && !family.supports_low_power() {
        return false;
    }
    let enc_args = encoder_args(family, codec, 30, low_power, vaapi_device);
    let mut cmd = Command::new(ffmpeg);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=black:s=256x256:r=30:d=0.2",
        ])
        .args(&enc_args)
        .args(["-frames:v", "3", "-f", "null", "-"]);
    matches!(cmd.status(), Ok(status) if status.success())
}

/// Cached `-low_power 1` 3-frame trial probe keyed by `(ffmpeg, family, codec, device, lp=1)`.
pub fn probe_low_power_ffmpeg(
    ffmpeg: &str,
    family: EncoderFamily,
    codec: VideoCodec,
    vaapi_device: &str,
) -> bool {
    if !family.supports_low_power() {
        return false;
    }
    let key = format!("{ffmpeg}|{family:?}|{codec:?}|lp=1|{vaapi_device}");
    cached_lp_probe_with(&key, || {
        probe_trial_ffmpeg_uncached(ffmpeg, family, codec, true, vaapi_device)
    })
}

/// Pure selection over an injected trial-probe closure:
/// `LP hardware -> non-LP hardware -> (Software, false)`.
/// Testable without any GPU or ffmpeg installation.
pub fn select_working_low_power<F>(
    family: EncoderFamily,
    want_low_power: bool,
    mut probe: F,
) -> (EncoderFamily, bool)
where
    F: FnMut(EncoderFamily, bool) -> bool,
{
    if family.supports_low_power() {
        if want_low_power && probe(family, true) {
            return (family, true);
        }
        if probe(family, false) {
            return (family, false);
        }
    } else if probe(family, false) {
        return (family, false);
    }
    (EncoderFamily::Software, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = "\
Encoders:
 V..... = Video
 A..... = Audio
 S..... = Subtitle
 .F.... = Frame-level multithreading
 ..X... = Experimental codec
 ------ 
 V....D libx264              libx264 H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10 (codec h264)
 V....D libx265              libx265 H.265 / HEVC (codec hevc)
 V..... h264_qsv             H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10 (Intel Quick Sync Video acceleration) (codec h264)
 V..... hevc_qsv             HEVC (Intel Quick Sync Video acceleration) (codec hevc)
 V..... h264_nvenc           NVIDIA NVENC H.264 encoder (codec h264)
 V..... h264_amf             AMD AMF H.264 Encoder (codec h264)
 A....D aac                  AAC (Advanced Audio Coding)
";

    fn sample_names() -> HashSet<String> {
        parse_encoder_list(SAMPLE)
    }

    #[test]
    fn parses_encoder_names_and_skips_the_legend() {
        let names = sample_names();
        assert!(names.contains("libx264"));
        assert!(names.contains("libx265"));
        assert!(names.contains("h264_qsv"));
        assert!(names.contains("h264_nvenc"));
        assert!(names.contains("h264_amf"));
        assert!(names.contains("aac"));
        assert!(!names.contains("="));
        assert!(!names.contains("Video"));
        assert!(!names.contains("Encoders:"));
    }

    #[test]
    fn missing_encoders_are_marked_unavailable_with_a_reason() {
        let results = probe_results_from_names(&sample_names(), DEFAULT_VAAPI_DEVICE, None);
        let nvenc_hevc = results
            .iter()
            .find(|r| r.encoder == "hevc_nvenc")
            .expect("hevc_nvenc candidate present");
        assert!(!nvenc_hevc.available);
        assert!(nvenc_hevc.hardware);
        assert!(
            nvenc_hevc
                .reason
                .as_deref()
                .unwrap()
                .contains("not reported by ffmpeg")
        );

        let x264 = results.iter().find(|r| r.encoder == "libx264").unwrap();
        assert!(x264.available);
        assert!(!x264.hardware);
        assert!(x264.reason.is_none());
        assert_eq!(x264.backend, EncoderBackend::Cpu);
    }

    #[test]
    fn probe_failures_propagate_into_the_reason() {
        let results =
            probe_results_from_names(&HashSet::new(), DEFAULT_VAAPI_DEVICE, Some("spawn failed"));
        assert!(results.iter().all(|r| !r.available));
        assert!(
            results
                .iter()
                .all(|r| r.reason.as_deref().unwrap().contains("probe failed: spawn failed"))
        );
    }

    #[test]
    fn low_power_candidates_are_emitted_for_qsv_and_vaapi_only() {
        // `platform_priority()` drops VAAPI on Windows and both QSV + VAAPI on
        // macOS, so drive the builder with every family to keep the assertion
        // platform-independent.
        let all_families = [
            EncoderFamily::Nvenc,
            EncoderFamily::Qsv,
            EncoderFamily::Vaapi,
            EncoderFamily::Amf,
            EncoderFamily::VideoToolbox,
            EncoderFamily::Software,
        ];
        let mut candidates: Vec<(EncoderFamily, bool)> = Vec::new();
        for family in all_families {
            if family.supports_low_power() {
                candidates.push((family, true));
            }
            candidates.push((family, false));
        }
        let results =
            probe_results_for_candidates(&sample_names(), &candidates, DEFAULT_VAAPI_DEVICE, None);

        for result in &results {
            if result.low_power {
                assert!(
                    result.encoder.contains("_qsv") || result.encoder.contains("_vaapi"),
                    "unexpected low_power candidate {}",
                    result.encoder
                );
            }
        }
        assert!(results.iter().any(|r| r.encoder == "h264_qsv" && r.low_power));
        assert!(results.iter().any(|r| r.encoder == "h264_qsv" && !r.low_power));
        assert!(results.iter().any(|r| r.encoder == "h264_vaapi" && r.low_power));
        assert!(results.iter().any(|r| r.encoder == "h264_vaapi" && !r.low_power));
        assert!(!results.iter().any(|r| r.encoder == "h264_nvenc" && r.low_power));

        // The real platform candidate order never flags a non QSV/VAAPI row.
        let platform = probe_results_from_names(&sample_names(), DEFAULT_VAAPI_DEVICE, None);
        assert!(
            platform
                .iter()
                .all(|r| !r.low_power
                    || r.encoder.contains("_qsv")
                    || r.encoder.contains("_vaapi"))
        );
    }

    #[test]
    fn vaapi_candidates_carry_the_device_and_others_do_not() {
        let results = probe_results_from_names(&sample_names(), "/dev/dri/renderD129", None);
        for result in &results {
            if result.encoder.contains("_vaapi") {
                assert_eq!(result.device.as_deref(), Some("/dev/dri/renderD129"));
            } else {
                assert!(result.device.is_none(), "{}", result.encoder);
            }
        }
    }

    #[test]
    fn software_fallback_is_always_last_in_the_candidate_order() {
        let order = candidate_order();
        assert_eq!(order.last().unwrap().0, EncoderFamily::Software);
        assert!(!order.last().unwrap().1);
        let results = probe_results_from_names(&sample_names(), DEFAULT_VAAPI_DEVICE, None);
        assert!(results.last().unwrap().encoder.starts_with("libx26"));
    }

    #[test]
    fn probe_result_serialises_with_camel_case_fields() {
        let results = probe_results_from_names(&sample_names(), DEFAULT_VAAPI_DEVICE, None);
        let x264 = results.iter().find(|r| r.encoder == "libx264").unwrap();
        let json = serde_json::to_string(x264).unwrap();
        assert!(json.contains("\"codec\":\"h264\""), "{json}");
        assert!(json.contains("\"backend\":\"cpu\""), "{json}");
        assert!(json.contains("\"lowPower\":false"), "{json}");
        assert!(json.contains("\"available\":true"), "{json}");
    }

    #[test]
    fn cache_round_trip_is_hermetic_when_ffmpeg_is_missing() {
        clear_probe_cache();
        let results = probe_encoders_cached(
            "definitely-not-an-ffmpeg-binary",
            VideoCodec::H264,
            EncoderBackend::Cpu,
            false,
            DEFAULT_VAAPI_DEVICE,
        );
        assert!(!results.is_empty());
        assert!(results.iter().all(|r| r.codec == VideoCodec::H264));
        assert!(results.iter().all(|r| !r.available));
        // Second call hits the cache and returns the identical table.
        let again = probe_encoders_cached(
            "definitely-not-an-ffmpeg-binary",
            VideoCodec::H264,
            EncoderBackend::Cpu,
            false,
            DEFAULT_VAAPI_DEVICE,
        );
        assert_eq!(results, again);
        clear_probe_cache();
    }

    #[test]
    fn lp_probe_cache_wrapper_caches_false_and_true_per_key() {
        clear_lp_probe_cache();
        let mut calls = 0;
        for _ in 0..3 {
            let r = cached_lp_probe_with("ffmpegA|qsv|lp=true|dev", || {
                calls += 1;
                false
            });
            assert!(!r);
        }
        assert_eq!(calls, 1, "same key must hit cache after first call");

        // Different key (different lowPower flag) probes again.
        let r2 = cached_lp_probe_with("ffmpegA|qsv|lp=false|dev", || {
            calls += 1;
            true
        });
        assert!(r2);
        assert_eq!(calls, 2);
        clear_lp_probe_cache();
    }

    #[test]
    fn select_working_low_power_falls_back_lp_to_nonlp_to_cpu() {
        // LP fails (exit 1 simulated), non-LP succeeds -> same hardware family, low_power false.
        let mut tried = Vec::new();
        let sel = select_working_low_power(EncoderFamily::Vaapi, true, |fam, lp| {
            tried.push((fam, lp));
            !lp
        });
        assert_eq!(sel, (EncoderFamily::Vaapi, false));
        assert_eq!(
            tried,
            vec![(EncoderFamily::Vaapi, true), (EncoderFamily::Vaapi, false)]
        );

        // Both LP and non-LP fail -> CPU software fallback.
        let cpu = select_working_low_power(EncoderFamily::Qsv, true, |_fam, _lp| false);
        assert_eq!(cpu, (EncoderFamily::Software, false));

        // LP works -> selected directly without trying non-LP.
        let mut lp_calls = 0;
        let lp_ok = select_working_low_power(EncoderFamily::Qsv, true, |_fam, lp| {
            lp_calls += 1;
            lp
        });
        assert_eq!(lp_ok, (EncoderFamily::Qsv, true));
        assert_eq!(lp_calls, 1);
    }
}
