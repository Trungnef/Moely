import React, { useEffect, useMemo, useState } from 'react';
import { ArrowUpRight, Briefcase, Check, FileText, GraduationCap, Layers, Plus, RefreshCw, Trash2, Upload, X } from 'lucide-react';

type ProfileRow = { id: string; name: string; kind: 'company' | 'scholarship' | 'other'; modeId: string | null };

const GENERAL_MODE_ID = 'mode_general_default';

const TEMPLATE_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'general', label: 'General — any meeting' },
  { value: 'looking-for-work', label: 'Job interview (looking for work)' },
  { value: 'scholarship', label: 'Scholarship / academic interview' },
  { value: 'technical-interview', label: 'Technical interview' },
  { value: 'sales', label: 'Sales' },
  { value: 'recruiting', label: 'Recruiting (you interview)' },
  { value: 'team-meet', label: 'Team meeting' },
  { value: 'lecture', label: 'Lecture' },
];
const templateLabel = (t: string) => TEMPLATE_OPTIONS.find(o => o.value === t)?.label.split(' — ')[0] ?? t;

type ModeRow = {
  id: string;
  name: string;
  templateType?: string;
  template_type?: string;
  customContext?: string;
  custom_context?: string;
  isActive?: boolean;
  is_active?: number;
  referenceFileCount?: number;
};

type RefFile = {
  id: string;
  fileName?: string;
  file_name?: string;
};

type ModesSettingsProps = {
  onClose?: () => void;
  isPremium?: boolean;
  isLoaded?: boolean;
  isTrialActive?: boolean;
  onOpenNativelyAPI?: () => void;
  onOpenProfile?: () => void;
  /** Inside the Features panel, which has its own title bar and close button. */
  embedded?: boolean;
};

