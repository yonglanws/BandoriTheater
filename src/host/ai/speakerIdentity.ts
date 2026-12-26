import { getCharacterProfile } from '../../common/bandori/characters.js';
import { DUO_SPEAKER_ID, type SayBeat } from '../../common/storySchema.js';

/** Canonical short CN display name for a character speaker; sentinel speakers keep their label. */
export function canonicalSpeakerLabel(
  speakerId: number,
  fallbackName?: string,
  defaultSentinelLabel = '旁白',
): string {
  const trimmedFallback = fallbackName?.trim() ?? '';
  if (speakerId === 0 || speakerId === DUO_SPEAKER_ID) {
    return trimmedFallback || defaultSentinelLabel;
  }
  const profile = getCharacterProfile(speakerId);
  if (profile === undefined) return trimmedFallback || `#${speakerId}`;
  const parts = profile.name.cn
    .trim()
    .split(/[\s\u3000]+/)
    .filter(Boolean);
  return parts[parts.length - 1] ?? profile.name.cn;
}

/** Bind normal speaker nameplates to `speakerId` so TTS actor and subtitle never diverge. */
export function canonicalizeSayBeat(beat: SayBeat): SayBeat {
  if (beat.speakerId <= 0 || beat.speakerId >= DUO_SPEAKER_ID) return beat;
  const displayName = canonicalSpeakerLabel(beat.speakerId, beat.displayName);
  return displayName === beat.displayName ? beat : { ...beat, displayName };
}
