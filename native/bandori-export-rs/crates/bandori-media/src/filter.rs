//! `filter_chain_for_input` — build the `-vf` chain for a raw pipe input.
//!
//! The BT.709 `setparams` filter from [`bandori_core::color`] always comes
//! first (FFmpeg 7.0.2 regression guard) and the encoder family decides the
//! pixel format the chain ends in. VAAPI appends `hwupload` and skips a
//! redundant `format=nv12` when the pipe already delivers `nv12`.

use bandori_core::{Result, VideoFilterSpec, build_video_filter_chain, validate_filter_chain};

use crate::encoder::{EncoderFamily, backend_pixel_format};

/// Normalise a pixel-format name (`yuv420p`, `i420`, `nv12`, `rgba`, …).
pub fn normalize_pixel_format(value: &str) -> String {
    match value.trim().to_ascii_lowercase().as_str() {
        "i420" | "yuv420" => "yuv420p".to_string(),
        "rgb" | "rgb24" => "rgba".to_string(),
        other => other.to_string(),
    }
}

/// Build the `-vf` chain for a pipe whose frames arrive as `input_format`.
///
/// * `setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709`
///   is emitted first, before any `scale=`.
/// * `needs_scale == false` keeps the chain geometry-free (input already sized).
/// * VAAPI chains end in `hwupload`; when the input is already `nv12` the
///   redundant `format=nv12` is dropped.
pub fn filter_chain_for_input(
    input_format: &str,
    family: EncoderFamily,
    width: u32,
    height: u32,
    needs_scale: bool,
) -> Result<String> {
    let input = normalize_pixel_format(input_format);
    let target = backend_pixel_format(family);
    let vaapi = family == EncoderFamily::Vaapi;

    // VAAPI + nv12 input: the `format=nv12` filter would be a no-op.
    let skip_format = vaapi && input == target;

    let spec = VideoFilterSpec {
        width,
        height,
        needs_scale,
        output_format: if skip_format {
            None
        } else {
            Some(target.to_string())
        },
        tag_bt709: true,
        setsar: true,
        fps: None,
        scale_flags: "bicubic".to_string(),
    };

    let mut chain = build_video_filter_chain(&spec)?;
    if vaapi {
        if !chain.is_empty() {
            chain.push(',');
        }
        chain.push_str("hwupload");
    }
    validate_filter_chain(&chain)?;
    Ok(chain)
}

/// `-vf` chain for the pure software path (always `yuv420p`).
pub fn software_filter_chain(width: u32, height: u32, needs_scale: bool) -> Result<String> {
    filter_chain_for_input("rgba", EncoderFamily::Software, width, height, needs_scale)
}

#[cfg(test)]
mod tests {
    use super::*;
    use bandori_core::BT709_SETPARAMS;

    #[test]
    fn setparams_always_precedes_scale() {
        for family in [
            EncoderFamily::Nvenc,
            EncoderFamily::Qsv,
            EncoderFamily::Vaapi,
            EncoderFamily::Amf,
            EncoderFamily::VideoToolbox,
            EncoderFamily::Software,
        ] {
            let chain = filter_chain_for_input("rgba", family, 1920, 1080, true).unwrap();
            let tag = chain.find(BT709_SETPARAMS).expect("setparams present");
            let scale = chain.find("scale=1920:1080").expect("scale present");
            assert!(tag < scale, "{family:?}: {chain}");
        }
    }

    #[test]
    fn software_chain_ends_in_yuv420p_and_setsar() {
        let chain = software_filter_chain(1280, 720, true).unwrap();
        assert_eq!(
            chain,
            format!(
                "{BT709_SETPARAMS},scale=1280:720:flags=bicubic:out_color_matrix=bt709:out_range=tv,format=yuv420p,setsar=1"
            )
        );
    }

    #[test]
    fn qsv_and_amf_ask_for_nv12() {
        for family in [EncoderFamily::Qsv, EncoderFamily::Amf] {
            let chain = filter_chain_for_input("rgba", family, 1920, 1080, true).unwrap();
            assert!(chain.contains("format=nv12"), "{chain}");
            assert!(!chain.contains("hwupload"));
        }
    }

    #[test]
    fn vaapi_appends_hwupload() {
        let chain = filter_chain_for_input("rgba", EncoderFamily::Vaapi, 1920, 1080, true).unwrap();
        assert!(chain.ends_with(",hwupload"), "{chain}");
        assert!(chain.contains("format=nv12"));
    }

    #[test]
    fn vaapi_skips_redundant_format_filter_for_nv12_input() {
        let chain = filter_chain_for_input("nv12", EncoderFamily::Vaapi, 1920, 1080, true).unwrap();
        assert!(!chain.contains("format=nv12"), "{chain}");
        assert!(chain.ends_with(",hwupload"), "{chain}");
        // yuv420p input still needs the conversion.
        let chain =
            filter_chain_for_input("yuv420p", EncoderFamily::Vaapi, 1920, 1080, true).unwrap();
        assert!(chain.contains("format=nv12"), "{chain}");
    }

    #[test]
    fn no_scale_keeps_the_chain_geometry_free() {
        let chain = filter_chain_for_input("nv12", EncoderFamily::Qsv, 1920, 1080, false).unwrap();
        assert!(!chain.contains("scale="), "{chain}");
        assert!(chain.starts_with(BT709_SETPARAMS));
        assert!(chain.contains("format=nv12"));
    }

    #[test]
    fn i420_is_an_alias_for_yuv420p() {
        assert_eq!(normalize_pixel_format("I420"), "yuv420p");
        assert_eq!(normalize_pixel_format(" NV12 "), "nv12");
        assert_eq!(normalize_pixel_format("rgb24"), "rgba");
        let chain = filter_chain_for_input("i420", EncoderFamily::Software, 640, 360, true).unwrap();
        assert!(chain.contains("format=yuv420p"));
    }

    #[test]
    fn odd_geometry_is_rejected() {
        assert!(filter_chain_for_input("rgba", EncoderFamily::Software, 641, 360, true).is_err());
    }
}
