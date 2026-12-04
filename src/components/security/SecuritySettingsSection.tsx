import React, { useEffect, useState } from 'react';
import { Shield, Clock, Lock, KeyRound, CheckCircle2 } from 'lucide-react';
import type { SecureFolderStatusResponse, SecurityConfig } from '../../shared/types';
import { apiRequest } from '../../lib/api';

interface SecuritySettingsSectionProps {
  secureFolderStatus: SecureFolderStatusResponse | null;
  onRefreshSecureFolderStatus: () => Promise<void>;
  onOpenSecureFolderSetup: () => void;
  onToast: (message: string, type?: 'success' | 'error' | 'info') => void;
}

const TIMEOUT_OPTIONS = [5, 10, 15, 30, 45, 60] as const;

export const SecuritySettingsSection: React.FC<SecuritySettingsSectionProps> = ({
  secureFolderStatus,
  onRefreshSecureFolderStatus,
  onOpenSecureFolderSetup,
  onToast,
}) => {
  const [config, setConfig] = useState<SecurityConfig>({
    autoLogoutEnabled: true,
    inactivityTimeoutMinutes: 15,
    warningEnabled: true,
    logoutOnBrowserClose: false,
    secureFolderTimeoutMinutes: 5,
  });
  const [savingConfig, setSavingConfig] = useState(false);

  const [sfCurrentPassword, setSfCurrentPassword] = useState('');
  const [sfNewPassword, setSfNewPassword] = useState('');
  const [sfConfirmPassword, setSfConfirmPassword] = useState('');
  const [changingSfPassword, setChangingSfPassword] = useState(false);

  useEffect(() => {
    apiRequest<{ config: SecurityConfig }>('/api/security/config')
      .then((res) => setConfig(res.config))
      .catch(() => {});
  }, []);

  const handleSaveSecurityConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingConfig(true);
    try {
      const res = await apiRequest<{ config: SecurityConfig }>('/api/security/config', {
        method: 'PATCH',
        body: JSON.stringify(config),
      });
      setConfig(res.config);
      window.dispatchEvent(new CustomEvent('dafilemy:security-config-updated'));
      await onRefreshSecureFolderStatus();
      onToast('Security and timeout preferences saved', 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to save security settings', 'error');
    } finally {
      setSavingConfig(false);
    }
  };

  const handleChangeSecureFolderPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (sfNewPassword !== sfConfirmPassword) {
      onToast('New Secure Folder passwords do not match', 'error');
      return;
    }
    setChangingSfPassword(true);
    try {
      await apiRequest('/api/secure-folder/change-password', {
        method: 'POST',
        body: JSON.stringify({
          currentPassword: sfCurrentPassword,
          newPassword: sfNewPassword,
          confirmPassword: sfConfirmPassword,
        }),
      });
      setSfCurrentPassword('');
      setSfNewPassword('');
      setSfConfirmPassword('');
      await onRefreshSecureFolderStatus();
      onToast('Secure Folder password updated and active unlock sessions revoked', 'success');
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Failed to update Secure Folder password',
        'error'
      );
    } finally {
      setChangingSfPassword(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Automatic Session Timeout Settings */}
      <form
        onSubmit={handleSaveSecurityConfig}
        className="bg-[#111722] border border-[#232D3F] rounded-xl p-5 space-y-5"
      >
        <div className="flex items-start gap-3">
          <div className="w-8 h-8 rounded-lg bg-blue-600/15 border border-blue-500/30 flex items-center justify-center shrink-0">
            <Clock className="w-4 h-4 text-blue-400" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-slate-100">
              Automatic Session Timeout
            </h3>
            <p className="text-xs text-slate-400 mt-0.5 leading-relaxed">
              Backend-enforced inactivity expiration. Background polling never extends your session—only
              genuine interaction refreshes your activity window.
            </p>
          </div>
        </div>

        <div className="space-y-3.5 text-xs">
          <label className="flex items-center justify-between gap-4 py-1 cursor-pointer">
            <div>
              <div className="text-slate-200 font-medium">Enable automatic inactivity logout</div>
              <div className="text-slate-400">
                Revokes tokens, clears session cookies, and locks Secure Folder after idle period
              </div>
            </div>
            <input
              type="checkbox"
              checked={config.autoLogoutEnabled}
              onChange={(e) =>
                setConfig((c) => ({ ...c, autoLogoutEnabled: e.target.checked }))
              }
              className="w-4 h-4 rounded border-[#232D3F] bg-[#0B0F17] text-blue-600 focus:ring-blue-500"
            />
          </label>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-1">
            <div>
              <label className="block text-slate-400 mb-1.5">
                Main Session Inactivity Timeout
              </label>
              <select
                disabled={!config.autoLogoutEnabled}
                value={config.inactivityTimeoutMinutes}
                onChange={(e) =>
                  setConfig((c) => ({
                    ...c,
                    inactivityTimeoutMinutes: Number(e.target.value) as SecurityConfig['inactivityTimeoutMinutes'],
                  }))
                }
                className="w-full bg-[#0B0F17] border border-[#232D3F] rounded-md px-3 py-2 text-slate-100 font-mono tabular-nums disabled:opacity-50 focus:outline-none focus:border-blue-500"
              >
                {TIMEOUT_OPTIONS.map((m) => (
                  <option key={m} value={m}>
                    {m} minutes{m === 15 ? ' (Default)' : ''}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-slate-400 mb-1.5">
                Secure Folder Auto-Lock Timeout (Minutes)
              </label>
              <input
                type="number"
                min={1}
                max={60}
                value={config.secureFolderTimeoutMinutes}
                onChange={(e) =>
                  setConfig((c) => ({
                    ...c,
                    secureFolderTimeoutMinutes: Math.max(1, Math.min(60, Number(e.target.value) || 5)),
                  }))
                }
                className="w-full bg-[#0B0F17] border border-[#232D3F] rounded-md px-3 py-2 text-slate-100 font-mono tabular-nums focus:outline-none focus:border-blue-500"
              />
            </div>
          </div>

          <label className="flex items-center justify-between gap-4 py-1 cursor-pointer">
            <div>
              <div className="text-slate-200 font-medium">Show 1-minute expiration warning modal</div>
              <div className="text-slate-400">
                Displays a live countdown before logout with Stay logged in / Log out now controls
              </div>
            </div>
            <input
              type="checkbox"
              disabled={!config.autoLogoutEnabled}
              checked={config.warningEnabled}
              onChange={(e) => setConfig((c) => ({ ...c, warningEnabled: e.target.checked }))}
              className="w-4 h-4 rounded border-[#232D3F] bg-[#0B0F17] text-blue-600 focus:ring-blue-500 disabled:opacity-50"
            />
          </label>

          <label className="flex items-center justify-between gap-4 py-1 cursor-pointer">
            <div>
              <div className="text-slate-200 font-medium">Log out on browser close</div>
              <div className="text-slate-400">
                Uses session-only cookies and revokes the active session when the browser closes
              </div>
            </div>
            <input
              type="checkbox"
              checked={config.logoutOnBrowserClose}
              onChange={(e) =>
                setConfig((c) => ({ ...c, logoutOnBrowserClose: e.target.checked }))
              }
              className="w-4 h-4 rounded border-[#232D3F] bg-[#0B0F17] text-blue-600 focus:ring-blue-500"
            />
          </label>
        </div>

        <button
          type="submit"
          disabled={savingConfig}
          className="px-4 py-2 rounded-md bg-blue-600 hover:bg-blue-500 disabled:opacity-60 text-white text-xs font-medium transition-colors"
        >
          {savingConfig ? 'Saving...' : 'Save Security Preferences'}
        </button>
      </form>

      {/* Secure Folder Password Management */}
      <div className="bg-[#111722] border border-[#232D3F] rounded-xl p-5 space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div className="flex items-start gap-3">
            <div className="w-8 h-8 rounded-lg bg-amber-500/15 border border-amber-500/30 flex items-center justify-center shrink-0">
              <Lock className="w-4 h-4 text-amber-400" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-slate-100">
                SECURE FOLDER Protection
              </h3>
              <p className="text-xs text-slate-400 mt-0.5 leading-relaxed">
                Dedicated root folder protected by its own password and short-lived server-verified
                unlock sessions. Protected files never appear in public endpoints or unauthenticated
                listings.
              </p>
            </div>
          </div>
          {secureFolderStatus?.configured && (
            <span className="flex items-center gap-1 text-xs text-emerald-400 shrink-0 whitespace-nowrap">
              <CheckCircle2 className="w-3.5 h-3.5" /> Configured
            </span>
          )}
        </div>

        {!secureFolderStatus?.configured ? (
          <div className="p-4 rounded-lg bg-[#0B0F17] border border-[#232D3F] flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs text-slate-300">
              No Secure Folder password has been configured yet. Set a separate password to enable
              access to <span className="font-mono text-amber-300">SECURE FOLDER</span>.
            </p>
            <button
              type="button"
              onClick={onOpenSecureFolderSetup}
              className="flex items-center gap-1.5 px-3.5 py-2 rounded-md bg-amber-600 hover:bg-amber-500 text-white text-xs font-medium transition-colors whitespace-nowrap"
            >
              <KeyRound className="w-3.5 h-3.5" />
              Set Up Secure Folder Password
            </button>
          </div>
        ) : (
          <form onSubmit={handleChangeSecureFolderPassword} className="space-y-3 text-xs pt-1">
            <div className="text-slate-300 font-medium">Change Secure Folder Password</div>
            <input
              type="password"
              required
              placeholder="Current Secure Folder password"
              value={sfCurrentPassword}
              onChange={(e) => setSfCurrentPassword(e.target.value)}
              className="w-full bg-[#0B0F17] border border-[#232D3F] rounded-md px-3 py-2 focus:outline-none focus:border-amber-500"
            />
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <input
                type="password"
                required
                minLength={8}
                placeholder="New password (min 8 chars, letters + numbers)"
                value={sfNewPassword}
                onChange={(e) => setSfNewPassword(e.target.value)}
                className="w-full bg-[#0B0F17] border border-[#232D3F] rounded-md px-3 py-2 focus:outline-none focus:border-amber-500"
              />
              <input
                type="password"
                required
                minLength={8}
                placeholder="Confirm new Secure Folder password"
                value={sfConfirmPassword}
                onChange={(e) => setSfConfirmPassword(e.target.value)}
                className="w-full bg-[#0B0F17] border border-[#232D3F] rounded-md px-3 py-2 focus:outline-none focus:border-amber-500"
              />
            </div>
            <button
              type="submit"
              disabled={changingSfPassword}
              className="px-4 py-2 rounded-md bg-amber-600 hover:bg-amber-500 disabled:opacity-50 text-white text-xs font-medium transition-colors"
            >
              {changingSfPassword ? 'Updating...' : 'Update Secure Folder Password'}
            </button>
          </form>
        )}

        <div className="pt-2 border-t border-[#1E293B] flex items-start gap-2 text-[11px] text-slate-400">
          <Shield className="w-3.5 h-3.5 text-slate-500 shrink-0 mt-0.5" />
          <span>
            Session Security Summary: HttpOnly cookies + in-memory Bearer tokens (zero tokens in
            localStorage), backend inactivity enforcement, 5-attempt Secure Folder rate-limit
            lockout, and Cloudinary authenticated signed delivery.
          </span>
        </div>
      </div>
    </div>
  );
};
