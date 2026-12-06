import React, { useEffect, useState } from 'react';
import { ArrowLeft, Check, ChevronDown, ChevronRight, Copy, Download } from 'lucide-react';
import { api } from '../api';
import type { DecisionItem, SavedResult, TakeawayItem } from '../types';

interface ResultViewProps {
  result: SavedResult;
  onUpdated?: (updated: SavedResult) => void;
  onBack?: () => void;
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

function buildPlainTextExport(
  result: SavedResult,
  decisions: DecisionItem[],
  takeaways: TakeawayItem[]
): string {
  const { content } = result;
  const lines: string[] = [];
  lines.push(content.title);
  lines.push('');
  lines.push('Overview');
  lines.push(content.overview);
  lines.push('');
  lines.push('Summary');
  lines.push(content.summary);

  if (content.key_points.length > 0) {
    lines.push('');
    lines.push('Key points');
    for (const pt of content.key_points) {
      lines.push(`- ${pt}`);
    }
  }

  if (content.kind === 'recording') {
    const selected = decisions.filter((d) => d.checked !== false);
    if (selected.length > 0) {
      lines.push('');
      lines.push('Final decisions');
      for (const d of selected) {
        const meta = [d.timestamp, d.speaker].filter(Boolean).join(', ');
        lines.push(`- ${d.text}`);
        if (d.quote) {
          lines.push(`  Support${meta ? ` (${meta})` : ''}: "${d.quote}"`);
        }
      }
    }
  } else {
    const selected = takeaways.filter((t) => t.checked !== false);
    if (selected.length > 0) {
      lines.push('');
      lines.push('Key takeaways');
      for (const t of selected) {
        const meta = [t.timestamp, t.speaker].filter(Boolean).join(', ');
        lines.push(`- ${t.text}`);
        if (t.quote) {
          lines.push(`  Support${meta ? ` (${meta})` : ''}: "${t.quote}"`);
        }
      }
    }
  }

  if (content.action_items.length > 0) {
    lines.push('');
    lines.push('Action items');
    for (const a of content.action_items) {
      lines.push(`- ${a.text}${a.owner ? ` (${a.owner})` : ''}`);
    }
  }

  if (content.open_questions.length > 0) {
    lines.push('');
    lines.push('Open questions');
    for (const q of content.open_questions) {
      lines.push(`- ${q}`);
    }
  }

  return lines.join('\n');
}

function buildMarkdownExport(
  result: SavedResult,
  decisions: DecisionItem[],
  takeaways: TakeawayItem[]
): string {
  const { content } = result;
  const lines: string[] = [];
  lines.push(`# ${content.title}`);
  if (result.source_url) {
    lines.push('');
    lines.push(`Source: ${result.source_url}`);
  }
  lines.push('');
  lines.push('## Overview');
  lines.push(content.overview);
  lines.push('');
  lines.push('## Summary');
  lines.push(content.summary);

  if (content.key_points.length > 0) {
    lines.push('');
    lines.push('## Key points');
    for (const pt of content.key_points) {
      lines.push(`- ${pt}`);
    }
  }

  if (content.kind === 'recording') {
    const selected = decisions.filter((d) => d.checked !== false);
    lines.push('');
    lines.push('## Final decisions');
    if (selected.length === 0) {
      lines.push('_No final decisions selected._');
    } else {
      for (const d of selected) {
        const meta = [d.timestamp, d.speaker].filter(Boolean).join(' · ');
        lines.push(`- **${d.text}**`);
        if (d.quote) {
          lines.push(`  > "${d.quote}"${meta ? ` (${meta})` : ''}`);
        }
      }
    }
  } else {
    const selected = takeaways.filter((t) => t.checked !== false);
    lines.push('');
    lines.push('## Key takeaways');
    if (selected.length === 0) {
      lines.push('_No takeaways selected._');
    } else {
      for (const t of selected) {
        const meta = [t.timestamp, t.speaker].filter(Boolean).join(' · ');
        lines.push(`- **${t.text}**`);
        if (t.quote) {
          lines.push(`  > "${t.quote}"${meta ? ` (${meta})` : ''}`);
        }
      }
    }
  }

  if (content.action_items.length > 0) {
    lines.push('');
    lines.push('## Action items');
    for (const a of content.action_items) {
      lines.push(`- [ ] ${a.text}${a.owner ? ` — *${a.owner}*` : ''}`);
    }
  }

  if (content.open_questions.length > 0) {
    lines.push('');
    lines.push('## Open questions');
    for (const q of content.open_questions) {
      lines.push(`- ${q}`);
    }
  }

  return lines.join('\n');
}

export function ResultView({ result, onUpdated, onBack }: ResultViewProps) {
  const [decisions, setDecisions] = useState<DecisionItem[]>(result.content.decisions || []);
  const [takeaways, setTakeaways] = useState<TakeawayItem[]>(result.content.key_takeaways || []);
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [savingEdit, setSavingEdit] = useState(false);

  useEffect(() => {
    setDecisions(result.content.decisions || []);
    setTakeaways(result.content.key_takeaways || []);
    setTranscriptOpen(false);
  }, [result.id]);

  async function persistItems(nextDecisions: DecisionItem[], nextTakeaways: TakeawayItem[]) {
    setSavingEdit(true);
    try {
      const res = await api.updateResultItems(result.id, {
        decisions: nextDecisions,
        key_takeaways: nextTakeaways,
      });
      onUpdated?.(res.result);
    } catch {
      // Keep local edits responsive even if background save fails
    } finally {
      setSavingEdit(false);
    }
  }

  function handleDecisionToggle(idx: number) {
    const next = decisions.map((d, i) =>
      i === idx ? { ...d, checked: d.checked === false } : d
    );
    setDecisions(next);
    void persistItems(next, takeaways);
  }

  function handleDecisionTextChange(idx: number, text: string) {
    const next = decisions.map((d, i) => (i === idx ? { ...d, text } : d));
    setDecisions(next);
  }

  function handleTakeawayToggle(idx: number) {
    const next = takeaways.map((t, i) =>
      i === idx ? { ...t, checked: t.checked === false } : t
    );
    setTakeaways(next);
    void persistItems(decisions, next);
  }

  function handleTakeawayTextChange(idx: number, text: string) {
    const next = takeaways.map((t, i) => (i === idx ? { ...t, text } : t));
    setTakeaways(next);
  }

  async function handleCopyText() {
    const text = buildPlainTextExport(result, decisions, takeaways);
    await navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  }

  function handleDownloadMarkdown() {
    const md = buildMarkdownExport(result, decisions, takeaways);
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const slug = result.content.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'meeting-recap';
    const a = document.createElement('a');
    a.href = url;
    a.download = `${slug}.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  const isRecording = result.content.kind === 'recording';

  return (
    <div className="space-y-6">
      <div className="glass-panel rounded-2xl p-6 md:p-8">
        <div className="flex flex-wrap items-start justify-between gap-4 pb-6 border-b border-white/10">
          <div className="space-y-2 max-w-2xl">
            {onBack && (
              <button
                type="button"
                onClick={onBack}
                className="inline-flex items-center gap-1.5 text-sm text-slate-400 hover:text-slate-100 transition-colors mb-1 whitespace-nowrap"
              >
                <ArrowLeft className="w-4 h-4" />
                Back to history
              </button>
            )}
            <h2 className="text-2xl font-semibold tracking-tight text-slate-100">
              {result.content.title}
            </h2>
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
              <span>{isRecording ? 'Screen recording' : 'Video link'}</span>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums">{formatDate(result.created_at)}</span>
              {result.source_url && (
                <>
                  <span aria-hidden="true">·</span>
                  <a
                    href={result.source_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-teal-300 hover:underline truncate max-w-xs"
                  >
                    {result.source_url}
                  </a>
                </>
              )}
              {savingEdit && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="text-slate-400">Saving edits...</span>
                </>
              )}
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={() => void handleCopyText()}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-medium bg-white/10 hover:bg-white/15 text-slate-100 border border-white/10 transition-colors whitespace-nowrap"
            >
              {copied ? <Check className="w-4 h-4 text-teal-300" /> : <Copy className="w-4 h-4" />}
              {copied ? 'Copied' : 'Copy as text'}
            </button>
            <button
              type="button"
              onClick={handleDownloadMarkdown}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold bg-teal-500 hover:bg-teal-400 text-slate-950 transition-colors whitespace-nowrap"
            >
              <Download className="w-4 h-4" />
              Download as Markdown
            </button>
          </div>
        </div>

        {/* Overview & Summary */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 pt-6">
          <div className="lg:col-span-7 space-y-6">
            <section>
              <h3 className="text-sm font-semibold text-slate-200 mb-2">Overview</h3>
              <p className="text-sm leading-relaxed text-slate-300">
                {result.content.overview}
              </p>
            </section>

            <section>
              <h3 className="text-sm font-semibold text-slate-200 mb-2">Summary</h3>
              <p className="text-sm leading-relaxed text-slate-300">
                {result.content.summary}
              </p>
            </section>
          </div>

          <div className="lg:col-span-5">
            <section>
              <h3 className="text-sm font-semibold text-slate-200 mb-3">Key points</h3>
              {result.content.key_points.length === 0 ? (
                <p className="text-sm text-slate-400">No key points recorded.</p>
              ) : (
                <ul className="space-y-2.5 text-sm text-slate-300">
                  {result.content.key_points.map((point, idx) => (
                    <li key={idx} className="flex items-start gap-2.5">
                      <span className="text-teal-400 mt-0.5 select-none">—</span>
                      <span className="leading-relaxed">{point}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        </div>

        {/* Final decisions (recordings) OR Key takeaways (links) */}
        <div className="mt-8 pt-8 border-t border-white/10">
          {isRecording ? (
            <section>
              <div className="flex flex-wrap items-baseline justify-between gap-2 mb-4">
                <h3 className="text-base font-semibold text-slate-100">Final decisions</h3>
                <p className="text-xs text-slate-400">
                  Uncheck or edit any decision before copying or downloading. Every decision shows its supporting transcript line.
                </p>
              </div>

              {decisions.length === 0 ? (
                <p className="text-sm text-slate-400">
                  No final agreed decisions were identified in this recording. Check Open questions below for unresolved items.
                </p>
              ) : (
                <div className="space-y-4">
                  {decisions.map((decision, idx) => {
                    const isChecked = decision.checked !== false;
                    return (
                      <div
                        key={decision.id || idx}
                        className={`rounded-xl p-4 glass-subtle transition-opacity ${
                          isChecked ? 'opacity-100' : 'opacity-55'
                        }`}
                      >
                        <div className="flex items-start gap-3">
                          <input
                            type="checkbox"
                            aria-label={`Include decision ${idx + 1}`}
                            checked={isChecked}
                            onChange={() => handleDecisionToggle(idx)}
                            className="mt-1 h-4 w-4 rounded border-white/25 bg-slate-900 text-teal-400 focus:ring-teal-400 accent-teal-400 cursor-pointer"
                          />
                          <div className="flex-1 min-w-0 space-y-2">
                            <input
                              type="text"
                              aria-label={`Edit decision ${idx + 1}`}
                              value={decision.text}
                              onChange={(e) => handleDecisionTextChange(idx, e.target.value)}
                              onBlur={() => void persistItems(decisions, takeaways)}
                              className="w-full rounded-lg px-3 py-1.5 text-sm font-medium glass-input"
                            />
                            <div className="text-xs text-slate-300 leading-relaxed pl-1">
                              <span className="text-slate-400">Supporting line: </span>
                              <span>"{decision.quote}"</span>
                              {(decision.speaker || decision.timestamp) && (
                                <span className="text-slate-400 font-mono-tabular ml-2">
                                  {[decision.timestamp, decision.speaker].filter(Boolean).join(' · ')}
                                </span>
                              )}
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          ) : (
            <section>
              <div className="flex flex-wrap items-baseline justify-between gap-2 mb-4">
                <h3 className="text-base font-semibold text-slate-100">Key takeaways</h3>
                <p className="text-xs text-slate-400">
                  Uncheck or edit any takeaway before copying or downloading.
                </p>
              </div>

              {takeaways.length === 0 ? (
                <p className="text-sm text-slate-400">No key takeaways were extracted.</p>
              ) : (
                <div className="space-y-4">
                  {takeaways.map((takeaway, idx) => {
                    const isChecked = takeaway.checked !== false;
                    return (
                      <div
                        key={takeaway.id || idx}
                        className={`rounded-xl p-4 glass-subtle transition-opacity ${
                          isChecked ? 'opacity-100' : 'opacity-55'
                        }`}
                      >
                        <div className="flex items-start gap-3">
                          <input
                            type="checkbox"
                            aria-label={`Include takeaway ${idx + 1}`}
                            checked={isChecked}
                            onChange={() => handleTakeawayToggle(idx)}
                            className="mt-1 h-4 w-4 rounded border-white/25 bg-slate-900 text-teal-400 focus:ring-teal-400 accent-teal-400 cursor-pointer"
                          />
                          <div className="flex-1 min-w-0 space-y-2">
                            <input
                              type="text"
                              aria-label={`Edit takeaway ${idx + 1}`}
                              value={takeaway.text}
                              onChange={(e) => handleTakeawayTextChange(idx, e.target.value)}
                              onBlur={() => void persistItems(decisions, takeaways)}
                              className="w-full rounded-lg px-3 py-1.5 text-sm font-medium glass-input"
                            />
                            {takeaway.quote && (
                              <div className="text-xs text-slate-300 leading-relaxed pl-1">
                                <span className="text-slate-400">Supporting line: </span>
                                <span>"{takeaway.quote}"</span>
                                {(takeaway.speaker || takeaway.timestamp) && (
                                  <span className="text-slate-400 font-mono-tabular ml-2">
                                    {[takeaway.timestamp, takeaway.speaker]
                                      .filter(Boolean)
                                      .join(' · ')}
                                  </span>
                                )}
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}
        </div>

        {/* Action items and Open questions */}
        <div className="mt-8 pt-8 border-t border-white/10 grid grid-cols-1 md:grid-cols-2 gap-8">
          <section>
            <h3 className="text-sm font-semibold text-slate-200 mb-3">Action items</h3>
            {result.content.action_items.length === 0 ? (
              <p className="text-sm text-slate-400">No action items stated.</p>
            ) : (
              <ul className="space-y-2.5 text-sm text-slate-300">
                {result.content.action_items.map((item, idx) => (
                  <li key={idx} className="flex items-start justify-between gap-3">
                    <span className="leading-relaxed">{item.text}</span>
                    {item.owner && (
                      <span className="text-xs text-teal-300 shrink-0">{item.owner}</span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section>
            <h3 className="text-sm font-semibold text-slate-200 mb-3">Open questions</h3>
            {result.content.open_questions.length === 0 ? (
              <p className="text-sm text-slate-400">No open questions remaining.</p>
            ) : (
              <ul className="space-y-2.5 text-sm text-slate-300">
                {result.content.open_questions.map((q, idx) => (
                  <li key={idx} className="flex items-start gap-2.5">
                    <span className="text-slate-500 mt-0.5 select-none">?</span>
                    <span className="leading-relaxed">{q}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>

        {/* Full transcript, collapsed by default */}
        <div className="mt-8 pt-6 border-t border-white/10">
          <button
            type="button"
            aria-expanded={transcriptOpen}
            onClick={() => setTranscriptOpen((prev) => !prev)}
            className="inline-flex items-center gap-2 text-sm font-medium text-slate-300 hover:text-slate-100 transition-colors whitespace-nowrap"
          >
            {transcriptOpen ? (
              <ChevronDown className="w-4 h-4" />
            ) : (
              <ChevronRight className="w-4 h-4" />
            )}
            Full transcript ({result.content.transcript.length} lines)
          </button>

          {transcriptOpen && (
            <div className="mt-4 space-y-3 max-h-96 overflow-y-auto pr-2">
              {result.content.transcript.length === 0 ? (
                <p className="text-sm text-slate-400">Transcript is empty.</p>
              ) : (
                result.content.transcript.map((u, idx) => (
                  <div key={idx} className="text-sm leading-relaxed text-slate-300">
                    {(u.timestamp || u.speaker) && (
                      <span className="font-mono-tabular text-xs text-slate-400 mr-2">
                        {[u.timestamp, u.speaker].filter(Boolean).join(' · ')}
                      </span>
                    )}
                    <span>{u.text}</span>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
