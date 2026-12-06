import React, { useState } from 'react';
import { api, ApiError } from '../api';
import type { User } from '../types';

interface ReauthModalProps {
  defaultEmail: string;
  onSuccess: (user: User) => void;
  onCancel: () => void;
}

/**
 * Small inline sign-in dialog used when a session expires mid-recording so the user
 * can re-authenticate without leaving the page or losing held audio chunks.
 */
export function ReauthModal({ defaultEmail, onSuccess, onCancel }: ReauthModalProps) {
  const [email, setEmail] = useState(defaultEmail);
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await api.signIn(email.trim(), password);
      onSuccess(res.user);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Sign-in failed. Try again.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="reauth-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm px-4"
    >
      <div className="w-full max-w-md glass-panel rounded-2xl p-6">
        <h2 id="reauth-title" className="text-lg font-semibold text-slate-100">
          Sign in again to upload saved audio
        </h2>
        <p className="mt-1.5 text-sm text-slate-300">
          Your session expired, and your un-uploaded audio chunks are safely held in memory. Sign
          in to resume uploading.
        </p>

        <form onSubmit={handleSubmit} className="mt-5 space-y-4">
          <div>
            <label htmlFor="reauth-email" className="block text-xs font-medium text-slate-300 mb-1.5">
              Email
            </label>
            <input
              id="reauth-email"
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="w-full rounded-xl px-3.5 py-2 text-sm glass-input"
            />
          </div>
          <div>
            <label
              htmlFor="reauth-password"
              className="block text-xs font-medium text-slate-300 mb-1.5"
            >
              Password
            </label>
            <input
              id="reauth-password"
              type="password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Enter your password"
              className="w-full rounded-xl px-3.5 py-2 text-sm glass-input"
            />
          </div>

          {error && (
            <div
              role="alert"
              className="rounded-xl border border-red-400/30 bg-red-950/50 px-3.5 py-2.5 text-xs text-red-200"
            >
              {error}
            </div>
          )}

          <div className="flex items-center justify-end gap-3 pt-2">
            <button
              type="button"
              onClick={onCancel}
              className="px-4 py-2 rounded-xl text-sm font-medium text-slate-300 hover:text-slate-100 hover:bg-white/5 transition-colors whitespace-nowrap"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-4 py-2 rounded-xl bg-teal-500 hover:bg-teal-400 disabled:opacity-60 text-slate-950 font-semibold text-sm transition-colors whitespace-nowrap"
            >
              {submitting ? 'Signing in...' : 'Sign in and resume'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
