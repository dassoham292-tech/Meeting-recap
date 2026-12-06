import React, { useState } from 'react';
import { api, ApiError } from '../api';
import type { User } from '../types';

interface AuthGateProps {
  allowSignup: boolean;
  onAuthenticated: (user: User) => void;
}

export function AuthGate({ allowSignup, onAuthenticated }: AuthGateProps) {
  const [mode, setMode] = useState<'signin' | 'signup'>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const activeMode = allowSignup ? mode : 'signin';

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    const trimmedEmail = email.trim();
    if (!trimmedEmail) {
      setError('Enter your email address.');
      return;
    }
    if (activeMode === 'signup' && password.length < 10) {
      setError('Password must be at least 10 characters long.');
      return;
    }
    if (!password) {
      setError('Enter your password.');
      return;
    }

    setSubmitting(true);
    try {
      const res =
        activeMode === 'signup'
          ? await api.signUp(trimmedEmail, password)
          : await api.signIn(trimmedEmail, password);
      onAuthenticated(res.user);
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
      } else {
        setError('Could not reach the server. Try again.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="min-h-screen flex flex-col items-center justify-center px-6 py-12">
      <div className="w-full max-w-md glass-panel rounded-2xl p-8">
        <div className="mb-8">
          <h1 className="text-2xl font-semibold tracking-tight text-slate-100">
            Meeting Recap
          </h1>
          <p className="mt-2 text-sm text-slate-400 leading-relaxed">
            {activeMode === 'signin'
              ? 'Sign in to record meetings, summarise video links, and view your saved results.'
              : 'Create an account to save your recordings and meeting outcomes.'}
          </p>
        </div>

        {allowSignup && (
          <div
            role="tablist"
            aria-label="Account mode"
            className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-slate-950/60 border border-white/10 mb-6"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeMode === 'signin'}
              onClick={() => {
                setMode('signin');
                setError(null);
              }}
              className={`py-2 px-3 rounded-lg text-sm font-medium transition-colors whitespace-nowrap ${
                activeMode === 'signin'
                  ? 'bg-slate-800 text-slate-100'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Sign in
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeMode === 'signup'}
              onClick={() => {
                setMode('signup');
                setError(null);
              }}
              className={`py-2 px-3 rounded-lg text-sm font-medium transition-colors whitespace-nowrap ${
                activeMode === 'signup'
                  ? 'bg-slate-800 text-slate-100'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Create account
            </button>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-5" noValidate>
          <div>
            <label htmlFor="auth-email" className="block text-sm font-medium text-slate-200 mb-2">
              Email
            </label>
            <input
              id="auth-email"
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              className="w-full rounded-xl px-4 py-2.5 text-sm glass-input placeholder:text-slate-500"
            />
          </div>

          <div>
            <label
              htmlFor="auth-password"
              className="block text-sm font-medium text-slate-200 mb-2"
            >
              Password
            </label>
            <input
              id="auth-password"
              type="password"
              autoComplete={activeMode === 'signup' ? 'new-password' : 'current-password'}
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={activeMode === 'signup' ? 'At least 10 characters' : 'Enter password'}
              className="w-full rounded-xl px-4 py-2.5 text-sm glass-input placeholder:text-slate-500"
            />
            {activeMode === 'signup' && (
              <p className="mt-1.5 text-xs text-slate-400">
                Minimum 10 characters. Each account keeps its own private history.
              </p>
            )}
          </div>

          {error && (
            <div
              role="alert"
              className="rounded-xl border border-red-400/30 bg-red-950/50 px-4 py-3 text-sm text-red-200"
            >
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="w-full rounded-xl bg-teal-500 hover:bg-teal-400 disabled:opacity-60 disabled:cursor-not-allowed text-slate-950 font-semibold text-sm py-2.5 px-4 transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-300"
          >
            {submitting
              ? activeMode === 'signup'
                ? 'Creating account...'
                : 'Signing in...'
              : activeMode === 'signup'
                ? 'Create account'
                : 'Sign in'}
          </button>
        </form>
      </div>
    </div>
  );
}
