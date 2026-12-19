import { useCallback, useEffect, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import { ArrowLeft, Briefcase, GraduationCap, Loader2, Pencil, Trash2, UserSearch, X } from 'lucide-react';
import {
    InterviewProfilesPanel, LanguageFields, ReferenceDocuments, categoryOf,
    field, fieldLabel, iconButton, primary, secondary,
    type Category, type Mode, type Profile, type ProfileFields,
} from './settings/InterviewProfilesPanel';
import { JobProfileMaterials } from './settings/JobProfileMaterials';

type Creating = { kind: Category; name: string; from: string };
type Snapshot = { profiles: Profile[]; modes: Mode[]; activeId: string | null };

const GENERAL = 'mode_general_default';
const CURRENT_JOB = '__current__';

function fieldsFor(p: Profile, mode?: Mode): ProfileFields {
    return {
        name: p.name, customNotes: p.customNotes, customContext: mode?.customContext ?? '',
        sttLanguage: p.sttLanguage, sttLanguageInterviewer: p.sttLanguageInterviewer,
        aiResponseLanguage: p.aiResponseLanguage, keyterms: p.sttKeyterms.join(', '),
    };
}

export function ProfileIntelligenceSettings({ onClose, initialProfileId }: { onClose: () => void; initialProfileId?: string }) {
    const api = window.electronAPI;
    const [data, setData] = useState<Snapshot | null>(null);
    const [editId, setEditId] = useState<string | null>(initialProfileId ?? null);
    const [changes, setChanges] = useState<Partial<ProfileFields>>({});
    const [creating, setCreating] = useState<Creating | null>(null);
    const [renaming, setRenaming] = useState(false);
    const [busy, setBusy] = useState<string | null>(null);
    const [changingFiles, setChangingFiles] = useState(false);
    const [error, setError] = useState('');
    const generation = useRef(0);
    const dialog = useRef<HTMLDivElement>(null);
    const applying = useRef(false);
    const locked = busy !== null || changingFiles;

    const reload = useCallback(async () => {
        const request = ++generation.current;
        try {
            const [list, modes] = await Promise.all([api.interviewPresetsList(), api.modesGetAll()]);
            if (request === generation.current) {
                setData({ profiles: list.presets, activeId: list.activeId, modes });
            }
        } catch {
            if (request === generation.current) setError('Could not load profiles. Try reloading.');
        }
    }, [api]);

    useEffect(() => {
        const previous = document.activeElement;
        dialog.current?.focus({ preventScroll: true });
        void reload();
        const off = api.onInterviewPresetApplied(() => {
            if (!applying.current) void reload();
        });
        return () => {
            generation.current++;
            off();
            if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
        };
    }, [api, reload]);

    const profiles = data?.profiles ?? [];
    const modes = data?.modes ?? [];
    const generalId = modes.find(m => m.id === GENERAL)?.id ?? modes.find(m => m.templateType === 'general')?.id ?? GENERAL;
    const ownsMode = (p: Profile) => p.kind === 'scholarship' || (!!p.modeId && p.modeId !== generalId);
    const active = profiles.find(p => p.id === data?.activeId);
    const profile = profiles.find(p => p.id === editId) ?? active;
    const editingInactive = !!profile && profile.id !== active?.id;
    const mode = profile && ownsMode(profile) ? modes.find(m => m.id === profile.modeId) : undefined;
    const scholarship = profile?.kind === 'scholarship';
    const initial = profile ? fieldsFor(profile, mode) : null;
    const values = initial && { ...initial, ...changes };
    const dirty = creating ? !!creating.name.trim() : !!initial && (Object.keys(changes) as (keyof ProfileFields)[]).some(k => initial[k] !== changes[k]);
    // Switching or deleting can remove the focused control while the dialog stays open.
    useEffect(() => {
        if (document.activeElement === document.body) dialog.current?.focus({ preventScroll: true });
    }, [profile?.id, creating?.kind, locked, dirty, renaming]);

    const canLeave = () => !locked && (!dirty || confirm('Discard unsaved profile changes?'));
    const close = () => { if (canLeave()) onClose(); };
    const reset = () => {
        setChanges({});
        setCreating(null);
        setRenaming(false);
        setEditId(null);
        setError('');
    };

    const run = async (action: string, task: () => Promise<void>) => {
        if (locked) return;
        setBusy(action);
        setError('');
        try { await task(); }
        catch (err) { setError(err instanceof Error ? err.message : 'Could not update the profile.'); }
        finally { setBusy(null); }
    };

    const applyPreset = async (id: string) => {
        applying.current = true;
        try { return await api.interviewPresetsApply(id); }
        finally { applying.current = false; }
    };
    const activate = async (id: string) => {
        const result = await applyPreset(id);
        if (!result.success) throw new Error(result.error || 'Could not switch profiles.');
        reset();
        await reload();
    };

    function select(p: Profile) {
        if (!creating && profile?.id === p.id && !editingInactive && !error) return;
        if (!canLeave()) return;
        if (p.id === active?.id && !error) reset();
        else void run(p.id, () => activate(p.id));
    }

    function startEditing(p: Profile) {
        if (!canLeave()) return;
        reset();
        setEditId(p.id);
    }

    function startNew(kind: Category) {
        if (!canLeave()) return;
        reset();
        setCreating({ kind, name: '', from: '' });
    }

    function validateName(input: string, id?: string) {
        const name = input.trim();
        if (!name) throw new Error('Give the profile a name.');
        if (profiles.some(p => p.id !== id && p.name.toLowerCase() === name.toLowerCase())) {
            throw new Error('A profile with this name already exists.');
        }
        return name;
    }

    async function createProfile() {
        if (!creating) return;
        const name = validateName(creating.name);
        const { kind, from } = creating;
        let created;
        if (kind === 'scholarship') {
            created = await api.interviewPresetsCreateScholarship(name, from || null);
        } else {
            const source = profiles.find(p => p.id === from);
            const current = await api.interviewPresetsCapture();
            const settings = {
                name, sttLanguage: source?.sttLanguage ?? current.sttLanguage,
                sttLanguageInterviewer: source?.sttLanguageInterviewer ?? current.sttLanguageInterviewer,
                aiResponseLanguage: source?.aiResponseLanguage ?? current.aiResponseLanguage,
                customNotes: source?.customNotes ?? '', sttKeyterms: source?.sttKeyterms ?? [],
            };
            // Legacy job documents without a preset can be adopted on first activation.
            created = from === CURRENT_JOB
                ? await api.interviewPresetsSave({ ...settings, kind: 'company', modeId: generalId, useProfile: current.useProfile, customNotes: current.customNotes, sttKeyterms: current.sttKeyterms })
                : await api.interviewPresetsCreateJob(settings, from || null);
        }
        if (!created.success || !created.preset) throw new Error(created.error || 'Could not create profile.');
        reset();
        try { await activate(created.preset.id); }
        catch {
            await reload();
            throw new Error('Profile created. Select it to try switching again.');
        }
    }

    async function save() {
        if (!profile || !values) return;
        const name = validateName(values.name, profile.id);
        const terms = [...new Set(values.keyterms.split(/[,\n]/).map(s => s.trim()).filter(Boolean))];
        if (terms.length > 100) throw new Error('Use at most 100 recognition terms.');
        if (mode) {
            const rename = scholarship && mode.name === profile.name && name !== profile.name;
            if (rename || values.customContext !== mode.customContext) {
                const updated = await api.modesUpdate(mode.id, {
                    ...(rename ? { name } : {}), customContext: values.customContext,
                });
                if (!updated.success) throw new Error(updated.error || 'Could not save instructions.');
            }
        }
        // Merge only the edited fields. Live document changes and Profile Mode belong to the stored preset.
        const saved = await api.interviewPresetsSave({
            id: profile.id, name, customNotes: values.customNotes,
            sttLanguage: values.sttLanguage, sttLanguageInterviewer: values.sttLanguageInterviewer,
            aiResponseLanguage: values.aiResponseLanguage, sttKeyterms: terms,
        });
        if (!saved.success) throw new Error(saved.error || 'Could not save profile.');
        setChanges({});
        setRenaming(false);
        if (!editingInactive) {
            setEditId(null);
            const applied = await applyPreset(profile.id);
            if (!applied.success) {
                await reload();
                throw new Error('Profile saved. Select it again to retry applying the changes.');
            }
        }
        await reload();
    }

    function remove() {
        if (!profile) return;
        const detail = scholarship ? 'Its own instructions and documents will also be removed.' : 'Its saved job documents and notes will be removed.';
        if (!confirm('Delete “' + profile.name + '”? ' + detail)) return;
        void run('delete', async () => {
            const result = await api.interviewPresetsDeleteProfile(profile.id);
            if (!result.success) throw new Error(result.error || 'Could not delete profile.');
            reset();
            await reload();
        });
    }

    const sources = profiles.filter(p => creating && categoryOf(p) === creating.kind && (creating.kind === 'scholarship' || !ownsMode(p)));
    const category = creating?.kind ?? (profile && categoryOf(profile));
    const CategoryIcon = category === 'scholarship' ? GraduationCap : Briefcase;
    const showJobFiles = profile && !scholarship && !editingInactive && (!ownsMode(profile) || profile.useProfile);
    const update = (patch: Partial<ProfileFields>) => {
        if (profile) setEditId(profile.id);
        setChanges(prev => ({ ...prev, ...patch }));
    };

    return (
        <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.15 }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm"
            onClick={e => { if (e.target === e.currentTarget) close(); }}
            onKeyDown={e => {
                if (e.key === 'Escape') {
                    e.stopPropagation();
                    if (creating || editingInactive || dirty || renaming) { if (canLeave()) reset(); }
                    else close();
                }
            }}>
            <motion.div ref={dialog} role="dialog" aria-modal="true" aria-labelledby="profile-heading" tabIndex={-1}
                initial={{ opacity: 0, scale: 0.98 }} animate={{ opacity: 1, scale: 1 }} transition={{ duration: 0.16 }}
                className="w-[820px] h-[600px] max-w-[95vw] max-h-[90vh] flex flex-col rounded-2xl overflow-hidden border border-border-muted shadow-2xl bg-bg-main text-text-primary focus:outline-none">
                <header className="shrink-0 flex items-center justify-between px-5 h-14 border-b border-border-subtle">
                    <h2 id="profile-heading" className="flex items-center gap-2.5 text-[15px] font-semibold tracking-tight">
                        <UserSearch size={18} /> Profile Intelligence
                    </h2>
                    <button onClick={close} disabled={locked} className={iconButton} aria-label="Close profiles"><X size={17} /></button>
                </header>
                <div className="flex min-h-0 flex-1">
                    {data && (profiles.length > 0 || creating) && <InterviewProfilesPanel
                        profiles={profiles} activeId={data.activeId} editingId={creating ? null : profile?.id ?? null}
                        disabled={locked} switching={busy} onApply={select} onEdit={startEditing} onCreate={startNew}
                    />}
                    <main className="flex-1 flex flex-col min-w-0 min-h-0">
                        {error && <div role="alert" className="flex items-center justify-between gap-2 bg-red-500/10 mx-5 mt-4 px-3 py-2 rounded-lg text-xs text-text-primary">
                            {error}
                            {!data ? <button className={secondary} onClick={() => { setError(''); void reload(); }}>Reload</button>
                                : <button className={iconButton} onClick={() => setError('')} aria-label="Dismiss error"><X size={14} /></button>}
                        </div>}
                        {!data && !error && <p className="m-auto text-sm text-text-secondary" role="status">Loading profiles…</p>}
                        <div key={creating ? 'new-' + creating.kind : profile?.id ?? 'empty'} className="overflow-y-auto flex-1 min-h-0 p-5 space-y-4">
                            {creating ? (
                                <form className="space-y-4" onSubmit={e => { e.preventDefault(); void run('create', createProfile); }}>
                                    <h3 className="flex gap-2 items-center text-base font-semibold"><CategoryIcon size={17} /> New {creating.kind} profile</h3>
                                    <label className="block">
                                        <span className={fieldLabel}>Profile name</span>
                                        <input autoFocus maxLength={80} value={creating.name} className={field} disabled={locked}
                                            placeholder={creating.kind === 'job' ? 'Company or role' : 'Scholarship or university'}
                                            onChange={e => setCreating({ ...creating, name: e.target.value })} />
                                    </label>
                                    {(sources.length > 0 || (creating.kind === 'job' && !active)) && (
                                        <label className="block">
                                            <span className={fieldLabel}>Start from</span>
                                            <select value={creating.from} className={field} disabled={locked} onChange={e => setCreating({ ...creating, from: e.target.value })}>
                                                <option value="">Blank profile</option>
                                                {creating.kind === 'job' && !active && <option value={CURRENT_JOB}>Current job documents and notes</option>}
                                                {sources.map(p => <option key={p.id} value={p.id}>Copy of {p.name}</option>)}
                                            </select>
                                        </label>
                                    )}
                                    <div className="flex justify-end gap-2">
                                        <button type="button" className={secondary} disabled={locked} onClick={reset}>Cancel</button>
                                        <button className={primary} disabled={locked || !creating.name.trim()}>Create &amp; use</button>
                                    </div>
                                </form>
                            ) : profile && values ? (
                                <>
                                    <div className="flex items-center gap-2">
                                        {editingInactive && <button aria-label="Back to active profile" className={iconButton} disabled={locked} onClick={() => { if (canLeave()) reset(); }}><ArrowLeft size={16} /></button>}
                                        {renaming ? (
                                            <input className={field} autoFocus maxLength={80} aria-label="Profile name" value={values.name} disabled={locked}
                                                onChange={e => update({ name: e.target.value })} onKeyDown={e => { if (e.key === 'Enter') setRenaming(false); }} />
                                        ) : (
                                            <h3 className="text-[17px] font-semibold tracking-tight truncate min-w-0" title={values.name}>{values.name || 'Untitled'}</h3>
                                        )}
                                        <button disabled={locked} aria-label="Rename profile" title="Rename profile" className={iconButton} onClick={() => setRenaming(!renaming)}><Pencil size={14} /></button>
                                        <div className="ml-auto flex items-center shrink-0 gap-2">
                                            {editingInactive && <button className={primary} disabled={locked || dirty} onClick={() => select(profile)}>Use profile</button>}
                                            <button disabled={locked} title="Delete profile" aria-label="Delete profile" className={iconButton + ' hover:text-red-500'} onClick={remove}><Trash2 size={15} /></button>
                                        </div>
                                    </div>
                                    {editingInactive && !ownsMode(profile) && <p className="text-xs text-text-secondary">Switch to this profile to manage its CV and job description.</p>}
                                    {ownsMode(profile) && !mode && <p role="alert" className="text-xs text-red-500">The linked mode is missing. Check Features → Modes.</p>}
                                    <fieldset className="min-w-0 space-y-4" disabled={busy !== null}>
                                        {mode && <ReferenceDocuments key={mode.id} modeId={mode.id} scholarship={scholarship} onBusyChange={setChangingFiles} />}
                                        {showJobFiles && <JobProfileMaterials onBusyChange={setChangingFiles} onChanged={reload} />}
                                        {mode && (
                                            <label className="block">
                                                <span className="block text-[13px] font-semibold mb-2">Answer instructions</span>
                                                <textarea rows={3} className={field + ' block leading-relaxed resize-y focus:min-h-40'} placeholder="Describe the audience, tone and answer length."
                                                    value={values.customContext} onChange={e => update({ customContext: e.target.value })} />
                                            </label>
                                        )}
                                        <label className="block">
                                            <span className="block text-[13px] font-semibold mb-2">Notes for the AI</span>
                                            <textarea rows={2} maxLength={4000} className={field + ' block resize-y'} value={values.customNotes}
                                                onChange={e => update({ customNotes: e.target.value })} placeholder={scholarship ? 'Panel members, research focus or key facts' : 'Role, interview format or points to highlight'} />
                                        </label>
                                        <LanguageFields values={values} onChange={update} />
                                    </fieldset>
                                </>
                            ) : data && (
                                <div className="space-y-4">
                                    <h3 className="text-base font-semibold">{profiles.length ? 'No profile in use' : 'Create your first profile'}</h3>
                                    {profiles.length === 0 && <div className="flex items-center gap-2 flex-wrap">
                                        <button className={secondary} disabled={locked} onClick={() => startNew('job')}><Briefcase size={14} /> New job</button>
                                        <button className={secondary} disabled={locked} onClick={() => startNew('scholarship')}><GraduationCap size={14} /> New scholarship</button>
                                    </div>}
                                    <details className="border-t border-border-subtle pt-4">
                                        <summary className="text-xs font-medium text-text-secondary cursor-pointer mb-3">Job documents and notes without a profile</summary>
                                        <JobProfileMaterials showGlobalNotes onBusyChange={setChangingFiles} onChanged={reload} />
                                    </details>
                                </div>
                            )}
                        </div>
                        {dirty && !creating && (
                            <div className="shrink-0 border-t border-border-subtle flex justify-end gap-2 px-5 py-3">
                                <button className={secondary} disabled={locked} onClick={() => { setChanges({}); setRenaming(false); }}>Discard</button>
                                <button className={primary} disabled={locked} onClick={() => run('save', save)}>
                                    {busy === 'save' && <Loader2 size={14} className="animate-spin" />} Save changes
                                </button>
                            </div>
                        )}
                    </main>
                </div>
            </motion.div>
        </motion.div>
    );
}
