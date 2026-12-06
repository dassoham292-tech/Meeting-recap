import React, { useState } from 'react';
import { api, ApiError } from '../api';
import type { AppPublicConfig, SavedResult } from '../types';
import { ResultView } from './ResultView';

interface LinkViewProps {
  config: AppPublicConfig;
  onResultCreated: (result: SavedResult) => void;
  onSwitchToRecord: () => void;
}

export function LinkView({ config, onResultCreated, onSwitchToRecord }: LinkViewProps) {
  const [url, setUrl] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SavedResult | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    const trimmed = url.trim();
    if (!trimmed) {
      setError('Paste a video link first.');
      return;
    }

    setLoading(true);
    try {
      const res = await api.summariseLink(trimmed);
      setResult(res.result);
      onResultCreated(res.result);
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
      } else {
        setError('Could not process this link. Use Record and share the tab instead.');
      }
    } finally {
      setLoading(false);
    }
  }

  if (result) {
    return (
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <button
            type="button"
            onClick={() => {
              setResult(null);
              setUrl('');
              setError(null);
            }}
            className="text-sm font-medium text-teal-300 hover:text-teal-200 transition-colors"
          >
            Summarise another link
          </button>
        </div>
        <ResultView result={result} onUpdated={setResult} />
      </div>
    );
  }

  return (
    <div className="glass-panel rounded-2xl p-6 md:p-8 max-w-3xl">
      <div className="space-y-2 mb-6">
        <h2 className="text-xl font-semibold text-slate-100">Summarise from a video link</h2>
        <p className="text-sm text-slate-300 leading-relaxed">
          Public YouTube videos usually work. Instagram, private, login-only, or region-blocked links often fail.
        </p>
        <p className="text-xs text-slate-400">
          Only use links to content you have permission to transcribe and summarise. Maximum length: {config.limits.maxLinkMinutes} minutes.
        </p>
      </div>

      {config.mockMode && (
        <div className="mb-6 rounded-xl border border-teal-400/35 bg-teal-950/40 px-4 py-3 text-sm text-teal-100">
          Mock mode is active (MOCK_MODE=true). Links return sample placeholder data instead of calling your API keys. Set MOCK_MODE=false in Secrets or .env to process real videos.
        </div>
      )}

      {config.missingLinkKeyMessage && !config.mockMode && (
        <div className="mb-6 rounded-xl border border-amber-400/30 bg-amber-950/40 px-4 py-3 text-sm text-amber-200">
          {config.missingLinkKeyMessage}
        </div>
      )}

      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="flex flex-col sm:flex-row gap-3">
          <input
            type="url"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://www.youtube.com/watch?v=..."
            aria-label="Video URL"
            disabled={loading}
            className="flex-1 rounded-xl px-4 py-2.5 text-sm glass-input placeholder:text-slate-500"
          />
          <button
            type="submit"
            disabled={loading}
            className="px-6 py-2.5 rounded-xl bg-teal-500 hover:bg-teal-400 disabled:opacity-60 text-slate-950 font-semibold text-sm transition-colors whitespace-nowrap shrink-0"
          >
            {loading ? 'Summarising...' : 'Summarise'}
          </button>
        </div>

        {loading && (
          <div className="rounded-xl glass-subtle p-4 space-y-2.5" aria-live="polite">
            <div className="flex items-center justify-between text-xs text-slate-300">
              <span>Fetching captions or audio and generating summary...</span>
              <span>Up to {config.limits.maxLinkMinutes} min limit</span>
            </div>
            <div className="h-1.5 w-full rounded-full bg-slate-800 overflow-hidden">
              <div className="h-full w-2/3 bg-teal-400 rounded-full animate-pulse" />
            </div>
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="rounded-xl border border-red-400/30 bg-red-950/50 px-4 py-3 text-sm text-red-200 space-y-2"
          >
            <p>{error}</p>
            <div>
              <button
                type="button"
                onClick={onSwitchToRecord}
                className="text-xs font-semibold text-teal-300 hover:text-teal-200 underline underline-offset-2"
              >
                Use Record and share the tab instead
              </button>
            </div>
          </div>
        )}
      </form>
    </div>
  );
}