export default function ModesSettings({ onClose, onOpenProfile, embedded }: ModesSettingsProps) {
  const [modes, setModes] = useState<ModeRow[]>([]);
  const [profiles, setProfiles] = useState<ProfileRow[]>([]);
  const [notice, setNotice] = useState('');
  const [activeId, setActiveId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [refs, setRefs] = useState<RefFile[]>([]);
  const [name, setName] = useState('');
  const [templateType, setTemplateType] = useState('general');
  const [customContext, setCustomContext] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const selectedMode = useMemo(
    () => modes.find((mode) => mode.id === selectedId) || modes[0] || null,
    [modes, selectedId],
  );

  const normalizeMode = (mode: ModeRow) => ({
    ...mode,
    templateType: mode.templateType || mode.template_type || 'general',
    customContext: mode.customContext || mode.custom_context || '',
    isActive: mode.isActive ?? mode.is_active === 1,
  });

  const loadModes = async () => {
    setLoading(true);
    setError('');
    try {
      const [rows, presetRes] = await Promise.all([
        window.electronAPI?.modesGetAll?.(),
        window.electronAPI?.interviewPresetsList?.(),
      ]);
      const normalized = (rows || []).map(normalizeMode);
      setModes(normalized);
      setProfiles((presetRes?.presets || []).map(p => ({ id: p.id, name: p.name, kind: p.kind, modeId: p.modeId })));
      const active = normalized.find((mode) => mode.isActive) || (await window.electronAPI?.modesGetActive?.());
      const nextActiveId = active?.id || null;
      setActiveId(nextActiveId);
      setSelectedId((prev) => prev && normalized.some((mode) => mode.id === prev) ? prev : (nextActiveId || normalized[0]?.id || null));
    } catch (err: any) {
      setError(err?.message || 'Failed to load modes');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadModes();
  }, []);

  useEffect(() => {
    if (!selectedMode) {
      setName('');
      setTemplateType('general');
      setCustomContext('');
      setRefs([]);
      return;
    }
    setName(selectedMode.name || '');
    setTemplateType(selectedMode.templateType || 'general');
    setCustomContext(selectedMode.customContext || '');
    window.electronAPI?.modesGetReferenceFiles?.(selectedMode.id)
      .then((files) => setRefs(files || []))
      .catch(() => setRefs([]));
  }, [selectedMode?.id]);

  const createMode = async () => {
    setSaving(true);
    setError('');
    try {
      const result = await window.electronAPI?.modesCreate?.({ name: 'New Mode', templateType: 'general' });
      if (!result?.success) throw new Error(result?.error || 'Failed to create mode');
      await loadModes();
      if (result.mode?.id) setSelectedId(result.mode.id);
    } catch (err: any) {
      setError(err?.message || 'Failed to create mode');
    } finally {
      setSaving(false);
    }
  };

  const saveMode = async () => {
    if (!selectedMode) return;
    setSaving(true);
    setError('');
    try {
      const result = await window.electronAPI?.modesUpdate?.(selectedMode.id, {
        name: name.trim() || 'Untitled Mode',
        templateType,
        customContext,
      });
      if (!result?.success) throw new Error(result?.error || 'Failed to save mode');
      await loadModes();
    } catch (err: any) {
      setError(err?.message || 'Failed to save mode');
    } finally {
      setSaving(false);
    }
  };

  // Profiles that use a mode: job profiles share General, each scholarship has its own.
  const ownersOf = (modeId: string) => profiles.filter(p => p.modeId === modeId);
  const groupOf = (mode: ModeRow): 'job' | 'scholarship' | 'other' => {
    const owners = ownersOf(mode.id);
    if (owners.some(p => p.kind === 'scholarship')) return 'scholarship';
    if (owners.length > 0 || mode.id === GENERAL_MODE_ID) return 'job';
    return 'other';
  };
  const isBuiltInGeneral = (mode: ModeRow | null) => !!mode && mode.id === GENERAL_MODE_ID;

  const activateMode = async (id: string | null) => {
    const result = await window.electronAPI?.modesSetActive?.(id);
    if (result?.success) {
      setActiveId(id);
      setNotice(result.profile ? `Switched to the "${result.profile.name}" profile (its notes, languages and key terms came along).` : '');
      if (result.profile) setTimeout(() => setNotice(''), 4000);
      await loadModes();
    } else {
      setError(result?.error || 'Failed to activate mode');
    }
  };

  const deleteMode = async () => {
    if (!selectedMode || isBuiltInGeneral(selectedMode)) return;
    const owners = ownersOf(selectedMode.id);
    const scholarshipOwner = owners.find(p => p.kind === 'scholarship');
    // A scholarship profile's mode is deleted together with the profile, so no profile
    // is left pointing at a missing mode.
    if (scholarshipOwner) {
      if (!confirm(`Delete the scholarship profile "${scholarshipOwner.name}" with its instructions and documents?`)) return;
      const res = await window.electronAPI?.interviewPresetsDeleteProfile?.(scholarshipOwner.id);
      if (!res?.success) { setError(res?.error || 'Failed to delete profile'); return; }
      setSelectedId(null);
      await loadModes();
      return;
    }
    if (owners.length > 0) {
      setError(`"${selectedMode.name}" is used by ${owners.map(p => `"${p.name}"`).join(', ')}. Delete or change those profiles in Profile Intelligence first.`);
      return;
    }
    if (!confirm(`Delete "${selectedMode.name}"?`)) return;
    const result = await window.electronAPI?.modesDelete?.(selectedMode.id);
    if (result?.success) {
      setSelectedId(null);
      await loadModes();
    } else {
      setError(result?.error || 'Failed to delete mode');
    }
  };

  const uploadReference = async () => {
    if (!selectedMode) return;
    const result = await window.electronAPI?.modesUploadReferenceFile?.(selectedMode.id);
    if (result?.success) {
      const files = await window.electronAPI?.modesGetReferenceFiles?.(selectedMode.id);
      setRefs(files || []);
      await loadModes();
    } else if (!result?.cancelled) {
      setError(result?.error || 'Failed to upload reference');
    }
  };

  return (
    <div className="h-full w-full bg-bg-main text-text-primary flex flex-col">
      {!embedded && <div className="h-16 shrink-0 border-b border-border-subtle px-5 flex items-center justify-between bg-bg-surface/70">
        <div>
          <h2 className="text-[15px] font-semibold tracking-tight">Modes</h2>
          <p className="text-[11px] text-text-tertiary mt-0.5">How the AI answers: instructions and reference files. Interview profiles pick a mode for you.</p>
        </div>
        <button onClick={onClose} className="w-8 h-8 rounded-lg flex items-center justify-center text-text-tertiary hover:text-text-primary hover:bg-bg-input" aria-label="Close">
          <X size={16} />
        </button>
      </div>}

      <div className="flex min-h-0 flex-1">
        <aside className={`${embedded ? 'w-52' : 'w-64'} shrink-0 border-r border-border-subtle bg-bg-sidebar p-3 flex flex-col gap-2`}>
          <button onClick={createMode} disabled={saving} className="h-9 rounded-lg bg-accent-primary text-white text-xs font-semibold flex items-center justify-center gap-2 disabled:opacity-60">
            <Plus size={14} /> New Mode
          </button>
          <button onClick={() => activateMode(null)} className="h-8 rounded-lg text-xs text-text-secondary hover:text-text-primary hover:bg-bg-input flex items-center justify-center gap-2">
            <X size={13} /> Clear Active
          </button>
          <div className="overflow-y-auto min-h-0 flex-1 pt-2 space-y-3">
            {loading ? (
              <div className="text-xs text-text-tertiary flex items-center gap-2 px-2 py-3"><RefreshCw size={13} className="animate-spin" /> Loading modes</div>
            ) : ([
              { key: 'job', title: 'Job interview', icon: Briefcase },
              { key: 'scholarship', title: 'Scholarship', icon: GraduationCap },
              { key: 'other', title: 'Other modes', icon: Layers },
            ] as const).map(group => {
              const items = modes.filter(m => groupOf(m) === group.key);
              if (items.length === 0) return null;
              const GroupIcon = group.icon;
              return (
                <div key={group.key} className="space-y-1">
                  <div className="flex items-center gap-1.5 px-2 text-[10px] uppercase tracking-wide font-semibold text-text-tertiary">
                    <GroupIcon size={11} /> {group.title}
                  </div>
                  {items.map((mode) => {
                    const owners = ownersOf(mode.id);
                    return (
                      <button
                        key={mode.id}
                        onClick={() => setSelectedId(mode.id)}
                        className={`w-full text-left rounded-lg px-3 py-2 border transition-colors ${selectedMode?.id === mode.id ? 'bg-bg-item-active border-border-muted' : 'border-transparent hover:bg-bg-input'}`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold truncate">{mode.name}</span>
                          {activeId === mode.id && <Check size={13} className="text-emerald-400 shrink-0" />}
                        </div>
                        <div className="text-[10px] text-text-tertiary mt-1 truncate">
                          {owners.length > 0 ? `Profile: ${owners.map(p => p.name).join(', ')}` : templateLabel(mode.templateType || 'general')} · {mode.referenceFileCount || 0} files
                        </div>
                      </button>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </aside>

        <main className="flex-1 min-w-0 overflow-y-auto p-5">
          {error && <div className="mb-3 rounded-lg border border-red-500/20 bg-red-500/10 px-3 py-2 text-xs text-red-400">{error}</div>}
          {notice && <div className="mb-3 rounded-lg border border-emerald-500/20 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-400">{notice}</div>}
          {!selectedMode ? (
            <div className="h-full flex items-center justify-center text-sm text-text-tertiary">Create or select a mode.</div>
          ) : (
            <div className="max-w-2xl space-y-4">
              {(() => {
                const owners = ownersOf(selectedMode.id);
                if (owners.length === 0) return null;
                const scholarship = owners.some(p => p.kind === 'scholarship');
                return (
                  <div className="rounded-lg border border-accent-primary/25 bg-accent-primary/5 px-4 py-3 flex items-start justify-between gap-3">
                    <div className="text-xs leading-relaxed">
                      <div className="font-semibold text-text-primary flex items-center gap-1.5">
                        {scholarship ? <GraduationCap size={13} /> : <Briefcase size={13} />}
                        Used by {owners.length === 1 ? 'the profile' : 'the profiles'} {owners.map(p => `"${p.name}"`).join(', ')}
                      </div>
                      <div className="text-text-secondary mt-0.5">
                        {scholarship
                          ? 'Instructions and files here are that scholarship profile’s. Using this mode switches the whole profile.'
                          : 'Job profiles answer with this mode plus the CV & JD in Profile Intelligence. Using it switches to your job profile.'}
                      </div>
                    </div>
                    {onOpenProfile && (
                      <button onClick={onOpenProfile} className="shrink-0 h-8 px-3 rounded-lg border border-border-subtle text-text-secondary hover:text-text-primary hover:bg-bg-main text-xs font-medium flex items-center gap-1">
                        Manage profile <ArrowUpRight size={12} />
                      </button>
                    )}
                  </div>
                );
              })()}
              <div className="rounded-lg border border-border-subtle bg-bg-input p-4 space-y-3">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <label className="space-y-1.5">
                    <span className="text-[10px] uppercase tracking-wide text-text-tertiary font-semibold">Name</span>
                    <input value={name} onChange={(e) => setName(e.target.value)} className="w-full rounded-lg border border-border-subtle bg-bg-main px-3 py-2 text-xs outline-none focus:border-accent-primary/60" />
                  </label>
                  <label className="space-y-1.5">
                    <span className="text-[10px] uppercase tracking-wide text-text-tertiary font-semibold">Template</span>
                    <select value={templateType} onChange={(e) => setTemplateType(e.target.value)} className="w-full rounded-lg border border-border-subtle bg-bg-main px-3 py-2 text-xs outline-none focus:border-accent-primary/60">
                      {TEMPLATE_OPTIONS.map((t) => (
                        <option key={t.value} value={t.value}>{t.label}</option>
                      ))}
                    </select>
                  </label>
                </div>
                <label className="space-y-1.5 block">
                  <span className="text-[10px] uppercase tracking-wide text-text-tertiary font-semibold">Instructions (custom context, highest priority)</span>
                  <textarea value={customContext} onChange={(e) => setCustomContext(e.target.value)} rows={7} className="w-full rounded-lg border border-border-subtle bg-bg-main px-3 py-2 text-xs leading-relaxed outline-none resize-none focus:border-accent-primary/60" />
                </label>
                <div className="flex items-center gap-2 justify-end">
                  {!isBuiltInGeneral(selectedMode) && (
                    <button onClick={deleteMode} className="h-8 px-3 rounded-lg border border-red-500/20 text-red-400 hover:bg-red-500/10 text-xs font-medium flex items-center gap-1.5">
                      <Trash2 size={13} /> Delete
                    </button>
                  )}
                  <button
                    onClick={() => activateMode(selectedMode.id)}
                    disabled={activeId === selectedMode.id}
                    className="h-8 px-3 rounded-lg border border-border-subtle text-text-secondary hover:text-text-primary hover:bg-bg-main text-xs font-medium disabled:opacity-50 disabled:cursor-default"
                  >
                    {activeId === selectedMode.id ? 'In use' : ownersOf(selectedMode.id).length > 0 ? 'Use profile' : 'Set Active'}
                  </button>
                  <button onClick={saveMode} disabled={saving} className="h-8 px-3 rounded-lg bg-accent-primary text-white text-xs font-semibold disabled:opacity-60">
                    {saving ? 'Saving...' : 'Save'}
                  </button>
                </div>
              </div>

              <div className="rounded-lg border border-border-subtle bg-bg-input p-4">
                <div className="flex items-center justify-between mb-3">
                  <div>
                    <h3 className="text-xs font-semibold">Reference Files</h3>
                    <p className="text-[10px] text-text-tertiary mt-0.5">Attached documents are injected into this mode's AI context.</p>
                  </div>
                  <button onClick={uploadReference} className="h-8 px-3 rounded-lg border border-border-subtle hover:bg-bg-main text-xs font-medium flex items-center gap-1.5">
                    <Upload size={13} /> Upload
                  </button>
                </div>
                <div className="space-y-2">
                  {refs.length === 0 ? (
                    <div className="text-xs text-text-tertiary py-3">No reference files yet.</div>
                  ) : refs.map((file) => (
                    <div key={file.id} className="flex items-center justify-between rounded-lg bg-bg-main border border-border-subtle px-3 py-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <FileText size={14} className="text-text-tertiary shrink-0" />
                        <span className="text-xs truncate">{file.fileName || file.file_name || 'Reference file'}</span>
                      </div>
                      <button
                        onClick={async () => {
                          await window.electronAPI?.modesDeleteReferenceFile?.(file.id);
                          if (selectedMode) setRefs((await window.electronAPI?.modesGetReferenceFiles?.(selectedMode.id)) || []);
                          await loadModes();
                        }}
                        className="w-7 h-7 rounded-md flex items-center justify-center text-text-tertiary hover:text-red-400 hover:bg-red-500/10"
                        aria-label="Delete reference file"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
