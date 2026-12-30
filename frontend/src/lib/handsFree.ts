// MODIFIED FOR PENCIL: added "Wake up Pencil" wake-phrase helpers and 20s follow-up window.

/** Follow-up window (ms) after Pencil finishes speaking before the wake phrase is needed again. */
export const FOLLOW_UP_MS = 20_000;

/** Matches "Wake up Pencil" (with common speech-to-text spellings of "Pencil"). */
export const WAKE_PHRASE_RE = /\bwake\s+up[,.\s]+(?:pencil|pensil|pencile|pen\s+sill)\b/i;

const WAKE_STRIP_RE = new RegExp(`^.*?${WAKE_PHRASE_RE.source}[,.!?\\s]*`, 'i');

export function hasWakePhrase(text: string): boolean {
  return WAKE_PHRASE_RE.test(text);
}

export function stripWakePhrase(text: string): string {
  return text.replace(WAKE_STRIP_RE, '').trim();
}

export type AutoStartMicInput = {
  autoListen: boolean;
  tourOpen: boolean;
  onPhone: boolean;
  alreadyAttempted: boolean;
  micActive: boolean;
};

/**
 * Decide whether the HUD should automatically open the microphone on mount or
 * when returning from the onboarding tour. Uses `alreadyAttempted` so a manual
 * mute/stop by the user is respected for the rest of the session.
 */
export function shouldAutoStartMic({
  autoListen,
  tourOpen,
  onPhone,
  alreadyAttempted,
  micActive,
}: AutoStartMicInput): boolean {
  if (!autoListen) return false;
  if (tourOpen || onPhone || alreadyAttempted || micActive) return false;
  return true;
}

/**
 * Standby hint shown in the empty transcript area so new users know how to
 * talk either by hotkey/orb or with Hands-free enabled.
 */
export function transcriptStandbyHint(autoListen: boolean, wakeWord: boolean): string {
  if (autoListen) {
    return wakeWord
      ? 'Hands-free is on — say “Wake up Pencil”, then speak. You can also press Space or type below.'
      : 'Hands-free is on — speak anytime without pressing Space. You can also type below.';
  }
  return 'Press Space, tap the core, or enable Hands-free to speak. You can also type below.';
}
