import React, { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import { AuthGate } from './components/AuthGate';
import { HistoryView } from './components/HistoryView';
import { LinkView } from './components/LinkView';
import { RecordView } from './components/RecordView';
import { WORKSPACE_TABS, type TabId } from './tabs';
import type { AppPublicConfig, SavedResult, User } from './types';

const DEFAULT_CONFIG: AppPublicConfig = {
  allowSignup: true,
  mockMode: false,
  missingRecordingKeyMessage: null,
  missingLinkKeyMessage: null,
  limits: {
    maxChunkMb: 10,
    maxRecordingMb: 500,
    maxRecordingHours: 3,
    maxLinkMb: 200,
    maxLinkMinutes: 120,
  },
};

export default function App() {
  const [checkingAuth, setCheckingAuth] = useState(true);
  const [user, setUser] = useState<User | null>(null);
  const [config, setConfig] = useState<AppPublicConfig>(DEFAULT_CONFIG);
  const [activeTab, setActiveTab] = useState<TabId>('record');

  const [results, setResults] = useState<SavedResult[]>([]);
  const [loadingResults, setLoadingResults] = useState(false);
  const [selectedHistoryResult, setSelectedHistoryResult] = useState<SavedResult | null>(null);

  // Pointer-following soft ambient gradient (disabled automatically under prefers-reduced-motion)
  useEffect(() => {
    const prefersReduced =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (prefersReduced) return;

    const handlePointerMove = (e: PointerEvent) => {
      const x = ((e.clientX / Math.max(1, window.innerWidth)) * 100).toFixed(1);
      const y = ((e.clientY / Math.max(1, window.innerHeight)) * 100).toFixed(1);
      document.documentElement.style.setProperty('--pointer-x', `${x}%`);
      document.documentElement.style.setProperty('--pointer-y', `${y}%`);
    };

    window.addEventListener('pointermove', handlePointerMove, { passive: true });
    return () => window.removeEventListener('pointermove', handlePointerMove);
  }, []);

  const fetchResults = useCallback(async () => {
    setLoadingResults(true);
    try {
      const res = await api.listResults();
      setResults(res.results);
    } catch {
      setResults([]);
    } finally {
      setLoadingResults(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    api
      .getAuthMe()
      .then((res) => {
        if (!active) return;
        setConfig(res.config);
        setUser(res.user);
        if (res.user) {
          void fetchResults();
        }
      })
      .catch(() => {
        if (active) setUser(null);
      })
      .finally(() => {
        if (active) setCheckingAuth(false);
      });

    return () => {
      active = false;
    };
  }, [fetchResults]);

  function handleAuthenticated(nextUser: User) {
    setUser(nextUser);
    setActiveTab('record');
    setSelectedHistoryResult(null);
    void fetchResults();
  }

  async function handleSignOut() {
    await api.signOut().catch(() => undefined);
    setUser(null);
    setResults([]);
    setSelectedHistoryResult(null);
  }

  function handleResultCreated(created: SavedResult) {
    setResults((prev) => [created, ...prev.filter((r) => r.id !== created.id)]);
  }

  function handleResultUpdated(updated: SavedResult) {
    setResults((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
    if (selectedHistoryResult?.id === updated.id) {
      setSelectedHistoryResult(updated);
    }
  }

  function handleResultDeleted(id: string) {
    setResults((prev) => prev.filter((r) => r.id !== id));
  }

  return (
    <div className="min-h-screen relative">
      <div className="liquid-backdrop" aria-hidden="true" />

      {checkingAuth ? (
        <div className="min-h-screen flex items-center justify-center">
          <div className="text-sm text-slate-400">Loading...</div>
        </div>
      ) : !user ? (
        <AuthGate allowSignup={config.allowSignup} onAuthenticated={handleAuthenticated} />
      ) : (
        <div className="min-h-screen flex flex-col">
          {/* 3-zone top navigation bar */}
          <header className="border-b border-white/10 bg-[#0b1018]/75 backdrop-blur-xl sticky top-0 z-30">
            <div className="max-w-5xl mx-auto px-6 py-4 flex flex-wrap items-center justify-between gap-8">
              <span className="text-base font-semibold tracking-tight text-slate-100 whitespace-nowrap shrink-0">
                Meeting Recap
              </span>

              <nav aria-label="Workspace sections" className="flex items-center gap-6">
                {WORKSPACE_TABS.map((tab) => {
                  const isActive = activeTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => {
                        setActiveTab(tab.id);
                        if (tab.id !== 'history') {
                          setSelectedHistoryResult(null);
                        }
                      }}
                      className={`text-sm font-medium pb-1 border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                        isActive
                          ? 'text-slate-100 border-teal-400'
                          : 'text-slate-400 border-transparent hover:text-slate-200'
                      }`}
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </nav>

              <div className="flex items-center gap-4 shrink-0">
                <span className="hidden sm:inline text-xs text-slate-400 truncate max-w-[180px]">
                  {user.email}
                </span>
                <button
                  type="button"
                  onClick={() => void handleSignOut()}
                  className="px-3.5 py-1.5 rounded-lg text-xs font-medium text-slate-200 bg-white/10 hover:bg-white/15 border border-white/10 transition-colors whitespace-nowrap shrink-0"
                >
                  Sign out
                </button>
              </div>
            </div>
          </header>

          <main className="flex-1 w-full max-w-5xl mx-auto px-6 py-8 md:py-10">
            {activeTab === 'record' && (
              <RecordView
                user={user}
                config={config}
                onUserUpdated={setUser}
                onResultCreated={handleResultCreated}
              />
            )}

            {activeTab === 'link' && (
              <LinkView
                config={config}
                onResultCreated={handleResultCreated}
                onSwitchToRecord={() => setActiveTab('record')}
              />
            )}

            {activeTab === 'history' && (
              <HistoryView
                results={results}
                loading={loadingResults}
                selectedResult={selectedHistoryResult}
                onSelectResult={setSelectedHistoryResult}
                onResultUpdated={handleResultUpdated}
                onResultDeleted={handleResultDeleted}
                onGoToRecord={() => setActiveTab('record')}
                onGoToLink={() => setActiveTab('link')}
              />
            )}
          </main>
        </div>
      )}
    </div>
  );
}
