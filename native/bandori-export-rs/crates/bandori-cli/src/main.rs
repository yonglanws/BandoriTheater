//! `bandori-export-rs` — the standalone BandoriTheater export CLI.
//!
//! Every subcommand writes **exactly one line of JSON** to stdout:
//!
//! ```json
//! {"ok":true,"result":{…}}
//! {"ok":false,"error":"…"}
//! ```
//!
//! Commands: `version`, `plan-segments`, `mix-wav`, `lipsync`, `concat-mix`,
//! `pipe-encode` (plus `help`). Flags accept `--flag value` and `--flag=value`.

use std::collections::HashMap;
use std::io::Read;

use bandori_audio::{MixAudioPlan, mix_audio_plan, read_wav_file, decode_s16le, lip_sync_from_samples};
use bandori_core::{BandoriError, Result, SegmentPlan, SegmentRange, plan_segments_json};
use bandori_media::{ConcatMixSpec, run_concat_mix};
use bandori_pipe::{PipeSession, PipeSessionOptions};
use serde_json::{Value, json};

/// CLI protocol version reported by `version`.
pub const CLI_PROTOCOL: u32 = 1;

const HELP: &str = "\
bandori-export-rs — BandoriTheater native export CLI (1-line JSON stdout)

USAGE:
  bandori-export-rs <command> [flags]

COMMANDS:
  version
  plan-segments   --range <json> | --range-file <path> | --start-frame N --end-frame N --fps N
                  [--jobs N]
  mix-wav         --spec <json> | --spec-file <path> [--out <path>]
  lipsync         --wav <path> | --pcm <path> [--sample-rate N] [--channels N] [--fps N]
  concat-mix      --spec <json> | --spec-file <path> [--ffmpeg <path>]
  pipe-encode     --spec <json> | --spec-file <path> [--ffmpeg <path>] [--frames N]
  help

ENVIRONMENT:
  BANDORI_FFMPEG_PATH   FFmpeg binary used by concat-mix / pipe-encode
";

fn main() {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    match run(&argv) {
        Ok(result) => {
            println!("{}", json!({ "ok": true, "result": result }));
        }
        Err(error) => {
            println!(
                "{}",
                json!({
                    "ok": false,
                    "error": error.message(),
                    "code": error.code().as_str(),
                })
            );
            std::process::exit(1);
        }
    }
}

/// Parsed `--flag value` / `--flag=value` arguments.
struct Flags {
    values: HashMap<String, String>,
}

impl Flags {
    fn parse(argv: &[String]) -> Self {
        let mut values = HashMap::new();
        let mut index = 0usize;
        while index < argv.len() {
            let token = &argv[index];
            if let Some(rest) = token.strip_prefix("--") {
                if let Some((name, value)) = rest.split_once('=') {
                    values.insert(name.to_string(), value.to_string());
                    index += 1;
                    continue;
                }
                let name = rest.to_string();
                let next = argv.get(index + 1);
                match next {
                    Some(value) if !value.starts_with("--") => {
                        values.insert(name, value.clone());
                        index += 2;
                    }
                    _ => {
                        values.insert(name, "true".to_string());
                        index += 1;
                    }
                }
            } else {
                index += 1;
            }
        }
        Self { values }
    }

    fn get(&self, name: &str) -> Option<&str> {
        self.values.get(name).map(|v| v.as_str())
    }

    fn string(&self, name: &str) -> Option<String> {
        self.get(name).map(|v| v.to_string())
    }

    fn u32_or(&self, name: &str, default: u32) -> Result<u32> {
        match self.get(name) {
            None => Ok(default),
            Some(raw) => raw.parse::<u32>().map_err(|_| {
                BandoriError::invalid_argument(format!("--{name} expects an integer (got {raw})"))
            }),
        }
    }

    #[cfg(test)]
    fn f64_or(&self, name: &str, default: f64) -> Result<f64> {
        match self.get(name) {
            None => Ok(default),
            Some(raw) => raw.parse::<f64>().map_err(|_| {
                BandoriError::invalid_argument(format!("--{name} expects a number (got {raw})"))
            }),
        }
    }

    fn flag(&self, name: &str) -> bool {
        self.get(name).is_some()
    }
}

