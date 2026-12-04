import React, { useEffect, useState } from 'react';
import { Lock, Unlock, ShieldCheck, AlertCircle, X, KeyRound, Clock } from 'lucide-react';
import type { SecureFolderStatusResponse } from '../../shared/types';
import {
  apiRequest,
  ApiError,
  broadcastSessionEvent,
  clearSecureFolderToken,
  setSecureFolderToken,
} from '../../lib/api';

interface SecureFolderModalsProps {
  mode: 'none' | 'setup' | 'unlock';
  status: SecureFolderStatusResponse | null;
  onClose: () => void;
  onUnlocked: (status: SecureFolderStatusResponse) => void;
}

function getPasswordStrength(pw: string): { label: string; score: number; color: string } {
  if (!pw) return { label: 'Enter password', score: 0, color: 'bg-slate-700' };
  let score = 0;
  if (pw.length >= 8) score++;
  if (pw.length >= 12) score++;
  if (/[A-Za-z]/.test(pw) && /\d/.test(pw)) score++;
  if (/[^A-Za-z0-9]/.test(pw)) score++;
  if (score <= 1) return { label: 'Weak', score: 1, color: 'bg-red-500' };
  if (score === 2) return { label: 'Fair', score: 2, color: 'bg-amber-500' };
  if (score === 3) return { label: 'Good', score: 3, color: 'bg-blue-500' };
  return { label: 'Strong', score: 4, color: 'bg-emerald-500' };
}

