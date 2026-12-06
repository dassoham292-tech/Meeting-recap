import React, { useMemo, useState } from 'react';
import { Search, Trash2 } from 'lucide-react';
import { api } from '../api';
import type { SavedResult } from '../types';
import { ResultView } from './ResultView';

interface HistoryViewProps {
  results: SavedResult[];
  loading: boolean;
  onSelectResult: (result: SavedResult | null) => void;
  selectedResult: SavedResult | null;
  onResultUpdated: (updated: SavedResult) => void;
  onResultDeleted: (id: string) => void;
  onGoToRecord: () => void;
  onGoToLink: () => void;
}

function formatDate(iso: string): string {
  try {
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

export function HistoryView({
  results,
  loading,
  selectedResult,
  onSelectResult,
  onResultUpdated,
  onResultDeleted,
  onGoToRecord,
  onGoToLink,
}: HistoryViewProps) {
  const [query, setQuery] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return results;
    return results.filter(
      (r) =>
        r.title.toLowerCase().includes(q) ||
        r.content.overview.toLowerCase().includes(q) ||
        (r.source_url || '').toLowerCase().includes(q)
    );
  }, [results, query]);

  async function handleDelete(id: string) {
    setDeletingId(id);
    try {
      await api.deleteResult(id);
      onResultDeleted(id);
      if (selectedResult?.id === id) {
        onSelectResult(null);
      }
      setConfirmDeleteId(null);
    } finally {
      setDeletingId(null);
    }
  }

  if (selectedResult) {
    return (
      <ResultView
        result={selectedResult}
        onUpdated={onResultUpdated}
        onBack={() => onSelectResult(null)}
      />
    );
  }

  if (loading) {
    return (
      <div className="glass-panel rounded-2xl p-6 md:p-8 space-y-4">
        <div className="h-6 w-48 rounded bg-white/10 animate-pulse" />
        <div className="h-14 w-full rounded-xl bg-white/5 animate-pulse" />
        <div className="h-14 w-full rounded-xl bg-white/5 animate-pulse" />
      </div>
    );
  }

  if (results.length === 0) {
    return (
      <div className="glass-panel rounded-2xl p-8 md:p-12 max-w-2xl">
        <h2 className="text-lg font-semibold text-slate-100">No saved recaps yet</h2>
        <p className="mt-2 text-sm text-slate-400 leading-relaxed">
          Record a shared meeting tab or summarise a video link. Your results are saved privately under your account.
        </p>
        <div className="mt-6 flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={onGoToRecord}
            className="px-5 py-2.5 rounded-xl bg-teal-500 hover:bg-teal-400 text-slate-950 font-semibold text-sm transition-colors whitespace-nowrap"
          >
            Record a meeting
          </button>
          <button
            type="button"
            onClick={onGoToLink}
            className="px-5 py-2.5 rounded-xl bg-white/10 hover:bg-white/15 text-slate-100 font-medium text-sm border border-white/10 transition-colors whitespace-nowrap"
          >
            Summarise a link
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="glass-panel rounded-2xl p-6 md:p-8 space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold text-slate-100">Saved history</h2>
          <p className="text-xs text-slate-400 mt-1 tabular-nums">
            {results.length} {results.length === 1 ? 'result' : 'results'}
          </p>
        </div>

        <div className="relative w-full sm:w-72">
          <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter by title or topic"
            aria-label="Filter saved recaps"
            className="w-full rounded-xl pl-10 pr-4 py-2 text-sm glass-input placeholder:text-slate-500"
          />
        </div>
      </div>

      {filtered.length === 0 ? (
        <p className="text-sm text-slate-400 py-4">No saved recaps match "{query}".</p>
      ) : (
        <div className="divide-y divide-white/10">
          {filtered.map((item) => {
            const countLabel =
              item.kind === 'recording'
                ? `${item.content.decisions.length} decisions`
                : `${item.content.key_takeaways.length} takeaways`;

            return (
              <div
                key={item.id}
                className="py-4 first:pt-2 last:pb-2 flex flex-wrap items-center justify-between gap-4"
              >
                <button
                  type="button"
                  onClick={() => onSelectResult(item)}
                  className="flex-1 min-w-0 text-left group"
                >
                  <div className="text-base font-medium text-slate-100 group-hover:text-teal-300 transition-colors truncate">
                    {item.title}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-400">
                    <span>{item.kind === 'recording' ? 'Screen recording' : 'Video link'}</span>
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums">{formatDate(item.created_at)}</span>
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums">{countLabel}</span>
                  </div>
                </button>

                <div className="flex items-center gap-2 shrink-0">
                  {confirmDeleteId === item.id ? (
                    <>
                      <button
                        type="button"
                        disabled={deletingId === item.id}
                        onClick={() => void handleDelete(item.id)}
                        className="px-3 py-1.5 rounded-lg bg-red-500 hover:bg-red-400 text-slate-950 font-semibold text-xs transition-colors whitespace-nowrap"
                      >
                        {deletingId === item.id ? 'Deleting...' : 'Confirm delete'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(null)}
                        className="px-3 py-1.5 rounded-lg text-xs text-slate-300 hover:bg-white/10 transition-colors whitespace-nowrap"
                      >
                        Cancel
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      aria-label={`Delete ${item.title}`}
                      onClick={() => setConfirmDeleteId(item.id)}
                      className="p-2 rounded-lg text-slate-400 hover:text-red-300 hover:bg-white/5 transition-colors"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