/// Read a JSON document from `--<name>` or `--<name>-file`.
fn read_json_arg(flags: &Flags, name: &str) -> Result<String> {
    if let Some(inline) = flags.string(name) {
        return Ok(inline);
    }
    if let Some(path) = flags.string(&format!("{name}-file")) {
        return std::fs::read_to_string(&path).map_err(|source| BandoriError::Io {
            message: format!("read {path}"),
            source,
        });
    }
    Err(BandoriError::invalid_argument(format!(
        "missing --{name} <json> (or --{name}-file <path>)"
    )))
}

fn ffmpeg_path(flags: &Flags) -> String {
    if let Some(explicit) = flags.string("ffmpeg") {
        return explicit;
    }
    if let Ok(from_env) = std::env::var("BANDORI_FFMPEG_PATH")
        && !from_env.is_empty()
    {
        return from_env;
    }
    "ffmpeg".to_string()
}

/// Dispatch a parsed command line.
fn run(argv: &[String]) -> Result<Value> {
    let Some(command) = argv.first() else {
        return Err(BandoriError::invalid_argument(
            "missing command (try `bandori-export-rs help`)",
        ));
    };
    let flags = Flags::parse(&argv[1..]);
    match command.as_str() {
        "version" | "--version" | "-V" => cmd_version(),
        "plan-segments" | "planSegments" => cmd_plan_segments(&flags),
        "mix-wav" | "mixWav" => cmd_mix_wav(&flags),
        "lipsync" | "lip-sync" | "lipSync" => cmd_lipsync(&flags),
        "concat-mix" | "concat-segments" | "concatMix" => cmd_concat_mix(&flags),
        "pipe-encode" | "pipeEncode" => cmd_pipe_encode(&flags),
        "help" | "--help" | "-h" => Ok(json!({ "usage": HELP })),
        other => Err(BandoriError::invalid_argument(format!(
            "unknown command: {other}"
        ))),
    }
}

fn cmd_version() -> Result<Value> {
    Ok(json!({
        "name": "bandori-export-rs",
        "version": env!("CARGO_PKG_VERSION"),
        "protocol": CLI_PROTOCOL,
        "crates": {
            "bandori-core": env!("CARGO_PKG_VERSION"),
            "bandori-media": env!("CARGO_PKG_VERSION"),
            "bandori-pipe": env!("CARGO_PKG_VERSION"),
            "bandori-audio": env!("CARGO_PKG_VERSION"),
            "bandori-bridge": env!("CARGO_PKG_VERSION"),
        },
    }))
}

fn cmd_plan_segments(flags: &Flags) -> Result<Value> {
    let jobs = flags.u32_or("jobs", 1)?;
    let range_json = if flags.flag("range") || flags.flag("range-file") {
        read_json_arg(flags, "range")?
    } else if flags.flag("start-frame") || flags.flag("end-frame") {
        let start = flags.u32_or("start-frame", 0)?;
        let end = flags.u32_or("end-frame", 0)?;
        let fps = flags.u32_or("fps", 30)?;
        let range = SegmentRange {
            start_frame: start,
            end_frame: end,
            fps,
        };
        serde_json::to_string(&range)?
    } else {
        return Err(BandoriError::invalid_argument(
            "plan-segments requires --range <json> (or --range-file <path>) or --start-frame/--end-frame",
        ));
    };
    let plan_json = plan_segments_json(&range_json, jobs)?;
    let plan: SegmentPlan = serde_json::from_str(&plan_json)?;
    Ok(serde_json::to_value(plan)?)
}

fn cmd_mix_wav(flags: &Flags) -> Result<Value> {
    let spec = read_json_arg(flags, "spec")?;
    let plan: MixAudioPlan = serde_json::from_str(&spec)?;
    let out = flags.string("out");
    let report = mix_audio_plan(&plan, out.as_deref())?;
    Ok(serde_json::to_value(report)?)
}

