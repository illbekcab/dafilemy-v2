import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Clock, LogOut, ShieldAlert } from 'lucide-react';
import type { SessionStatusResponse } from '../../shared/types';
import {
  apiRequest,
  broadcastSessionEvent,
  clearSecureFolderToken,
  clearSessionTokens,
  getRefreshToken,
  subscribeSessionEvents,
} from '../../lib/api';

interface SessionTimeoutManagerProps {
  authenticated: boolean;
  onForceLogout: (reason?: string) => void;
  onSecureFolderRemoteLock?: () => void;
}

const ACTIVITY_PING_THROTTLE_MS = 30_000;
const WARNING_THRESHOLD_SECONDS = 60;

export const SessionTimeoutManager: React.FC<SessionTimeoutManagerProps> = ({
  authenticated,
  onForceLogout,
  onSecureFolderRemoteLock,
}) => {
  const [sessionInfo, setSessionInfo] = useState<SessionStatusResponse | null>(null);
  const [remainingSeconds, setRemainingSeconds] = useState<number | null>(null);
  const [stayingLoggedIn, setStayingLoggedIn] = useState(false);

  const lastActivitySentRef = useRef<number>(0);
  const pendingActivityRef = useRef<boolean>(false);
  const deadlineMsRef = useRef<number | null>(null);
  const logoutTriggeredRef = useRef<boolean>(false);

  const performLogout = useCallback(
    async (reason?: string, broadcast = true) => {
      if (logoutTriggeredRef.current) return;
      logoutTriggeredRef.current = true;
      const rt = getRefreshToken();
      await apiRequest('/api/auth/logout', {
        method: 'POST',
        body: JSON.stringify(rt ? { refreshToken: rt } : {}),
      }).catch(() => {});
      clearSessionTokens();
      if (broadcast) {
        broadcastSessionEvent({ type: 'logout', reason });
      }
      onForceLogout(reason);
    },
    [onForceLogout]
  );

  // Read-only session inspection (NEVER counts as user activity on the backend)
  const syncSessionFromServer = useCallback(async () => {
    if (!authenticated) return;
    try {
      const res = await apiRequest<SessionStatusResponse>('/api/auth/session');
      setSessionInfo(res);
      if (res.autoLogoutEnabled && res.expiresAt) {
        const expMs = new Date(res.expiresAt).getTime();
        deadlineMsRef.current = expMs;
        setRemainingSeconds(Math.max(0, Math.floor((expMs - Date.now()) / 1000)));
      } else {
        deadlineMsRef.current = null;
        setRemainingSeconds(null);
      }
    } catch {
      // 401 inactivity expiry is handled centrally by apiRequest callback
    }
  }, [authenticated]);

  // Explicit genuine-user activity heartbeat
  const sendActivityHeartbeat = useCallback(
    async (force = false) => {
      if (!authenticated) return;
      const now = Date.now();
      if (!force && now - lastActivitySentRef.current < ACTIVITY_PING_THROTTLE_MS) {
        pendingActivityRef.current = true;
        return;
      }
      lastActivitySentRef.current = now;
      pendingActivityRef.current = false;
      try {
        const res = await apiRequest<{
          ok: boolean;
          expiresAt: string | null;
          remainingSeconds: number | null;
          timeoutMinutes: number;
          autoLogoutEnabled: boolean;
        }>('/api/auth/activity', {
          method: 'POST',
          body: JSON.stringify({}),
        });
        if (res.autoLogoutEnabled && res.expiresAt) {
          const expMs = new Date(res.expiresAt).getTime();
          deadlineMsRef.current = expMs;
          setRemainingSeconds(Math.max(0, Math.floor((expMs - Date.now()) / 1000)));
        } else {
          deadlineMsRef.current = null;
          setRemainingSeconds(null);
        }
        broadcastSessionEvent({ type: 'activity', timestamp: now });
      } catch {
        // Handled by apiRequest session callback
      }
    },
    [authenticated]
  );

  useEffect(() => {
    if (!authenticated) {
      logoutTriggeredRef.current = false;
      deadlineMsRef.current = null;
      setSessionInfo(null);
      setRemainingSeconds(null);
      return;
    }

    logoutTriggeredRef.current = false;
    void syncSessionFromServer();

    // Background read-only poll every 30s to pick up config changes & backend enforcement
    const pollInterval = setInterval(() => {
      if (pendingActivityRef.current) {
        void sendActivityHeartbeat(false);
      } else {
        void syncSessionFromServer();
      }
    }, 30_000);

    // 1-second local countdown synced to backend deadline
    const tickInterval = setInterval(() => {
      const dl = deadlineMsRef.current;
      if (dl === null) {
        setRemainingSeconds(null);
        return;
      }
      const secs = Math.max(0, Math.floor((dl - Date.now()) / 1000));
      setRemainingSeconds(secs);
      if (secs <= 0) {
        void performLogout(
          'You were automatically logged out due to inactivity.',
          true
        );
      }
    }, 1000);

    return () => {
      clearInterval(pollInterval);
      clearInterval(tickInterval);
    };
  }, [authenticated, syncSessionFromServer, sendActivityHeartbeat, performLogout]);

  // Listen for genuine user activity events (not background polls)
  useEffect(() => {
    if (!authenticated) return;
    const onUserActivity = () => {
      // Do not silently dismiss the 60s warning modal on incidental mouse movement;
      // user must click "Stay logged in" once warning is visible.
      if (
        remainingSeconds !== null &&
        remainingSeconds <= WARNING_THRESHOLD_SECONDS &&
        sessionInfo?.warningEnabled
      ) {
        return;
      }
      void sendActivityHeartbeat(false);
    };

    const events: Array<keyof WindowEventMap> = [
      'mousedown',
      'keydown',
      'touchstart',
      'pointerdown',
      'scroll',
      'mousemove',
    ];
    events.forEach((ev) => window.addEventListener(ev, onUserActivity, { passive: true }));
    return () => {
      events.forEach((ev) => window.removeEventListener(ev, onUserActivity));
    };
  }, [authenticated, remainingSeconds, sessionInfo?.warningEnabled, sendActivityHeartbeat]);

  // Cross-tab session synchronization via BroadcastChannel (no secrets stored)
  useEffect(() => {
    if (!authenticated) return;
    return subscribeSessionEvents((event) => {
      if (event.type === 'logout') {
        clearSessionTokens();
        onForceLogout(event.reason || 'Logged out from another tab.');
      } else if (event.type === 'activity') {
        void syncSessionFromServer();
      } else if (event.type === 'sf_lock') {
        clearSecureFolderToken();
        onSecureFolderRemoteLock?.();
      }
    });
  }, [authenticated, onForceLogout, onSecureFolderRemoteLock, syncSessionFromServer]);

  // Listen for settings changes dispatched by SecuritySettingsSection
  useEffect(() => {
    if (!authenticated) return;
    const onConfigChanged = () => void syncSessionFromServer();
    window.addEventListener('dafilemy:security-config-updated', onConfigChanged);
    return () =>
      window.removeEventListener('dafilemy:security-config-updated', onConfigChanged);
  }, [authenticated, syncSessionFromServer]);

  // Optional logout on browser close
  useEffect(() => {
    if (!authenticated || !sessionInfo?.logoutOnBrowserClose) return;
    const handlePageHide = () => {
      try {
        const rt = getRefreshToken();
        const payload = new Blob([JSON.stringify(rt ? { refreshToken: rt } : {})], {
          type: 'application/json',
        });
        navigator.sendBeacon?.('/api/auth/logout', payload);
      } catch {
        // Best-effort browser close notification; session-only cookies also expire on close
      }
    };
    window.addEventListener('pagehide', handlePageHide);
    return () => window.removeEventListener('pagehide', handlePageHide);
  }, [authenticated, sessionInfo?.logoutOnBrowserClose]);

  const showWarning =
    authenticated &&
    sessionInfo?.autoLogoutEnabled &&
    sessionInfo?.warningEnabled &&
    remainingSeconds !== null &&
    remainingSeconds > 0 &&
    remainingSeconds <= WARNING_THRESHOLD_SECONDS;

  if (!showWarning) return null;

  const mins = Math.floor((remainingSeconds || 0) / 60);
  const secs = (remainingSeconds || 0) % 60;
  const formattedCountdown = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;

  return (
    <div
      className="fixed inset-0 z-[70] bg-black/80 backdrop-blur-xs flex items-center justify-center p-4"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="session-timeout-title"
    >
      <div className="bg-[#111722] border border-[#232D3F] rounded-xl max-w-md w-full p-6 shadow-2xl space-y-5">
        <div className="flex items-start gap-3.5">
          <div className="w-10 h-10 rounded-lg bg-amber-500/15 border border-amber-500/30 flex items-center justify-center shrink-0">
            <ShieldAlert className="w-5 h-5 text-amber-400" />
          </div>
          <div className="space-y-1">
            <h3 id="session-timeout-title" className="text-base font-semibold text-slate-100">
              Your session is about to expire.
            </h3>
            <p className="text-xs text-slate-400 leading-relaxed">
              For your security, Dafilemy will automatically lock your vault and close any unlocked
              Secure Folder session when the countdown reaches zero.
            </p>
          </div>
        </div>

        <div className="flex items-center justify-between px-4 py-3 rounded-lg bg-[#0B0F17] border border-[#232D3F]">
          <div className="flex items-center gap-2 text-xs text-slate-400">
            <Clock className="w-4 h-4 text-amber-400" />
            <span>Time remaining</span>
          </div>
          <span className="text-xl font-mono font-semibold tabular-nums text-amber-300">
            {formattedCountdown}
          </span>
        </div>

        <div className="flex items-center justify-end gap-2.5 pt-1">
          <button
            type="button"
            onClick={() => void performLogout('You logged out of Dafilemy.', true)}
            className="flex items-center gap-1.5 px-3.5 py-2 rounded-md bg-[#171F2E] hover:bg-red-500/20 text-xs font-medium text-slate-300 hover:text-red-300 transition-colors whitespace-nowrap"
          >
            <LogOut className="w-3.5 h-3.5" />
            Log out now
          </button>
          <button
            type="button"
            disabled={stayingLoggedIn}
            onClick={async () => {
              setStayingLoggedIn(true);
              try {
                await sendActivityHeartbeat(true);
              } finally {
                setStayingLoggedIn(false);
              }
            }}
            className="px-4 py-2 rounded-md bg-blue-600 hover:bg-blue-500 disabled:opacity-60 text-xs font-medium text-white transition-colors whitespace-nowrap"
          >
            {stayingLoggedIn ? 'Extending...' : 'Stay logged in'}
          </button>
        </div>
      </div>
    </div>
  );
};
