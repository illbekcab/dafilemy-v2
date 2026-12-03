import React, { useEffect, useState, useCallback } from 'react';
import {
  HardDrive,
  Flame,
  Thermometer,
  Snowflake,
  Archive,
  RefreshCw,
  ShieldCheck,
  Database,
  CloudUpload,
} from 'lucide-react';
import type { StorageStatsResponse, FileItem } from '../../shared/types';
import { apiRequest, formatBytes } from '../../lib/api';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';

export const StorageAnalyticsView: React.FC = () => {
  const { openViewer, showToast } = useWorkspaceStore();
  const [stats, setStats] = useState<StorageStatsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [classifying, setClassifying] = useState(false);
  const [syncingProvider, setSyncingProvider] = useState(false);

  const loadStats = useCallback(
    async (refreshProvider = false) => {
      if (refreshProvider) setSyncingProvider(true);
      else setLoading(true);
      try {
        const data = await apiRequest<StorageStatsResponse>(
          `/api/storage/stats${refreshProvider ? '?refreshProvider=true' : ''}`
        );
        setStats(data);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to load analytics', 'error');
      } finally {
        setLoading(false);
        setSyncingProvider(false);
      }
    },
    [showToast]
  );

  useEffect(() => {
    void loadStats(false);
  }, [loadStats]);

  const handleRunClassification = async () => {
    setClassifying(true);
    try {
      const res = await apiRequest<{
        processed: number;
        updated: number;
        offloadedToCloudinary?: number;
        offloadErrors?: string[];
      }>('/api/storage/classify', { method: 'POST' });
      const offloaded = res.offloadedToCloudinary ?? 0;
      const errCount = res.offloadErrors?.length ?? 0;
      showToast(
        errCount > 0
          ? `Evaluated ${res.processed} files · ${offloaded} offloaded to Cloudinary (${errCount} errors).`
          : `Evaluated ${res.processed} files · ${offloaded} moved to Cloudinary cold storage.`,
        errCount > 0 ? 'error' : 'success'
      );
      await loadStats(false);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Cooling pass failed', 'error');
    } finally {
      setClassifying(false);
    }
  };

  if (loading || !stats) {
    return (
      <div className="flex-1 p-6 space-y-6">
        <div className="h-10 w-72 bg-[#111722] rounded animate-pulse" />
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="h-40 bg-[#111722] border border-[#232D3F] rounded-xl animate-pulse" />
          <div className="h-40 bg-[#111722] border border-[#232D3F] rounded-xl animate-pulse" />
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-y-auto p-6 space-y-8">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#232D3F] pb-5">
        <div>
          <h2 className="text-lg font-semibold text-slate-100">
            Storage & Cooling Offload Analytics
          </h2>
          <p className="text-xs text-slate-400 mt-1">
            Hot files stay in fast PostgreSQL storage (up to {stats.hotCacheMaxMb} MB) and physically offload to Cloudinary when cooled.
          </p>
        </div>
        <div className="flex items-center gap-2.5">
          {stats.providerQuota.source === 'cloudinary_api' && (
            <button
              onClick={() => void loadStats(true)}
              disabled={syncingProvider}
              className="flex items-center gap-1.5 px-3.5 py-2 rounded-md bg-[#171F2E] hover:bg-[#232D3F] text-xs font-medium border border-[#232D3F] whitespace-nowrap shrink-0 transition-colors"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${syncingProvider ? 'animate-spin' : ''}`}
              />
              Sync Cloudinary Quota
            </button>
          )}
          <button
            onClick={handleRunClassification}
            disabled={classifying}
            className="flex items-center gap-1.5 px-3.5 py-2 rounded-md bg-blue-600 hover:bg-blue-500 text-white text-xs font-medium whitespace-nowrap shrink-0 transition-colors"
          >
            <Snowflake className="w-3.5 h-3.5" />
            {classifying ? 'Offloading Cold Files...' : 'Run Cooling Pass'}
          </button>
        </div>
      </div>

      {/* Physical Storage Split: Fast PostgreSQL Hot vs Cloudinary Cold */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        <div className="p-5 rounded-xl bg-[#111722] border border-[#232D3F] space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-300">
              Fast Hot Storage (PostgreSQL)
            </span>
            <Database className="w-4 h-4 text-emerald-400" />
          </div>
          <div className="text-2xl font-bold font-mono tabular-nums text-slate-100">
            {formatBytes(stats.tierStorage.hotPostgresBytes)}
          </div>
          <div className="text-xs font-mono tabular-nums text-slate-400 pt-2 border-t border-[#232D3F] flex items-center justify-between">
            <span>{stats.tierStorage.hotPostgresFiles} hot files</span>
            <span>Max {stats.hotCacheMaxMb} MB/file</span>
          </div>
        </div>

        <div className="p-5 rounded-xl bg-[#111722] border border-[#232D3F] space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-300">
              Cold Storage (Cloudinary)
            </span>
            <CloudUpload className="w-4 h-4 text-cyan-400" />
          </div>
          <div className="text-2xl font-bold font-mono tabular-nums text-slate-100">
            {formatBytes(stats.tierStorage.coldCloudinaryBytes)}
          </div>
          <div className="text-xs font-mono tabular-nums text-slate-400 pt-2 border-t border-[#232D3F] flex items-center justify-between">
            <span>{stats.tierStorage.coldCloudinaryFiles} offloaded files</span>
            <span>Authenticated</span>
          </div>
        </div>

        <div className="p-5 rounded-xl bg-[#111722] border border-[#232D3F] space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-300">
              Total Vault Footprint
            </span>
            <HardDrive className="w-4 h-4 text-blue-400" />
          </div>
          <div className="text-2xl font-bold font-mono tabular-nums text-slate-100">
            {formatBytes(stats.recordedUsage.totalBytes)}
          </div>
          <div className="text-xs font-mono tabular-nums text-slate-400 pt-2 border-t border-[#232D3F] flex items-center justify-between">
            <span>{stats.recordedUsage.totalFiles} total files</span>
            <span>
              {stats.recordedUsage.imageCount} img · {stats.recordedUsage.codeCount} code ·{' '}
              {stats.recordedUsage.documentCount} doc
            </span>
          </div>
        </div>
      </div>

      {/* Cloudinary Provider Allocation Banner */}
      <div className="p-5 rounded-xl bg-[#111722] border border-[#232D3F] flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="space-y-1.5">
          <div className="flex items-center gap-2 text-xs font-semibold text-slate-200">
            <ShieldCheck className="w-4 h-4 text-emerald-400" />
            <span>{stats.providerQuota.plan}</span>
            {stats.providerQuota.creditsUsedPercent !== null && (
              <span className="font-mono tabular-nums text-slate-400 font-normal">
                · {stats.providerQuota.creditsUsedPercent}% credits used
              </span>
            )}
          </div>
          <p className="text-xs text-slate-400 leading-relaxed max-w-3xl">
            {stats.providerQuota.disclaimer}
          </p>
        </div>
        {stats.providerQuota.available && stats.providerQuota.usedBytes !== null && (
          <div className="text-right font-mono tabular-nums shrink-0">
            <div className="text-xs text-slate-400">Live Cloudinary Used</div>
            <div className="text-lg font-bold text-slate-100">
              {formatBytes(stats.providerQuota.usedBytes)}
            </div>
          </div>
        )}
      </div>

      {/* Cooling Classifications Breakdown */}
      <div>
        <h3 className="text-xs font-semibold text-slate-300 mb-3">
          Cooling Lifecycle Distribution
        </h3>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          {(
            [
              {
                label: 'Hot Tier',
                count: stats.classifications.HOT,
                desc: 'Recently uploaded or actively accessed',
                icon: Flame,
                color: 'text-orange-400',
              },
              {
                label: 'Warm Tier',
                count: stats.classifications.WARM,
                desc: 'Inactive beyond half the cooling threshold',
                icon: Thermometer,
                color: 'text-amber-400',
              },
              {
                label: 'Cold Tier',
                count: stats.classifications.COLD,
                desc: 'Inactive past configured cooling threshold',
                icon: Snowflake,
                color: 'text-cyan-400',
              },
              {
                label: 'Archived',
                count: stats.classifications.ARCHIVED,
                desc: 'Explicitly archived for long-term storage',
                icon: Archive,
                color: 'text-violet-400',
              },
            ] as const
          ).map(({ label, count, desc, icon: Icon, color }) => (
            <div
              key={label}
              className="p-4 rounded-xl bg-[#111722] border border-[#232D3F]"
            >
              <div className={`flex items-center justify-between text-xs font-medium ${color}`}>
                <span>{label}</span>
                <Icon className="w-4 h-4" />
              </div>
              <div className="text-2xl font-bold font-mono tabular-nums text-slate-100 mt-2">
                {count}
              </div>
              <p className="text-xs text-slate-400 mt-1">{desc}</p>
            </div>
          ))}
        </div>
      </div>

      {/* Activity & Largest Files Tables */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        {(
          [
            { title: 'Largest Files', items: stats.largestFiles },
            { title: 'Recently Uploaded', items: stats.recentUploads },
            { title: 'Recently Accessed', items: stats.recentAccessed },
          ] as Array<{ title: string; items: FileItem[] }>
        ).map((group) => (
          <div
            key={group.title}
            className="bg-[#111722] border border-[#232D3F] rounded-xl p-4 space-y-3"
          >
            <h4 className="text-xs font-semibold text-slate-300">{group.title}</h4>
            {group.items.length === 0 ? (
              <p className="text-xs text-slate-500 py-3">No files recorded yet.</p>
            ) : (
              <div className="divide-y divide-[#1E293B]">
                {group.items.map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => openViewer(f)}
                    className="w-full py-2 flex items-center justify-between gap-2 text-xs text-left hover:text-blue-400 transition-colors"
                  >
                    <span className="truncate text-slate-200">{f.name}</span>
                    <span className="font-mono tabular-nums text-slate-400 shrink-0">
                      {formatBytes(f.size)}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
};