fn cmd_lipsync(flags: &Flags) -> Result<Value> {
    let fps = flags.u32_or("fps", 30)?;
    let values = if let Some(path) = flags.string("wav") {
        let data = read_wav_file(&path)?;
        lip_sync_from_samples(&data.samples, data.spec.sample_rate, fps, data.spec.channels)
    } else if let Some(path) = flags.string("pcm") {
        let sample_rate = flags.u32_or("sample-rate", 48_000)?;
        let channels = flags.u32_or("channels", 1)? as u16;
        let mut bytes = Vec::new();
        std::fs::File::open(&path)
            .map_err(|source| BandoriError::Io {
                message: format!("open {path}"),
                source,
            })?
            .read_to_end(&mut bytes)?;
        let samples = decode_s16le(&bytes);
        lip_sync_from_samples(&samples, sample_rate, fps, channels)
    } else {
        return Err(BandoriError::invalid_argument(
            "lipsync requires --wav <path> or --pcm <path>",
        ));
    };

    Ok(json!({ "fps": fps, "values": values }))
}

fn cmd_concat_mix(flags: &Flags) -> Result<Value> {
    let spec_json = read_json_arg(flags, "spec")?;
    let spec: ConcatMixSpec = serde_json::from_str(&spec_json)?;
    let report = run_concat_mix(&ffmpeg_path(flags), &spec)?;
    Ok(serde_json::to_value(report)?)
}