export const SecureFolderModals: React.FC<SecureFolderModalsProps> = ({
  mode,
  status,
  onClose,
  onUnlocked,
}) => {
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lockedUntilMs, setLockedUntilMs] = useState<number | null>(null);
  const [nowMs, setNowMs] = useState(Date.now());

  useEffect(() => {
    setPassword('');
    setConfirmPassword('');
    setError(null);
    if (status?.lockedOutUntil) {
      const ms = new Date(status.lockedOutUntil).getTime();
      setLockedUntilMs(ms > Date.now() ? ms : null);
    } else {
      setLockedUntilMs(null);
    }
  }, [mode, status?.lockedOutUntil]);

  useEffect(() => {
    if (!lockedUntilMs) return;
    const t = setInterval(() => {
      const cur = Date.now();
      setNowMs(cur);
      if (cur >= lockedUntilMs) {
        setLockedUntilMs(null);
      }
    }, 1000);
    return () => clearInterval(t);
  }, [lockedUntilMs]);

  if (mode === 'none') return null;

  const strength = getPasswordStrength(password);
  const lockoutRemainingSecs =
    lockedUntilMs && lockedUntilMs > nowMs ? Math.ceil((lockedUntilMs - nowMs) / 1000) : 0;

  const handleSetup = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (password.length < 8 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) {
      setError('Use at least 8 characters including both letters and numbers.');
      return;
    }
    if (password !== confirmPassword) {
      setError('Password confirmation does not match.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await apiRequest<{
        configured: boolean;
        unlocked: boolean;
        folderId: string;
        secureFolderToken: string;
        expiresAt: string;
        timeoutMinutes: number;
      }>('/api/secure-folder/setup', {
        method: 'POST',
        body: JSON.stringify({ password, confirmPassword }),
      });
      setSecureFolderToken(res.secureFolderToken);
      broadcastSessionEvent({ type: 'sf_unlock' });
      onUnlocked({
        configured: true,
        unlocked: true,
        folderId: res.folderId,
        expiresAt: res.expiresAt,
        remainingSeconds: res.timeoutMinutes * 60,
        timeoutMinutes: res.timeoutMinutes,
        failedAttempts: 0,
        lockedOutUntil: null,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to configure Secure Folder');
    } finally {
      setSubmitting(false);
    }
  };

  const handleUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!password) return;
    setSubmitting(true);
    try {
      const res = await apiRequest<{
        unlocked: boolean;
        folderId: string;
        secureFolderToken: string;
        expiresAt: string;
        timeoutMinutes: number;
      }>('/api/secure-folder/unlock', {
        method: 'POST',
        body: JSON.stringify({ password }),
      });
      setSecureFolderToken(res.secureFolderToken);
      broadcastSessionEvent({ type: 'sf_unlock' });
      onUnlocked({
        configured: true,
        unlocked: true,
        folderId: res.folderId,
        expiresAt: res.expiresAt,
        remainingSeconds: res.timeoutMinutes * 60,
        timeoutMinutes: res.timeoutMinutes,
        failedAttempts: 0,
        lockedOutUntil: null,
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 429 && err.data && typeof err.data === 'object') {
        const lu = (err.data as { lockedOutUntil?: string }).lockedOutUntil;
        if (lu) setLockedUntilMs(new Date(lu).getTime());
      }
      setError(err instanceof Error ? err.message : 'Incorrect Secure Folder password');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
    >
      <div className="bg-[#111722] border border-[#232D3F] rounded-xl max-w-md w-full p-6 shadow-2xl space-y-5">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-lg bg-amber-500/15 border border-amber-500/30 flex items-center justify-center shrink-0">
              {mode === 'setup' ? (
                <KeyRound className="w-5 h-5 text-amber-400" />
              ) : (
                <Lock className="w-5 h-5 text-amber-400" />
              )}
            </div>
            <div>
              <h3 className="text-sm font-semibold text-slate-100">
                {mode === 'setup' ? 'Set Up SECURE FOLDER Password' : 'Unlock SECURE FOLDER'}
              </h3>
              <p className="text-xs text-slate-400 mt-1 leading-relaxed">
                {mode === 'setup'
                  ? 'Create a separate password dedicated to SECURE FOLDER. It is stored securely as a server-side hash and never reuses your main login password.'
                  : 'Enter your Secure Folder password to view, upload, preview, or move protected files.'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-md text-slate-400 hover:text-white hover:bg-[#171F2E] transition-colors"
            aria-label="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={mode === 'setup' ? handleSetup : handleUnlock} className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1.5">
              Secure Folder Password
            </label>
            <input
              type="password"
              autoFocus
              required
              disabled={lockoutRemainingSecs > 0 || submitting}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={
                mode === 'setup'
                  ? 'Min 8 characters with letters & numbers'
                  : 'Enter Secure Folder password'
              }
              className="w-full px-3 py-2 bg-[#0B0F17] border border-[#232D3F] rounded-lg text-sm text-slate-100 focus:outline-none focus:border-amber-500 disabled:opacity-50"
            />
            {mode === 'setup' && password.length > 0 && (
              <div className="mt-2 space-y-1">
                <div className="grid grid-cols-4 gap-1">
                  {[1, 2, 3, 4].map((lvl) => (
                    <div
                      key={lvl}
                      className={`h-1 rounded-full ${
                        strength.score >= lvl ? strength.color : 'bg-[#232D3F]'
                      }`}
                    />
                  ))}
                </div>
                <div className="text-[11px] text-slate-400">
                  Strength: <span className="text-slate-200 font-medium">{strength.label}</span>
                </div>
              </div>
            )}
          </div>

          {mode === 'setup' && (
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                Confirm Secure Folder Password
              </label>
              <input
                type="password"
                required
                disabled={submitting}
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="Re-enter Secure Folder password"
                className="w-full px-3 py-2 bg-[#0B0F17] border border-[#232D3F] rounded-lg text-sm text-slate-100 focus:outline-none focus:border-amber-500"
              />
            </div>
          )}

          {lockoutRemainingSecs > 0 && (
            <div className="p-3 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-300 text-xs flex items-center gap-2">
              <Clock className="w-4 h-4 shrink-0" />
              <span className="font-mono tabular-nums">
                Temporarily locked due to failed attempts. Retry in {lockoutRemainingSecs}s.
              </span>
            </div>
          )}

          {error && (
            <div className="p-3 rounded-lg bg-red-500/10 border border-red-500/30 text-red-300 text-xs flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {mode === 'setup' && (
            <p className="text-[11px] text-slate-500 leading-relaxed">
              Access is enforced server-side with private authenticated delivery. This protects
              folder access with a secondary password rather than client-side file encryption.
            </p>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-2 rounded-md bg-[#171F2E] hover:bg-[#232D3F] text-xs font-medium text-slate-300 transition-colors"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting || lockoutRemainingSecs > 0}
              className="flex items-center gap-1.5 px-4 py-2 rounded-md bg-amber-600 hover:bg-amber-500 disabled:opacity-50 text-xs font-medium text-white transition-colors whitespace-nowrap"
            >
              {mode === 'setup' ? (
                <>
                  <ShieldCheck className="w-3.5 h-3.5" />
                  {submitting ? 'Setting up...' : 'Save Password & Unlock'}
                </>
              ) : (
                <>
                  <Unlock className="w-3.5 h-3.5" />
                  {submitting ? 'Verifying...' : 'Unlock Folder'}
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

interface SecureFolderStatusBannerProps {
  status: SecureFolderStatusResponse;
  onLocked: () => void;
}

export const SecureFolderStatusBanner: React.FC<SecureFolderStatusBannerProps> = ({
  status,
  onLocked,
}) => {
  const [locking, setLocking] = useState(false);
  const [remaining, setRemaining] = useState<number | null>(status.remainingSeconds);

  useEffect(() => {
    setRemaining(status.remainingSeconds);
    if (!status.expiresAt) return;
    const expMs = new Date(status.expiresAt).getTime();
    const t = setInterval(() => {
      const secs = Math.max(0, Math.floor((expMs - Date.now()) / 1000));
      setRemaining(secs);
      if (secs <= 0) {
        clearSecureFolderToken();
        onLocked();
      }
    }, 1000);
    return () => clearInterval(t);
  }, [status.expiresAt, status.remainingSeconds, onLocked]);

  const handleLockNow = async () => {
    setLocking(true);
    try {
      await apiRequest('/api/secure-folder/lock', { method: 'POST' });
    } catch {
      // Clear local state regardless
    } finally {
      clearSecureFolderToken();
      broadcastSessionEvent({ type: 'sf_lock' });
      setLocking(false);
      onLocked();
    }
  };

  const mins = remaining !== null ? Math.floor(remaining / 60) : 0;
  const secs = remaining !== null ? remaining % 60 : 0;

  return (
    <div className="px-5 py-2.5 bg-amber-500/10 border-b border-amber-500/25 flex flex-wrap items-center justify-between gap-3 text-xs">
      <div className="flex items-center gap-2.5 min-w-0">
        <Unlock className="w-4 h-4 text-amber-400 shrink-0" />
        <div className="flex items-center gap-2 flex-wrap">
          <span className="font-semibold text-amber-200">SECURE FOLDER Unlocked</span>
          <span className="text-slate-500" aria-hidden="true">·</span>
          <span className="text-slate-300 font-mono tabular-nums">
            Auto-locks in {String(mins).padStart(2, '0')}:{String(secs).padStart(2, '0')}
          </span>
          <span className="text-slate-500 hidden md:inline" aria-hidden="true">·</span>
          <span className="text-slate-400 hidden md:inline">
            Password-protected server-side access (nested subfolders inherit protection)
          </span>
        </div>
      </div>
      <button
        type="button"
        disabled={locking}
        onClick={() => void handleLockNow()}
        className="flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-amber-600/20 hover:bg-amber-600/35 border border-amber-500/40 text-amber-200 font-medium transition-colors whitespace-nowrap shrink-0"
      >
        <Lock className="w-3.5 h-3.5" />
        {locking ? 'Locking...' : 'Lock Now'}
      </button>
    </div>
  );
};
