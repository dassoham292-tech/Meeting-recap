import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Mic, MicOff, RotateCcw, Square, Trash2 } from 'lucide-react';
import { api, ApiError } from '../api';
import type { AppPublicConfig, ProcessingStep, RecordingSession, SavedResult, User } from '../types';
import { evaluateSilenceState, type SilenceTrackerState } from '../utils/audioSilence';
import { ReauthModal } from './ReauthModal';
import { ResultView } from './ResultView';

interface RecordViewProps {
  user: User;
  config: AppPublicConfig;
  onUserUpdated: (user: User) => void;
  onResultCreated: (result: SavedResult) => void;
}

interface PendingChunk {
  seq: number;
  blob: Blob;
  durationSeconds: number;
}

type ViewPhase = 'idle' | 'recording' | 'processing' | 'failed' | 'done';

function formatElapsed(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  return [h, m, s].map((v) => String(v).padStart(2, '0')).join(':');
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getSupportedAudioMimeType(): string {
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];
  for (const mime of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return '';
}

const PROGRESS_STEPS: Array<{ key: 'uploading' | 'transcribing' | 'summarising'; label: string }> = [
  { key: 'uploading', label: 'Uploading' },
  { key: 'transcribing', label: 'Transcribing' },
  { key: 'summarising', label: 'Summarising' },
];

export function RecordView({
  user,
  config,
  onUserUpdated,
  onResultCreated,
}: RecordViewProps) {
  const [phase, setPhase] = useState<ViewPhase>('idle');
  const [includeMic, setIncludeMic] = useState(true);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [audioLevel, setAudioLevel] = useState(0);
  const [silenceWarning, setSilenceWarning] = useState(false);
  const [micNote, setMicNote] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [networkBanner, setNetworkBanner] = useState<string | null>(null);
  const [showReauthModal, setShowReauthModal] = useState(false);

  const [activeRecordingId, setActiveRecordingId] = useState<string | null>(null);
  const [uploadedChunksCount, setUploadedChunksCount] = useState(0);
  const [uploadedBytes, setUploadedBytes] = useState(0);
  const [pendingChunksCount, setPendingChunksCount] = useState(0);
  const [processingStep, setProcessingStep] = useState<ProcessingStep>('uploading');
  const [result, setResult] = useState<SavedResult | null>(null);
  const [recoverableRecordings, setRecoverableRecordings] = useState<RecordingSession[]>([]);

  // Media & streaming refs
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const displayStreamRef = useRef<MediaStream | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const pendingQueueRef = useRef<PendingChunk[]>([]);
  const flushingRef = useRef(false);
  const seqRef = useRef(0);
  const recordingIdRef = useRef<string | null>(null);
  const startTimeRef = useRef<number>(0);
  const stoppingRef = useRef(false);
  const silenceTrackerRef = useRef<SilenceTrackerState>({ silentSinceMs: null, warnSilent: false });
  const meterTimerRef = useRef<number | null>(null);
  const elapsedTimerRef = useRef<number | null>(null);
  const retryFlushTimerRef = useRef<number | null>(null);
  const pollTimerRef = useRef<number | null>(null);

  const loadRecoverableRecordings = useCallback(async () => {
    try {
      const res = await api.listRecordings();
      const pendingOrFailed = res.recordings.filter(
        (r) =>
          (r.status === 'failed' || r.status === 'processing' || r.status === 'recording') &&
          r.chunk_count > 0
      );
      setRecoverableRecordings(pendingOrFailed);
    } catch {
      // Ignore background fetch error
    }
  }, []);

  useEffect(() => {
    void loadRecoverableRecordings();
    return () => {
      if (meterTimerRef.current) window.clearInterval(meterTimerRef.current);
      if (elapsedTimerRef.current) window.clearInterval(elapsedTimerRef.current);
      if (retryFlushTimerRef.current) window.clearInterval(retryFlushTimerRef.current);
      if (pollTimerRef.current) window.clearInterval(pollTimerRef.current);
    };
  }, [loadRecoverableRecordings]);

  const stopMediaResources = useCallback(() => {
    if (meterTimerRef.current) {
      window.clearInterval(meterTimerRef.current);
      meterTimerRef.current = null;
    }
    if (elapsedTimerRef.current) {
      window.clearInterval(elapsedTimerRef.current);
      elapsedTimerRef.current = null;
    }
    displayStreamRef.current?.getTracks().forEach((t) => t.stop());
    displayStreamRef.current = null;
    micStreamRef.current?.getTracks().forEach((t) => t.stop());
    micStreamRef.current = null;
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => undefined);
      audioCtxRef.current = null;
    }
    setAudioLevel(0);
  }, []);

  const startPollingRecording = useCallback(
    (recId: string) => {
      if (pollTimerRef.current) window.clearInterval(pollTimerRef.current);

      const checkOnce = async () => {
        try {
          const res = await api.getRecording(recId);
          setProcessingStep(res.recording.processing_step);

          if (res.recording.status === 'done' && res.resultId) {
            if (pollTimerRef.current) {
              window.clearInterval(pollTimerRef.current);
              pollTimerRef.current = null;
            }
            const full = await api.getResult(res.resultId);
            setResult(full.result);
            setPhase('done');
            onResultCreated(full.result);
            void loadRecoverableRecordings();
          } else if (res.recording.status === 'failed') {
            if (pollTimerRef.current) {
              window.clearInterval(pollTimerRef.current);
              pollTimerRef.current = null;
            }
            setErrorMsg(res.recording.error_message || 'Processing failed.');
            setPhase('failed');
            void loadRecoverableRecordings();
          }
        } catch (err) {
          if (err instanceof ApiError && err.status === 401) {
            setShowReauthModal(true);
          }
        }
      };

      void checkOnce();
      pollTimerRef.current = window.setInterval(() => {
        void checkOnce();
      }, 850);
    },
    [loadRecoverableRecordings, onResultCreated]
  );

  const flushChunkQueue = useCallback(async (): Promise<'ok' | 'auth' | 'network' | 'limit'> => {
    if (flushingRef.current) return 'ok';
    const recId = recordingIdRef.current;
    if (!recId) return 'ok';

    flushingRef.current = true;
    try {
      while (pendingQueueRef.current.length > 0) {
        const nextChunk = pendingQueueRef.current[0];
        try {
          const resp = await api.uploadChunk(
            recId,
            nextChunk.seq,
            nextChunk.blob,
            nextChunk.durationSeconds
          );
          pendingQueueRef.current.shift();
          setPendingChunksCount(pendingQueueRef.current.length);
          setUploadedChunksCount(resp.chunkCount);
          setUploadedBytes(resp.totalBytes);
          setNetworkBanner(null);
        } catch (err) {
          if (err instanceof ApiError) {
            if (err.status === 401) {
              setNetworkBanner(
                `Session expired. Holding ${pendingQueueRef.current.length} audio chunk(s) in memory.`
              );
              setShowReauthModal(true);
              return 'auth';
            }
            if (err.status === 413 && err.data?.limitReached) {
              pendingQueueRef.current = [];
              setPendingChunksCount(0);
              setNetworkBanner(err.message);
              return 'limit';
            }
            setErrorMsg(err.message);
            return 'network';
          }
          setNetworkBanner(
            `Connection interrupted. Holding ${pendingQueueRef.current.length} audio chunk(s) in memory and retrying...`
          );
          return 'network';
        }
      }
      return 'ok';
    } finally {
      flushingRef.current = false;
    }
  }, []);

  const finalizeAndProcess = useCallback(async () => {
    const recId = recordingIdRef.current;
    if (!recId) return;

    setPhase('processing');
    setProcessingStep('uploading');
    setErrorMsg(null);

    const flushStatus = await flushChunkQueue();
    if (flushStatus === 'auth') {
      // Wait for user to sign in via ReauthModal; handleReauthSuccess will resume
      return;
    }
    if (flushStatus === 'network' && pendingQueueRef.current.length > 0) {
      setErrorMsg(
        'Could not upload final audio chunks due to network failure. Keep this tab open and click Retry upload when back online.'
      );
      setPhase('failed');
      return;
    }

    try {
      await api.completeRecording(recId);
      setProcessingStep('joining');
      startPollingRecording(recId);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setShowReauthModal(true);
        return;
      }
      setErrorMsg(err instanceof ApiError ? err.message : 'Failed to start processing.');
      setPhase('failed');
      void loadRecoverableRecordings();
    }
  }, [flushChunkQueue, loadRecoverableRecordings, startPollingRecording]);

  const stopRecordingAndProcess = useCallback(async () => {
    if (stoppingRef.current) return;
    stoppingRef.current = true;

    const recorder = mediaRecorderRef.current;
    if (recorder && recorder.state !== 'inactive') {
      await new Promise<void>((resolve) => {
        const prevOnStop = recorder.onstop;
        recorder.onstop = (ev) => {
          prevOnStop?.call(recorder, ev);
          resolve();
        };
        try {
          recorder.stop();
        } catch {
          resolve();
        }
      });
    }

    mediaRecorderRef.current = null;
    stopMediaResources();
    if (retryFlushTimerRef.current) {
      window.clearInterval(retryFlushTimerRef.current);
      retryFlushTimerRef.current = null;
    }

    await finalizeAndProcess();
  }, [finalizeAndProcess, stopMediaResources]);

  async function handleStartRecording() {
    setErrorMsg(null);
    setMicNote(null);
    setNetworkBanner(null);
    setSilenceWarning(false);
    setResult(null);
    stoppingRef.current = false;
    pendingQueueRef.current = [];
    seqRef.current = 0;
    setPendingChunksCount(0);
    setUploadedChunksCount(0);
    setUploadedBytes(0);
    setElapsedSeconds(0);
    silenceTrackerRef.current = { silentSinceMs: null, warnSilent: false };

    let displayStream: MediaStream;
    try {
      displayStream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: true,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg.toLowerCase().includes('cancel') || msg.toLowerCase().includes('denied') || msg.toLowerCase().includes('permission')) {
        setErrorMsg('Screen sharing was cancelled or denied.');
      } else {
        setErrorMsg('Unable to start screen capture in this browser.');
      }
      return;
    }

    // Critical requirement: stop immediately and warn loudly if no audio track was shared
    if (displayStream.getAudioTracks().length === 0) {
      displayStream.getTracks().forEach((t) => t.stop());
      setErrorMsg('No audio was shared. Choose a tab or screen and tick Share audio.');
      return;
    }

    displayStreamRef.current = displayStream;

    // Optional microphone capture (on by default)
    let micStream: MediaStream | null = null;
    if (includeMic) {
      try {
        micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        micStreamRef.current = micStream;
      } catch {
        setMicNote('Microphone access was not granted. Recording shared audio only.');
      }
    }

    // Create server recording session (cleaning up empty abandoned session if needed)
    let recId: string;
    try {
      const created = await api.startRecording();
      recId = created.recording.id;
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.data?.activeRecording) {
        const existing = err.data.activeRecording as RecordingSession;
        if (existing.chunk_count === 0) {
          await api.deleteRecording(existing.id).catch(() => undefined);
          const created = await api.startRecording();
          recId = created.recording.id;
        } else {
          stopMediaResources();
          setErrorMsg(
            'You have an unfinished recording below. Process or discard it before starting a new one.'
          );
          void loadRecoverableRecordings();
          return;
        }
      } else {
        stopMediaResources();
        setErrorMsg(err instanceof ApiError ? err.message : 'Could not start recording session.');
        return;
      }
    }

    recordingIdRef.current = recId;
    setActiveRecordingId(recId);

    // Mix display audio + optional mic with Web Audio API
    const audioCtx = new AudioContext();
    audioCtxRef.current = audioCtx;
    if (audioCtx.state === 'suspended') {
      await audioCtx.resume();
    }

    const destination = audioCtx.createMediaStreamDestination();
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 1024;

    const displayAudioOnly = new MediaStream(displayStream.getAudioTracks());
    const displaySource = audioCtx.createMediaStreamSource(displayAudioOnly);
    const displayGain = audioCtx.createGain();
    displayGain.gain.value = 1.0;
    displaySource.connect(displayGain);
    displayGain.connect(destination);
    displayGain.connect(analyser);

    if (micStream && micStream.getAudioTracks().length > 0) {
      const micSource = audioCtx.createMediaStreamSource(micStream);
      const micGain = audioCtx.createGain();
      micGain.gain.value = 1.0;
      micSource.connect(micGain);
      micGain.connect(destination);
      micGain.connect(analyser);
    }

    const mimeType = getSupportedAudioMimeType();
    const recorder = mimeType
      ? new MediaRecorder(destination.stream, { mimeType })
      : new MediaRecorder(destination.stream);
    mediaRecorderRef.current = recorder;

    startTimeRef.current = Date.now();
    setPhase('recording');

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        const seq = seqRef.current++;
        const durationSec = Math.max(1, Math.floor((Date.now() - startTimeRef.current) / 1000));
        pendingQueueRef.current.push({
          seq,
          blob: ev.data,
          durationSeconds: durationSec,
        });
        setPendingChunksCount(pendingQueueRef.current.length);
        void flushChunkQueue().then((status) => {
          if (status === 'limit') {
            void stopRecordingAndProcess();
          }
        });
      }
    };

    // Browser "Stop sharing" button triggers automatic stop & summarise
    for (const track of displayStream.getTracks()) {
      track.onended = () => {
        void stopRecordingAndProcess();
      };
    }

    // Upload a chunk every 30 seconds
    recorder.start(30_000);

    // Elapsed timer
    elapsedTimerRef.current = window.setInterval(() => {
      setElapsedSeconds(Math.floor((Date.now() - startTimeRef.current) / 1000));
    }, 500);

    // Periodic flush retry in case of temporary network drop
    retryFlushTimerRef.current = window.setInterval(() => {
      if (pendingQueueRef.current.length > 0 && !showReauthModal) {
        void flushChunkQueue();
      }
    }, 5000);

    // Level meter & 60-second continuous silence monitor
    const timeData = new Uint8Array(analyser.fftSize);
    meterTimerRef.current = window.setInterval(() => {
      analyser.getByteTimeDomainData(timeData);
      let sumSquares = 0;
      for (let i = 0; i < timeData.length; i++) {
        const normalized = (timeData[i] - 128) / 128;
        sumSquares += normalized * normalized;
      }
      const rms = Math.sqrt(sumSquares / timeData.length);
      setAudioLevel(Math.min(100, Math.round(rms * 320)));

      const nextSilence = evaluateSilenceState(silenceTrackerRef.current, rms, Date.now());
      silenceTrackerRef.current = nextSilence;
      setSilenceWarning(nextSilence.warnSilent);
    }, 120);
  }

  async function handleRetryExisting(recId: string) {
    setErrorMsg(null);
    recordingIdRef.current = recId;
    setActiveRecordingId(recId);
    setPhase('processing');
    setProcessingStep('joining');

    try {
      // If it was still in 'recording' state with saved chunks, call complete; if 'failed', call retry
      const info = await api.getRecording(recId);
      if (info.recording.status === 'recording') {
        await api.completeRecording(recId);
      } else if (info.recording.status === 'failed') {
        await api.retryRecording(recId);
      }
      startPollingRecording(recId);
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : 'Retry failed.');
      setPhase('failed');
    }
  }

  async function handleDiscardRecording(recId: string) {
    await api.deleteRecording(recId).catch(() => undefined);
    if (activeRecordingId === recId) {
      recordingIdRef.current = null;
      setActiveRecordingId(null);
      setPhase('idle');
      setErrorMsg(null);
    }
    void loadRecoverableRecordings();
  }

  async function handleReauthSuccess(updatedUser: User) {
    onUserUpdated(updatedUser);
    setShowReauthModal(false);
    setNetworkBanner(null);
    if (phase === 'processing') {
      await finalizeAndProcess();
    } else if (phase === 'recording') {
      await flushChunkQueue();
    }
  }

  if (phase === 'done' && result) {
    return (
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <button
            type="button"
            onClick={() => {
              setResult(null);
              setPhase('idle');
              setActiveRecordingId(null);
            }}
            className="text-sm font-medium text-teal-300 hover:text-teal-200 transition-colors"
          >
            New recording
          </button>
        </div>
        <ResultView result={result} onUpdated={setResult} />
      </div>
    );
  }

  return (
    <div className="space-y-6 max-w-3xl">
      <div className="glass-panel rounded-2xl p-6 md:p-8">
        {phase === 'idle' && (
          <div className="space-y-6">
            <div className="space-y-2">
              <h2 className="text-xl font-semibold text-slate-100">Record a meeting or tab</h2>
              <p className="text-sm text-slate-300 leading-relaxed">
                Share a browser tab or screen with audio enabled. Audio is uploaded every 30 seconds so a tab crash loses at most 30 seconds.
              </p>
            </div>

            {config.mockMode && (
              <div className="rounded-xl border border-teal-400/35 bg-teal-950/40 px-4 py-3 text-sm text-teal-100">
                Mock mode is active (MOCK_MODE=true). Recordings return sample placeholder data instead of calling your API keys. Set MOCK_MODE=false in Secrets or .env to use real transcription and summaries.
              </div>
            )}

            {config.missingRecordingKeyMessage && !config.mockMode && (
              <div className="rounded-xl border border-amber-400/30 bg-amber-950/40 px-4 py-3 text-sm text-amber-200">
                {config.missingRecordingKeyMessage}
              </div>
            )}

            <label className="flex items-start gap-3 p-4 rounded-xl glass-subtle cursor-pointer select-none">
              <input
                type="checkbox"
                checked={includeMic}
                onChange={(e) => setIncludeMic(e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded border-white/25 bg-slate-900 text-teal-400 accent-teal-400 cursor-pointer"
              />
              <div className="space-y-1">
                <div className="flex items-center gap-2 text-sm font-medium text-slate-100">
                  {includeMic ? (
                    <Mic className="w-4 h-4 text-teal-300" />
                  ) : (
                    <MicOff className="w-4 h-4 text-slate-400" />
                  )}
                  <span>Also record my microphone</span>
                </div>
                <p className="text-xs text-slate-400">
                  Shared tab audio does not include your own voice. Keep this checked so your comments are captured too.
                </p>
              </div>
            </label>

            {errorMsg && (
              <div
                role="alert"
                className="rounded-xl border border-red-400/35 bg-red-950/55 px-4 py-3 text-sm text-red-100 font-medium"
              >
                {errorMsg}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-4 pt-1">
              <button
                type="button"
                onClick={() => void handleStartRecording()}
                className="px-6 py-2.5 rounded-xl bg-teal-500 hover:bg-teal-400 text-slate-950 font-semibold text-sm transition-colors whitespace-nowrap"
              >
                Start recording
              </button>
              <p className="text-xs text-slate-400">
                Let participants know this meeting is being recorded.
              </p>
            </div>
          </div>
        )}

        {phase === 'recording' && (
          <div className="space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="space-y-1">
                <div className="flex items-center gap-2.5">
                  <span className="h-2.5 w-2.5 rounded-full bg-red-400" aria-hidden="true" />
                  <h2 className="text-lg font-semibold text-slate-100">Recording in progress</h2>
                </div>
                <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
                  <span>{uploadedChunksCount} chunk(s) saved</span>
                  <span aria-hidden="true">·</span>
                  <span className="tabular-nums">{formatBytes(uploadedBytes)}</span>
                  {pendingChunksCount > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-amber-300">{pendingChunksCount} queued in memory</span>
                    </>
                  )}
                </div>
              </div>

              <div className="font-mono-tabular text-2xl font-medium text-slate-100">
                {formatElapsed(elapsedSeconds)}
              </div>
            </div>

            {/* Audio level meter */}
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span>Input level</span>
                <span className="tabular-nums">{audioLevel}%</span>
              </div>
              <div className="h-2.5 w-full rounded-full bg-slate-900/90 border border-white/10 overflow-hidden">
                <div
                  className="h-full bg-teal-400 transition-[width] duration-100"
                  style={{ width: `${audioLevel}%` }}
                />
              </div>
            </div>

            {micNote && (
              <div className="rounded-xl border border-amber-400/25 bg-amber-950/35 px-4 py-2.5 text-xs text-amber-200">
                {micNote}
              </div>
            )}

            {silenceWarning && (
              <div
                role="status"
                className="rounded-xl border border-amber-400/40 bg-amber-950/50 px-4 py-3 text-sm text-amber-100"
              >
                No audio signal detected for 60 seconds. Check that tab audio is playing and not muted.
              </div>
            )}

            {networkBanner && (
              <div
                role="alert"
                className="rounded-xl border border-amber-400/40 bg-amber-950/55 px-4 py-3 text-sm text-amber-100 flex flex-wrap items-center justify-between gap-3"
              >
                <span>{networkBanner}</span>
                {showReauthModal === false && (
                  <button
                    type="button"
                    onClick={() => void flushChunkQueue()}
                    className="text-xs font-semibold text-teal-300 hover:underline whitespace-nowrap"
                  >
                    Retry upload
                  </button>
                )}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-4 pt-2">
              <button
                type="button"
                onClick={() => void stopRecordingAndProcess()}
                className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-red-500 hover:bg-red-400 text-slate-950 font-semibold text-sm transition-colors whitespace-nowrap"
              >
                <Square className="w-4 h-4 fill-current" />
                Stop and summarise
              </button>
              <span className="text-xs text-slate-400">
                Or click Stop sharing in your browser bar.
              </span>
            </div>
          </div>
        )}

        {phase === 'processing' && (
          <div className="space-y-6" aria-live="polite">
            <div className="space-y-1.5">
              <h2 className="text-lg font-semibold text-slate-100">Processing recording</h2>
              <p className="text-sm text-slate-400">
                Audio is being joined, transcribed, and summarised into verified outcomes.
              </p>
            </div>

            {networkBanner && (
              <div className="rounded-xl border border-amber-400/40 bg-amber-950/50 px-4 py-3 text-sm text-amber-100">
                {networkBanner}
              </div>
            )}

            {/* Step progress indicator */}
            <div className="grid grid-cols-3 gap-3">
              {PROGRESS_STEPS.map((step, index) => {
                const activeIdx =
                  processingStep === 'uploading' || processingStep === 'joining'
                    ? 0
                    : processingStep === 'transcribing'
                      ? 1
                      : processingStep === 'summarising'
                        ? 2
                        : 3;
                const isDone = index < activeIdx;
                const isCurrent = index === activeIdx;
                return (
                  <div
                    key={step.key}
                    className={`rounded-xl p-3.5 border transition-colors ${
                      isCurrent
                        ? 'border-teal-400/50 bg-teal-500/10 text-slate-100'
                        : isDone
                          ? 'border-teal-400/25 bg-slate-900/60 text-teal-300'
                          : 'border-white/10 bg-slate-950/40 text-slate-500'
                    }`}
                  >
                    <div className="text-xs font-medium">{step.label}</div>
                    <div className="mt-1 text-[11px] opacity-80">
                      {isDone ? 'Completed' : isCurrent ? 'In progress...' : 'Waiting'}
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="h-1.5 w-full rounded-full bg-slate-900 overflow-hidden">
              <div
                className="h-full bg-teal-400 transition-[width] duration-300"
                style={{
                  width:
                    processingStep === 'uploading' || processingStep === 'joining'
                      ? '25%'
                      : processingStep === 'transcribing'
                        ? '62%'
                        : '88%',
                }}
              />
            </div>
          </div>
        )}

        {phase === 'failed' && (
          <div className="space-y-5">
            <div className="space-y-1.5">
              <h2 className="text-lg font-semibold text-slate-100">Processing did not complete</h2>
              <p className="text-sm text-red-200">{errorMsg || 'An error occurred while processing.'}</p>
              <p className="text-xs text-slate-400">
                Your uploaded audio chunks are still saved so you can retry without recording again.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              {activeRecordingId && pendingQueueRef.current.length > 0 && (
                <button
                  type="button"
                  onClick={() => void finalizeAndProcess()}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-teal-500 hover:bg-teal-400 text-slate-950 font-semibold text-sm transition-colors whitespace-nowrap"
                >
                  <RotateCcw className="w-4 h-4" />
                  Retry upload and process
                </button>
              )}
              {activeRecordingId && pendingQueueRef.current.length === 0 && (
                <button
                  type="button"
                  onClick={() => void handleRetryExisting(activeRecordingId)}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-teal-500 hover:bg-teal-400 text-slate-950 font-semibold text-sm transition-colors whitespace-nowrap"
                >
                  <RotateCcw className="w-4 h-4" />
                  Retry processing
                </button>
              )}
              {activeRecordingId && (
                <button
                  type="button"
                  onClick={() => void handleDiscardRecording(activeRecordingId)}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-white/10 hover:bg-white/15 text-slate-200 text-sm font-medium transition-colors whitespace-nowrap"
                >
                  <Trash2 className="w-4 h-4" />
                  Discard
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Saved / failed sessions available for recovery */}
      {phase === 'idle' && recoverableRecordings.length > 0 && (
        <div className="glass-panel rounded-2xl p-6 space-y-4">
          <div>
            <h3 className="text-sm font-semibold text-slate-100">Unfinished recordings</h3>
            <p className="text-xs text-slate-400 mt-1">
              Audio from interrupted or failed sessions is kept for 24 hours so you can retry processing.
            </p>
          </div>
          <div className="divide-y divide-white/10">
            {recoverableRecordings.map((rec) => (
              <div
                key={rec.id}
                className="py-3 first:pt-0 last:pb-0 flex flex-wrap items-center justify-between gap-4"
              >
                <div className="space-y-0.5 min-w-0">
                  <div className="text-sm text-slate-200">
                    {rec.chunk_count} chunk(s) · {formatBytes(rec.total_bytes)} ·{' '}
                    <span className="tabular-nums">{formatElapsed(rec.duration_seconds)}</span>
                  </div>
                  {rec.error_message && (
                    <p className="text-xs text-red-300 truncate max-w-md">{rec.error_message}</p>
                  )}
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => void handleRetryExisting(rec.id)}
                    className="px-3.5 py-1.5 rounded-lg bg-teal-500 hover:bg-teal-400 text-slate-950 font-semibold text-xs transition-colors whitespace-nowrap"
                  >
                    {rec.status === 'recording' ? 'Process saved audio' : 'Retry'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDiscardRecording(rec.id)}
                    className="px-3 py-1.5 rounded-lg text-xs text-slate-300 hover:text-slate-100 hover:bg-white/10 transition-colors whitespace-nowrap"
                  >
                    Discard
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {showReauthModal && (
        <ReauthModal
          defaultEmail={user.email}
          onSuccess={(u) => void handleReauthSuccess(u)}
          onCancel={() => setShowReauthModal(false)}
        />
      )}
    </div>
  );
}