fn cmd_pipe_encode(flags: &Flags) -> Result<Value> {
    let spec_json = read_json_arg(flags, "spec")?;
    let mut opts: PipeSessionOptions = serde_json::from_str(&spec_json)?;
    if let Some(explicit) = flags.string("ffmpeg") {
        opts.ffmpeg_path = explicit;
    } else if opts.ffmpeg_path.is_empty() || opts.ffmpeg_path == "ffmpeg" {
        opts.ffmpeg_path = ffmpeg_path(flags);
    }

    let frame_bytes = opts.frame_bytes();
    let max_frames = match flags.get("frames") {
        Some(raw) => Some(raw.parse::<u64>().map_err(|_| {
            BandoriError::invalid_argument(format!("--frames expects an integer (got {raw})"))
        })?),
        None => None,
    };

    let mut session = PipeSession::spawn(opts)?;
    let mut stdin = std::io::stdin();
    let mut frame = vec![0u8; frame_bytes];
    let mut written = 0u64;

    loop {
        if let Some(limit) = max_frames
            && written >= limit
        {
            break;
        }
        match stdin.read_exact(&mut frame) {
            Ok(()) => {
                session.write_frame(&frame)?;
                written += 1;
            }
            Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(error) => return Err(error.into()),
        }
    }

    let report = session.finish()?;
    Ok(serde_json::to_value(report)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(values: &[&str]) -> Vec<String> {
        values.iter().map(|v| v.to_string()).collect()
    }

    #[test]
    fn flag_parser_handles_both_spellings() {
        let flags = Flags::parse(&args(&["--jobs", "4", "--fps=30", "--verbose"]));
        assert_eq!(flags.get("jobs"), Some("4"));
        assert_eq!(flags.get("fps"), Some("30"));
        assert!(flags.flag("verbose"));
        assert_eq!(flags.get("missing"), None);
    }

    #[test]
    fn flag_parser_stops_values_at_the_next_flag() {
        let flags = Flags::parse(&args(&["--jobs", "--fps", "30"]));
        assert_eq!(flags.get("jobs"), Some("true"));
        assert_eq!(flags.get("fps"), Some("30"));
    }

    #[test]
    fn numeric_flag_helpers_reject_garbage() {
        let flags = Flags::parse(&args(&["--jobs", "many"]));
        assert!(flags.u32_or("jobs", 1).is_err());
        assert_eq!(flags.u32_or("missing", 7).unwrap(), 7);
        let flags = Flags::parse(&args(&["--fps", "29.97"]));
        assert!((flags.f64_or("fps", 30.0).unwrap() - 29.97).abs() < 1e-9);
    }

    #[test]
    fn version_reports_name_version_and_protocol() {
        let value = run(&args(&["version"])).unwrap();
        assert_eq!(value["name"], "bandori-export-rs");
        assert_eq!(value["protocol"], 1);
        assert!(!value["version"].as_str().unwrap().is_empty());
        assert!(value["crates"]["bandori-core"].is_string());
    }

    #[test]
    fn plan_segments_accepts_inline_json_and_individual_flags() {
        let value = run(&args(&[
            "plan-segments",
            "--range",
            r#"{"startFrame":0,"endFrame":7200,"fps":30}"#,
            "--jobs",
            "4",
        ]))
        .unwrap();
        assert_eq!(value["jobs"], 4);
        assert_eq!(value["totalFrames"], 7200);
        assert_eq!(value["segments"].as_array().unwrap().len(), 4);
        assert_eq!(value["segments"][0]["startFrame"], 0);
        assert_eq!(value["segments"][3]["endFrame"], 7200);

        let value = run(&args(&[
            "plan-segments",
            "--start-frame",
            "0",
            "--end-frame",
            "1800",
            "--fps",
            "30",
            "--jobs",
            "2",
        ]))
        .unwrap();
        assert_eq!(value["jobs"], 2);
        assert_eq!(value["segments"][0]["frameCount"], 900);
    }

    #[test]
    fn plan_segments_clamps_jobs_to_the_frame_budget() {
        let value = run(&args(&[
            "plan-segments",
            "--range",
            r#"{"startFrame":0,"endFrame":900,"fps":30}"#,
            "--jobs",
            "8",
        ]))
        .unwrap();
        assert_eq!(value["jobs"], 1);
        assert_eq!(value["segments"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn unknown_commands_and_missing_arguments_are_errors() {
        assert!(run(&args(&["nope"])).is_err());
        assert!(run(&[]).is_err());
        assert!(run(&args(&["plan-segments"])).is_err());
        assert!(run(&args(&["lipsync", "--fps", "30"])).is_err());
    }

    #[test]
    fn help_lists_every_command() {
        let value = run(&args(&["help"])).unwrap();
        let usage = value["usage"].as_str().unwrap();
        for command in [
            "version",
            "plan-segments",
            "mix-wav",
            "lipsync",
            "concat-mix",
            "pipe-encode",
        ] {
            assert!(usage.contains(command), "help is missing {command}");
        }
    }

    #[test]
    fn lipsync_reads_a_wav_file_and_returns_fps_values() {
        let dir = std::env::temp_dir().join(format!("bandori-cli-lipsync-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("tone.wav");
        let path_str = path.to_string_lossy().to_string();

        let sample_rate = 48_000u32;
        let samples: Vec<f32> = (0..sample_rate)
            .map(|i| {
                let t = i as f32 / sample_rate as f32;
                (2.0 * std::f32::consts::PI * 440.0 * t).sin() * 0.6
            })
            .collect();
        bandori_audio::write_wav_file(
            &path_str,
            bandori_audio::WavSpec {
                sample_rate,
                channels: 1,
            },
            &samples,
        )
        .unwrap();

        let value = run(&args(&["lipsync", "--wav", &path_str, "--fps", "30"])).unwrap();
        assert_eq!(value["fps"], 30);
        let values = value["values"].as_array().unwrap();
        assert_eq!(values.len(), 30);
        assert!(values.iter().any(|v| v.as_f64().unwrap() > 0.3));
        assert!(values.iter().all(|v| (0.0..=1.0).contains(&v.as_f64().unwrap())));

        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn mix_wav_writes_a_wav_from_a_plan_file() {
        let dir = std::env::temp_dir().join(format!("bandori-cli-mix-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let bgm_path = dir.join("bgm.wav");
        let out_path = dir.join("mix.wav");
        bandori_audio::write_wav_file(
            &bgm_path.to_string_lossy(),
            bandori_audio::WavSpec {
                sample_rate: 48_000,
                channels: 1,
            },
            &vec![0.25f32; 24_000],
        )
        .unwrap();

        let spec = json!({
            "sampleRate": 48000,
            "channels": 2,
            "totalFrames": 30,
            "fps": 30,
            "bgm": [{
                "path": bgm_path.to_string_lossy(),
                "startSec": 0.0,
                "durationSec": 0.5,
                "volume": 1.0,
                "fadeInSec": 0.0,
                "fadeOutSec": 0.0,
                "loop": false
            }],
            "outPath": out_path.to_string_lossy(),
        })
        .to_string();

        let value = run(&args(&["mix-wav", "--spec", &spec])).unwrap();
        assert_eq!(value["sampleRate"], 48_000);
        assert_eq!(value["channels"], 2);
        assert_eq!(value["samples"], 48_000);
        assert!(out_path.exists());
        let bytes = std::fs::metadata(&out_path).unwrap().len();
        assert!(bytes > 44);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
