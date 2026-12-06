export interface SilenceTrackerState {
  silentSinceMs: number | null;
  warnSilent: boolean;
}

export const SILENCE_THRESHOLD = 0.008;
export const SILENCE_WARNING_DURATION_MS = 60_000;

/**
 * Pure helper evaluating whether an audio stream has remained silent for 60 continuous seconds.
 * Resets immediately when any non-silent audio level is observed.
 */
export function evaluateSilenceState(
  prev: SilenceTrackerState,
  rmsLevel: number,
  nowMs: number,
  threshold: number = SILENCE_THRESHOLD,
  warningDurationMs: number = SILENCE_WARNING_DURATION_MS
): SilenceTrackerState {
  if (rmsLevel >= threshold) {
    return {
      silentSinceMs: null,
      warnSilent: false,
    };
  }

  const silentSinceMs = prev.silentSinceMs ?? nowMs;
  const elapsedSilentMs = nowMs - silentSinceMs;
  return {
    silentSinceMs,
    warnSilent: elapsedSilentMs >= warningDurationMs,
  };
}
