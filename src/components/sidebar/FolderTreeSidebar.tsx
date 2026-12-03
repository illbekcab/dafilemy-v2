import React, { useState, useMemo } from 'react';
import {
  Folder as FolderIcon,
  FolderOpen,
  ChevronRight,
  ChevronDown,
  Plus,
  HardDrive,
  BarChart3,
  Settings,
  Trash2,
  Edit3,
  CornerDownRight,
  Flame,
  Thermometer,
  Snowflake,
  Archive,
  Layers,
} from 'lucide-react';
import type { FolderItem, CoolingTier } from '../../shared/types';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';

interface FolderTreeSidebarProps {
  folders: FolderItem[];
  onCreateFolder: (name: string, parentId: string | null) => Promise<void>;
  onRenameFolder: (id: string, name: string) => Promise<void>;
  onDeleteFolder: (id: string, name: string) => void;
  onMoveFolder: (id: string, targetParentId: string | null) => Promise<void>;
}

interface TreeNode extends FolderItem {
  childrenNodes: TreeNode[];
}

export const FolderTreeSidebar: React.FC<FolderTreeSidebarProps> = ({
  folders,
  onCreateFolder,
  onRenameFolder,
  onDeleteFolder,
  onMoveFolder,
}) => {
  const {
    currentFolderId,
    setCurrentFolderId,
    activeTab,
    setActiveTab,
    activeTierFilter,
    setActiveTierFilter,
  } = useWorkspaceStore();

  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [creatingParentId, setCreatingParentId] = useState<string | null | undefined>(
    undefined
  );
  const [newFolderName, setNewFolderName] = useState('');
  const [editingFolderId, setEditingFolderId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');
  const [movingFolder, setMovingFolder] = useState<FolderItem | null>(null);

  const tree = useMemo(() => {
    const map = new Map<string, TreeNode>();
    folders.forEach((f) => map.set(f.id, { ...f, childrenNodes: [] }));
    const roots: TreeNode[] = [];

    map.forEach((node) => {
      if (node.parentId && map.has(node.parentId)) {
        map.get(node.parentId)!.childrenNodes.push(node);
      } else {
        roots.push(node);
      }
    });
    return roots;
  }, [folders]);

  const toggleExpand = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newFolderName.trim() || creatingParentId === undefined) return;
    await onCreateFolder(newFolderName.trim(), creatingParentId);
    if (creatingParentId) {
      setExpandedIds((prev) => new Set(prev).add(creatingParentId));
    }
    setNewFolderName('');
    setCreatingParentId(undefined);
  };

  const handleRenameSubmit = async (e: React.FormEvent, id: string) => {
    e.preventDefault();
    if (!editingName.trim()) return;
    await onRenameFolder(id, editingName.trim());
    setEditingFolderId(null);
  };

  const renderNode = (node: TreeNode, depth = 0) => {
    const isExpanded = expandedIds.has(node.id);
    const isSelected = currentFolderId === node.id && activeTab === 'explorer';

    return (
      <div key={node.id}>
        <div
          onClick={() => {
            setCurrentFolderId(node.id);
            setActiveTierFilter('ALL');
          }}
          style={{ paddingLeft: `${depth * 14 + 10}px` }}
          className={`group flex items-center justify-between pr-2 py-1.5 text-xs cursor-pointer rounded-md mx-2 select-none transition-colors ${
            isSelected
              ? 'bg-blue-600/15 text-blue-300 font-medium'
              : 'text-slate-300 hover:bg-[#171F2E]'
          }`}
        >
          <div className="flex items-center gap-1.5 min-w-0 flex-1">
            <button
              type="button"
              onClick={(e) => toggleExpand(node.id, e)}
              className="p-0.5 hover:bg-[#232D3F] rounded text-slate-500"
              aria-label={isExpanded ? 'Collapse folder' : 'Expand folder'}
            >
              {node.childrenNodes.length > 0 ? (
                isExpanded ? (
                  <ChevronDown className="w-3.5 h-3.5" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5" />
                )
              ) : (
                <span className="w-3.5 h-3.5 inline-block" />
              )}
            </button>
            {isExpanded || isSelected ? (
              <FolderOpen className="w-4 h-4 text-blue-400 shrink-0" />
            ) : (
              <FolderIcon className="w-4 h-4 text-blue-400/75 shrink-0" />
            )}

            {editingFolderId === node.id ? (
              <form
                onSubmit={(e) => handleRenameSubmit(e, node.id)}
                onClick={(e) => e.stopPropagation()}
                className="flex-1"
              >
                <input
                  autoFocus
                  value={editingName}
                  onChange={(e) => setEditingName(e.target.value)}
                  onBlur={() => setEditingFolderId(null)}
                  className="w-full bg-[#0B0F17] border border-blue-500 rounded px-1.5 py-0.5 text-xs text-white focus:outline-none"
                />
              </form>
            ) : (
              <span className="truncate">{node.name}</span>
            )}
          </div>

          <div
            onClick={(e) => e.stopPropagation()}
            className="hidden group-hover:flex items-center gap-0.5 shrink-0"
          >
            <button
              type="button"
              onClick={() => {
                setCreatingParentId(node.id);
                setNewFolderName('');
                setExpandedIds((prev) => new Set(prev).add(node.id));
              }}
              title="New Subfolder"
              className="p-1 hover:bg-[#232D3F] rounded text-slate-400 hover:text-white"
            >
              <Plus className="w-3 h-3" />
            </button>
            <button
              type="button"
              onClick={() => {
                setEditingFolderId(node.id);
                setEditingName(node.name);
              }}
              title="Rename Folder"
              className="p-1 hover:bg-[#232D3F] rounded text-slate-400 hover:text-white"
            >
              <Edit3 className="w-3 h-3" />
            </button>
            <button
              type="button"
              onClick={() => setMovingFolder(node)}
              title="Move Folder"
              className="p-1 hover:bg-[#232D3F] rounded text-slate-400 hover:text-white"
            >
              <CornerDownRight className="w-3 h-3" />
            </button>
            <button
              type="button"
              onClick={() => onDeleteFolder(node.id, node.name)}
              title="Delete Folder"
              className="p-1 hover:bg-red-500/20 rounded text-slate-400 hover:text-red-400"
            >
              <Trash2 className="w-3 h-3" />
            </button>
          </div>
        </div>

        {creatingParentId === node.id && (
          <form
            onSubmit={handleCreateSubmit}
            style={{ paddingLeft: `${(depth + 1) * 14 + 24}px` }}
            className="pr-3 py-1"
          >
            <input
              autoFocus
              placeholder="Subfolder name..."
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}
              onBlur={() => setCreatingParentId(undefined)}
              className="w-full bg-[#0B0F17] border border-blue-500 rounded px-2 py-1 text-xs focus:outline-none"
            />
          </form>
        )}

        {isExpanded && node.childrenNodes.map((child) => renderNode(child, depth + 1))}
      </div>
    );
  };

  return (
    <aside className="w-64 bg-[#111722] border-r border-[#232D3F] flex flex-col h-full select-none shrink-0">
      {/* Brand Header */}
      <div className="h-14 px-4 border-b border-[#232D3F] flex items-center">
        <span className="text-base font-bold tracking-tight text-slate-100 whitespace-nowrap shrink-0">
          Dafilemy
        </span>
      </div>

      {/* Main Navigation */}
      <nav className="p-2.5 border-b border-[#232D3F] space-y-0.5 text-xs">
        <button
          onClick={() => {
            setCurrentFolderId('all');
            setActiveTierFilter('ALL');
          }}
          className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-md transition-colors whitespace-nowrap ${
            activeTab === 'explorer' && currentFolderId === 'all' && activeTierFilter === 'ALL'
              ? 'bg-blue-600/15 text-blue-300 font-medium'
              : 'text-slate-300 hover:bg-[#171F2E]'
          }`}
        >
          <Layers className="w-4 h-4 text-blue-400 shrink-0" />
          <span>All Files</span>
        </button>

        <button
          onClick={() => {
            setCurrentFolderId(null);
            setActiveTierFilter('ALL');
          }}
          className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-md transition-colors whitespace-nowrap ${
            activeTab === 'explorer' && currentFolderId === null && activeTierFilter === 'ALL'
              ? 'bg-blue-600/15 text-blue-300 font-medium'
              : 'text-slate-300 hover:bg-[#171F2E]'
          }`}
        >
          <HardDrive className="w-4 h-4 text-slate-400 shrink-0" />
          <span>Root Directory</span>
        </button>

        <button
          onClick={() => setActiveTab('analytics')}
          className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-md transition-colors whitespace-nowrap ${
            activeTab === 'analytics'
              ? 'bg-blue-600/15 text-blue-300 font-medium'
              : 'text-slate-300 hover:bg-[#171F2E]'
          }`}
        >
          <BarChart3 className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>Storage Analytics</span>
        </button>

        <button
          onClick={() => setActiveTab('settings')}
          className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-md transition-colors whitespace-nowrap ${
            activeTab === 'settings'
              ? 'bg-blue-600/15 text-blue-300 font-medium'
              : 'text-slate-300 hover:bg-[#171F2E]'
          }`}
        >
          <Settings className="w-4 h-4 text-slate-400 shrink-0" />
          <span>Settings</span>
        </button>
      </nav>

      {/* Explorer Folder Tree */}
      <div className="flex items-center justify-between px-4 pt-4 pb-2">
        <span className="text-xs font-medium text-slate-400">Folders</span>
        <button
          onClick={() => {
            setCreatingParentId(null);
            setNewFolderName('');
          }}
          className="p-1 rounded hover:bg-[#171F2E] text-slate-400 hover:text-white transition-colors"
          title="New Root Folder"
        >
          <Plus className="w-3.5 h-3.5" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto space-y-0.5 pb-4">
        {creatingParentId === null && (
          <form onSubmit={handleCreateSubmit} className="px-3 py-1">
            <input
              autoFocus
              placeholder="New folder name..."
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}
              onBlur={() => setCreatingParentId(undefined)}
              className="w-full bg-[#0B0F17] border border-blue-500 rounded px-2.5 py-1.5 text-xs focus:outline-none"
            />
          </form>
        )}

        {tree.length === 0 && creatingParentId === undefined ? (
          <p className="px-4 py-3 text-xs text-slate-500">
            No folders yet. Click + to create one.
          </p>
        ) : (
          tree.map((node) => renderNode(node))
        )}
      </div>

      {/* Cooling Storage Filter Controls */}
      <div className="p-3.5 border-t border-[#232D3F]">
        <div className="text-xs font-medium text-slate-400 mb-2.5">Cooling Tiers</div>
        <div className="grid grid-cols-2 gap-1.5 text-xs">
          {(
            [
              { tier: 'HOT', label: 'Hot', icon: Flame, color: 'text-orange-400' },
              { tier: 'WARM', label: 'Warm', icon: Thermometer, color: 'text-amber-400' },
              { tier: 'COLD', label: 'Cold', icon: Snowflake, color: 'text-cyan-400' },
              { tier: 'ARCHIVED', label: 'Archived', icon: Archive, color: 'text-violet-400' },
            ] as const
          ).map(({ tier, label, icon: Icon, color }) => (
            <button
              key={tier}
              onClick={() => {
                setActiveTab('explorer');
                setCurrentFolderId('all');
                setActiveTierFilter(activeTierFilter === tier ? 'ALL' : (tier as CoolingTier));
              }}
              className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border text-left transition-colors whitespace-nowrap ${
                activeTierFilter === tier
                  ? 'bg-blue-600/15 border-blue-500/60 text-white font-medium'
                  : 'bg-[#0B0F17] border-[#232D3F] text-slate-400 hover:text-slate-200'
              }`}
            >
              <Icon className={`w-3.5 h-3.5 shrink-0 ${color}`} />
              <span>{label}</span>
            </button>
          ))}
        </div>
      </div>

      {/* Move Folder Modal */}
      {movingFolder && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
          <div className="bg-[#111722] border border-[#232D3F] rounded-xl max-w-sm w-full p-5 space-y-4 shadow-2xl">
            <div>
              <h4 className="text-sm font-semibold text-slate-100">
                Move Folder "{movingFolder.name}"
              </h4>
              <p className="text-xs text-slate-400 mt-1">
                Choose a destination parent folder. Circular moves are blocked automatically.
              </p>
            </div>
            <div className="max-h-56 overflow-y-auto divide-y divide-[#1E293B] border border-[#232D3F] rounded-lg bg-[#0B0F17]">
              <button
                onClick={async () => {
                  await onMoveFolder(movingFolder.id, null);
                  setMovingFolder(null);
                }}
                className="w-full text-left px-3 py-2 text-xs hover:bg-[#171F2E] text-blue-400 font-mono transition-colors"
              >
                / (Root Directory)
              </button>
              {folders
                .filter((f) => f.id !== movingFolder.id)
                .map((f) => (
                  <button
                    key={f.id}
                    onClick={async () => {
                      await onMoveFolder(movingFolder.id, f.id);
                      setMovingFolder(null);
                    }}
                    className="w-full text-left px-3 py-2 text-xs hover:bg-[#171F2E] text-slate-200 truncate flex items-center gap-2 transition-colors"
                  >
                    <FolderIcon className="w-3.5 h-3.5 text-blue-400/80 shrink-0" />
                    <span className="truncate">{f.name}</span>
                  </button>
                ))}
            </div>
            <div className="flex justify-end">
              <button
                onClick={() => setMovingFolder(null)}
                className="px-3.5 py-1.5 rounded-md bg-[#171F2E] hover:bg-[#232D3F] text-xs font-medium text-slate-300 transition-colors"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </aside>
  );
};
