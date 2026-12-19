import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type MouseEvent } from 'react';
import {
    Briefcase, GraduationCap, Plus, Check, Pencil, Trash2, Loader2, X, Copy,
    FileText, Upload, Languages, Tags, StickyNote, ScrollText, AlertTriangle, type LucideIcon,
} from 'lucide-react';

export type ProfileTab = 'job' | 'scholarship';
type PresetKind = 'company' | 'scholarship' | 'other';

interface Preset {
    id: string;
    name: string;
    kind: PresetKind;
    modeId: string | null;
    useProfile: boolean;
    customNotes: string;
    sttLanguage: string;
    sttLanguageInterviewer: string;
    aiResponseLanguage: string;
    sttKeyterms: string[];
    createdAt: string;
    updatedAt: string;
    lastAppliedAt?: string;
    persona?: Record<string, string | null>;
}

interface ModeInfo { id: string; name: string; templateType: string; customContext: string; referenceFileCount: number }
interface RefFile { id: string; fileName: string; content: string }

/** Editing state for one profile. Scholarship profiles also edit their Mode (instructions). */
interface Draft {
    id?: string;
    kind: PresetKind;
    name: string;
    /** The profile name when the editor opened: the Mode is renamed along only if it matched. */
    originalName: string;
    /** New job profile: copy the CV / JD of this profile ('' = start empty). */
    copyFrom?: string;
    modeId: string | null;
    templateType: string;
    customContext: string;
    customNotes: string;
    sttLanguage: string;
    sttLanguageInterviewer: string;
    aiResponseLanguage: string;
    keyterms: string;
}

const GENERAL_MODE_ID = 'mode_general_default';
// ModesManager limits for what reaches the model.
const MAX_FILE_CHARS = 12_000;
const MAX_TOTAL_CHARS = 40_000;

const fieldCls = 'w-full bg-bg-input border border-border-subtle rounded-xl px-3 py-2 text-[13px] text-text-primary focus:outline-none focus:border-border-muted';
const labelCls = 'block text-[11px] font-semibold uppercase tracking-wider text-text-tertiary mb-1.5';
const isJob = (p: Preset) => p.kind !== 'scholarship';
const kindOf = (p: Preset): ProfileTab => (isJob(p) ? 'job' : 'scholarship');
/** Most recently used first (never used last, in list order). */
const byRecent = (a: Preset, b: Preset) => (b.lastAppliedAt || '').localeCompare(a.lastAppliedAt || '');

/** File name of a stored CV / JD (PersonaEngine keeps {filePath, content} JSON). */
const docName = (raw: string | null | undefined): string | null => {
    if (!raw) return null;
    try {
        const doc = JSON.parse(raw) as { filePath?: string };
        return doc.filePath ? doc.filePath.split(/[\\/]/).pop() || 'file' : 'pasted text';
    } catch { return null; }
};
const jobDocs = (p: Preset): string => {
    if (!p.persona) return 'CV & JD: the ones on this page';
    const cv = docName(p.persona['persona:resume']);
    const jd = docName(p.persona['persona:jd']);
    return `CV: ${cv ?? 'none'} · JD: ${jd ?? 'none'}`;
};

const SCHOLARSHIP_TEMPLATES: Array<{ value: string; label: string }> = [
    { value: 'scholarship', label: 'Scholarship / academic interview (recommended)' },
    { value: 'looking-for-work', label: 'Job interview (looking for work)' },
    { value: 'technical-interview', label: 'Technical interview' },
    { value: 'general', label: 'General' },
];

const ActiveBadge = () => (
    <span className="inline-flex items-center gap-1 text-[11px] font-bold text-accent-primary bg-accent-primary/10 border border-accent-primary/20 rounded-full px-2 py-0.5">
        <Check size={11} /> In use
    </span>
);

const IconButton = ({ onClick, label, danger, children }: { onClick: () => void; label: string; danger?: boolean; children: ReactNode }) => (
    <button
        onClick={(e: MouseEvent) => { e.stopPropagation(); onClick(); }}
        aria-label={label}
        title={label}
        className={`p-1.5 rounded-full text-text-tertiary transition-colors ${danger ? 'hover:text-red-500 hover:bg-red-500/10' : 'hover:text-text-primary hover:bg-bg-surface'}`}
    >
        {children}
    </button>
);

const Section = ({ icon: Icon, title, hint, children }: { icon: LucideIcon; title: string; hint?: string; children: ReactNode }) => (
    <div className="space-y-2">
        <div className="flex items-center gap-2">
            <Icon size={13} className="text-text-tertiary" />
            <span className="text-[12px] font-bold text-text-primary">{title}</span>
        </div>
        {hint && <p className="text-[11px] text-text-tertiary -mt-1">{hint}</p>}
        {children}
    </div>
);

/**
 * Interview profiles, in two kinds:
 *  - Job (General mode): answers from the CV / JD / company research on this page.
 *    Several job profiles can differ in notes, languages and key terms.
 *  - Scholarship: one profile per scholarship, each with its own answering
 *    instructions and documents (its own Mode), languages and key terms.
 * "Use" applies a profile at once; the tabs only choose what is shown and edited.
 */
export function InterviewProfilesPanel({ tab, onTabChange, onApplied }: {
    tab: ProfileTab;
    onTabChange: (tab: ProfileTab) => void;
    onApplied?: () => void;
}) {
    const api = window.electronAPI;
    const [presets, setPresets] = useState<Preset[]>([]);
    const [activeId, setActiveId] = useState<string | null>(null);
    const [modes, setModes] = useState<ModeInfo[]>([]);
    const [sttLanguages, setSttLanguages] = useState<Record<string, any>>({});
    const [aiLanguages, setAiLanguages] = useState<Array<{ label: string; code: string }>>([]);
    const [draft, setDraft] = useState<Draft | null>(null);
    const [files, setFiles] = useState<RefFile[]>([]);
    const [creating, setCreating] = useState<{ name: string; from: string } | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

    const onTabChangeRef = useRef(onTabChange);
    onTabChangeRef.current = onTabChange;

    // syncTab: show the tab of the profile in use (on open and when a profile is switched
    // anywhere in the app); other reloads keep the tab the user is on.
    const reload = useCallback(async (syncTab = false) => {
        const [res, m] = await Promise.all([api?.interviewPresetsList?.(), api?.modesGetAll?.()]);
        if (res) {
            setPresets(res.presets);
            setActiveId(res.activeId);
            const act = res.presets.find(p => p.id === res.activeId);
            if (syncTab && act) onTabChangeRef.current(kindOf(act as Preset));
        }
        if (m) setModes(m.map(x => ({ id: x.id, name: x.name, templateType: x.templateType, customContext: x.customContext, referenceFileCount: x.referenceFileCount })));
    }, [api]);

    useEffect(() => {
        reload(true).catch(() => { });
        api?.getRecognitionLanguages?.().then(l => setSttLanguages(l || {})).catch(() => { });
        api?.getAiResponseLanguages?.().then(l => setAiLanguages(l || [])).catch(() => { });
        const off = api?.onInterviewPresetApplied?.(() => { reload(true).catch(() => { }); });
        return () => { off?.(); };
    }, [api, reload]);

    const flash = (kind: 'ok' | 'error', text: string) => {
        setMessage({ kind, text });
        setTimeout(() => setMessage(null), 3500);
    };

    const sttOptions = useMemo(() => Object.entries(sttLanguages)
        .map(([key, l]: [string, any]) => ({ key, label: l.group === 'English' ? `English (${l.label})` : l.label })),
        [sttLanguages]);
    const sttLabel = (key: string) => sttOptions.find(o => o.key === key)?.label ?? key;
    const answerLabel = (code: string) => (code === 'auto' ? 'same as the question' : code);

    const jobProfiles = presets.filter(isJob);
    const scholarshipProfiles = presets.filter(p => !isJob(p));
    const active = presets.find(p => p.id === activeId) ?? null;
    const generalModeId = modes.find(m => m.id === GENERAL_MODE_ID)?.id ?? modes.find(m => m.templateType === 'general')?.id ?? null;
    const modeOf = (p: Preset) => modes.find(m => m.id === p.modeId);
    /** A job profile with a Mode of its own (an interview pack): it answers from that Mode's instructions and documents. */
    const hasOwnMode = (p: { kind: PresetKind; modeId: string | null }) =>
        p.kind !== 'scholarship' && !!p.modeId && !!generalModeId && p.modeId !== generalModeId;

    // ── actions ──────────────────────────────────────────────────────────
    const apply = async (p: Preset) => {
        setBusy(p.id);
        try {
            const res = await api?.interviewPresetsApply?.(p.id);
            if (res?.success) {
                setActiveId(p.id);
                flash('ok', `"${p.name}" is now in use.`);
                onApplied?.();
            } else flash('error', res?.error || 'Could not switch profile.');
        } finally { setBusy(null); }
    };

    /**
     * The two tabs are the two ways of answering: choosing one puts its most recently
     * used profile in use at once. A kind without any profile only opens its tab, so a
     * first profile can be created there (and is then used).
     */
    const selectTab = async (kind: ProfileTab) => {
        setDraft(null);
        setCreating(null);
        onTabChange(kind);
        if (active && kindOf(active) === kind) return;
        const target = presets.filter(p => kindOf(p) === kind).sort(byRecent)[0];
        if (target) await apply(target);
    };

    const loadFiles = async (modeId: string | null) => {
        setFiles(modeId ? ((await api?.modesGetReferenceFiles?.(modeId)) || []) : []);
    };

    const openEditor = async (p: Preset) => {
        setCreating(null);
        setDraft({
            id: p.id, kind: p.kind, name: p.name, originalName: p.name, modeId: p.modeId,
            templateType: modeOf(p)?.templateType ?? 'scholarship',
            customContext: modeOf(p)?.customContext ?? '',
            customNotes: p.customNotes, sttLanguage: p.sttLanguage,
            sttLanguageInterviewer: p.sttLanguageInterviewer, aiResponseLanguage: p.aiResponseLanguage,
            keyterms: p.sttKeyterms.join(', '),
        });
        if (!isJob(p) || hasOwnMode(p)) await loadFiles(p.modeId);
    };

    const newJobProfile = async () => {
        const current = await api?.interviewPresetsCapture?.();
        setCreating(null);
        setFiles([]);
        setDraft({
            kind: 'company', name: '', originalName: '', copyFrom: (presets.filter(isJob).find(p => p.id === activeId) ?? presets.filter(isJob).sort(byRecent)[0])?.id ?? '', modeId: generalModeId, templateType: 'general', customContext: '',
            customNotes: current?.customNotes ?? '',
            sttLanguage: current?.sttLanguage ?? 'vietnamese',
            sttLanguageInterviewer: current?.sttLanguageInterviewer ?? '',
            aiResponseLanguage: current?.aiResponseLanguage ?? 'auto',
            keyterms: '',
        });
    };

    const createScholarship = async () => {
        if (!creating) return;
        setBusy('create');
        try {
            const res = await api?.interviewPresetsCreateScholarship?.(creating.name, creating.from || null);
            if (!res?.success || !res.preset) { flash('error', res?.error || 'Could not create the profile.'); return; }
            await reload();
            setCreating(null);
            const m = await api?.modesGetAll?.();
            const mode = m?.find(x => x.id === res.preset!.modeId);
            setDraft({
                id: res.preset.id, kind: 'scholarship', name: res.preset.name, originalName: res.preset.name, modeId: res.preset.modeId,
                templateType: mode?.templateType ?? 'scholarship',
                customContext: mode?.customContext ?? '', customNotes: res.preset.customNotes,
                sttLanguage: res.preset.sttLanguage, sttLanguageInterviewer: res.preset.sttLanguageInterviewer,
                aiResponseLanguage: res.preset.aiResponseLanguage, keyterms: res.preset.sttKeyterms.join(', '),
            });
            await loadFiles(res.preset.modeId);
            if (!active || kindOf(active) !== 'scholarship') await apply(res.preset as Preset);
            flash('ok', `Created "${res.preset.name}". Add its documents and instructions, then Save.`);
        } finally { setBusy(null); }
    };

    const save = async () => {
        if (!draft) return;
        const name = draft.name.trim();
        if (!name) { flash('error', 'Give the profile a name.'); return; }
        if (presets.some(p => p.id !== draft.id && p.name.toLowerCase() === name.toLowerCase())) {
            flash('error', `A profile named "${name}" already exists.`); return;
        }
        setBusy('save');
        try {
            const scholarship = draft.kind === 'scholarship';
            if (!scholarship && !draft.id) {
                const created = await api?.interviewPresetsCreateJob?.({
                    name,
                    kind: draft.kind,
                    customNotes: draft.customNotes,
                    sttLanguage: draft.sttLanguage,
                    sttLanguageInterviewer: draft.sttLanguageInterviewer,
                    aiResponseLanguage: draft.aiResponseLanguage,
                    sttKeyterms: draft.keyterms.split(/[,\n]/).map(t => t.trim()).filter(Boolean),
                }, draft.copyFrom || null);
                if (!created?.success || !created.preset) { flash('error', created?.error || 'Could not create the job profile.'); return; }
                setDraft(null);
                await apply(created.preset as Preset);
                await reload();
                flash('ok', `"${created.preset.name}" is in use. ${draft.copyFrom ? 'Replace its JD (or CV) below.' : 'Upload its CV and JD below.'}`);
                return;
            }
            // A job profile with its own Mode keeps it, and its Profile Mode setting.
            const ownMode = hasOwnMode(draft);
            if ((scholarship || ownMode) && draft.modeId) {
                // Keep a Mode's own name (e.g. "MEXT – JAIST Interview"); rename it along
                // only when it was named after the profile.
                const currentModeName = modes.find(m => m.id === draft.modeId)?.name;
                const modeName = currentModeName && currentModeName !== draft.originalName ? currentModeName : name;
                const r = await api?.modesUpdate?.(draft.modeId, ownMode
                    ? { customContext: draft.customContext }
                    : { name: modeName, templateType: draft.templateType, customContext: draft.customContext });
                if (r && !r.success) { flash('error', r.error || 'Could not save the instructions.'); return; }
            }
            const res = await api?.interviewPresetsSave?.({
                id: draft.id,
                name,
                kind: draft.kind,
                modeId: scholarship || ownMode ? draft.modeId : (generalModeId ?? draft.modeId),
                useProfile: scholarship ? false : ownMode ? (presets.find(p => p.id === draft.id)?.useProfile ?? false) : true,
                customNotes: draft.customNotes,
                sttLanguage: draft.sttLanguage,
                sttLanguageInterviewer: draft.sttLanguageInterviewer,
                aiResponseLanguage: draft.aiResponseLanguage,
                sttKeyterms: draft.keyterms.split(/[,\n]/).map(t => t.trim()).filter(Boolean),
            });
            if (!res?.success || !res.preset) { flash('error', res?.error || 'Could not save the profile.'); return; }
            // Re-apply the profile in use so languages, notes and key terms take effect now;
            // a first profile of the tab's kind is put in use.
            const firstOfKind = !draft.id && (!active || kindOf(active) !== (scholarship ? 'scholarship' : 'job'));
            if (res.preset.id === activeId || firstOfKind) {
                await api?.interviewPresetsApply?.(res.preset.id);
                onApplied?.();
            }
            setDraft(null);
            await reload();
            flash('ok', `Saved "${res.preset.name}".`);
        } finally { setBusy(null); }
    };

    const remove = async (p: Preset) => {
        const what = isJob(p)
            ? 'The CV, JD and notes on this page are kept.'
            : 'Its instructions and documents are deleted too.';
        if (!confirm(`Delete profile "${p.name}"? ${what}`)) return;
        const res = await api?.interviewPresetsDeleteProfile?.(p.id);
        if (!res?.success) { flash('error', res?.error || 'Could not delete the profile.'); return; }
        if (draft?.id === p.id) setDraft(null);
        await reload();
        flash('ok', `Deleted "${p.name}".`);
    };

    const addFile = async () => {
        if (!draft?.modeId) return;
        setBusy('file');
        try {
            const res = await api?.modesUploadReferenceFile?.(draft.modeId);
            if (res?.success) { await loadFiles(draft.modeId); await reload(); }
            else if (!res?.cancelled) flash('error', res?.error || 'Could not add the document.');
        } finally { setBusy(null); }
    };

    const removeFile = async (f: RefFile) => {
        if (!confirm(`Remove "${f.fileName}" from this profile?`)) return;
        await api?.modesDeleteReferenceFile?.(f.id);
        await loadFiles(draft?.modeId ?? null);
        await reload();
    };

    // ── pieces (plain functions, not components, so inputs keep focus) ───
    const renderStatus = (p: Preset) => {
        if (busy === p.id) return <span className="flex items-center gap-1 text-[11px] text-text-tertiary"><Loader2 size={11} className="animate-spin" /> Switching</span>;
        if (p.id === activeId) return <ActiveBadge />;
        return <span className="text-[11px] font-semibold text-text-tertiary group-hover:text-text-primary">Use</span>;
    };
    const renderRadio = (p: Preset) => (
        <span className={`w-4 h-4 rounded-full border-2 flex items-center justify-center shrink-0 ${p.id === activeId ? 'border-accent-primary' : 'border-text-tertiary/60 group-hover:border-text-secondary'}`}>
            {p.id === activeId && <span className="w-2 h-2 rounded-full bg-accent-primary" />}
        </span>
    );
    const rowCls = (p: Preset) => `group cursor-pointer rounded-2xl border transition-colors ${p.id === activeId ? 'border-accent-primary/50 bg-accent-primary/5' : 'border-border-subtle bg-bg-input/40 hover:bg-bg-input hover:border-border-muted'} ${busy && busy !== p.id ? 'opacity-60 pointer-events-none' : ''}`;
    const useOnClick = (p: Preset) => () => { if (p.id !== activeId && busy === null) apply(p); };

    const languageFields = draft && (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
                <label className={labelCls}>Interviewer speaks</label>
                <select className={fieldCls} value={draft.sttLanguageInterviewer} onChange={e => setDraft({ ...draft, sttLanguageInterviewer: e.target.value })}>
                    <option value="">Same as me</option>
                    {sttOptions.map(o => <option key={o.key} value={o.key}>{o.label}</option>)}
                </select>
            </div>
            <div>
                <label className={labelCls}>I speak</label>
                <select className={fieldCls} value={draft.sttLanguage} onChange={e => setDraft({ ...draft, sttLanguage: e.target.value })}>
                    {sttOptions.map(o => <option key={o.key} value={o.key}>{o.label}</option>)}
                </select>
            </div>
            <div>
                <label className={labelCls}>Answers in</label>
                <select className={fieldCls} value={draft.aiResponseLanguage} onChange={e => setDraft({ ...draft, aiResponseLanguage: e.target.value })}>
                    {aiLanguages.map(l => <option key={l.code} value={l.code}>{l.code === 'auto' ? 'Same as the question' : l.label}</option>)}
                </select>
            </div>
            {(draft.sttLanguage === 'auto' || draft.sttLanguageInterviewer === 'auto') && (
                <p className="sm:col-span-3 text-[11px] text-amber-400">Auto speech detection does not cover Vietnamese on Deepgram. Pick the exact language for a real interview.</p>
            )}
        </div>
    );

    const fileChars = files.reduce((n, f) => n + f.content.length, 0) + (draft?.customContext.length ?? 0);

    // A Mode's own instructions and documents: every scholarship profile, and a job
    // profile that has a Mode of its own (an interview pack).
    const modeSections = draft && (
        <>
            <Section icon={ScrollText} title="How to answer" hint="Who is asking, voice, length and honesty rules. This is the profile's highest-priority instruction.">
                <textarea
                    className={`${fieldCls} min-h-[220px] resize-y font-mono text-[12px] leading-relaxed`}
                    value={draft.customContext}
                    onChange={e => setDraft({ ...draft, customContext: e.target.value })}
                />
            </Section>

            <Section icon={FileText} title="Documents" hint={draft.kind === 'scholarship'
                ? "This scholarship's own material, separate from your job CV: academic CV, research plan, presentation slides (speaker notes are read too), verified facts, expected questions. PDF, Word, PowerPoint, TXT or Markdown. Saved as soon as you add or remove one."
                : "This job's own material: CV, job description, verified facts, expected questions. PDF, Word, PowerPoint, TXT or Markdown. Saved as soon as you add or remove one."}>
                <div className="space-y-1.5">
                    {files.length === 0 && (
                        <p className="text-[12px] text-text-tertiary px-1">No documents yet.</p>
                    )}
                    {files.map(f => (
                        <div key={f.id} className="flex items-center justify-between gap-2 bg-bg-input border border-border-subtle rounded-xl px-3 py-2">
                            <div className="flex items-center gap-2 min-w-0">
                                <FileText size={13} className="text-text-tertiary shrink-0" />
                                <span className="text-[12px] text-text-primary truncate">{f.fileName}</span>
                                <span className="text-[11px] text-text-tertiary shrink-0">{f.content.length.toLocaleString()} chars</span>
                                {f.content.length > MAX_FILE_CHARS && (
                                    <span className="flex items-center gap-1 text-[11px] text-amber-400 shrink-0" title="Only the first 12,000 characters reach the AI">
                                        <AlertTriangle size={11} /> cut at 12,000
                                    </span>
                                )}
                            </div>
                            <IconButton onClick={() => removeFile(f)} label="Remove document" danger><Trash2 size={13} /></IconButton>
                        </div>
                    ))}
                    <div className="flex items-center justify-between gap-2 pt-1">
                        <button
                            onClick={addFile}
                            disabled={busy === 'file' || !draft.modeId}
                            className="flex items-center gap-1.5 text-[12px] font-semibold text-text-primary bg-bg-input border border-border-subtle rounded-full px-3 py-1.5 hover:bg-bg-surface transition-colors disabled:opacity-50"
                        >
                            {busy === 'file' ? <Loader2 size={12} className="animate-spin" /> : <Upload size={12} />} Add document
                        </button>
                        <span className={`text-[11px] ${fileChars > MAX_TOTAL_CHARS ? 'text-amber-400' : 'text-text-tertiary'}`}>
                            {fileChars.toLocaleString()} / {MAX_TOTAL_CHARS.toLocaleString()} chars{fileChars > MAX_TOTAL_CHARS ? ' — later documents get cut' : ''}
                        </span>
                    </div>
                </div>
            </Section>
        </>
    );

    const editor = draft && (
        <div className="rounded-2xl border border-border-subtle bg-bg-input/40 p-4 space-y-5">
            <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2 min-w-0">
                    {draft.kind === 'scholarship' ? <GraduationCap size={15} className="text-text-secondary shrink-0" /> : <Briefcase size={15} className="text-text-secondary shrink-0" />}
                    <span className="text-[13px] font-bold text-text-primary truncate">
                        {draft.id ? `Edit ${draft.kind === 'scholarship' ? 'scholarship' : 'job'} profile` : 'New job profile'}
                    </span>
                    {draft.id === activeId && <ActiveBadge />}
                </div>
                <IconButton onClick={() => setDraft(null)} label="Close"><X size={14} /></IconButton>
            </div>

            <div>
                <label className={labelCls}>Profile name</label>
                <input
                    className={fieldCls}
                    value={draft.name}
                    placeholder={draft.kind === 'scholarship' ? 'e.g. Scholarship – Fulbright' : 'e.g. Company – Backend Engineer'}
                    onChange={e => setDraft({ ...draft, name: e.target.value })}
                />
            </div>

            {draft.kind === 'scholarship' ? (
                <>
                    <div>
                        <label className={labelCls}>Base template</label>
                        <select className={fieldCls} value={draft.templateType} onChange={e => setDraft({ ...draft, templateType: e.target.value })}>
                            {SCHOLARSHIP_TEMPLATES.map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
                            {!SCHOLARSHIP_TEMPLATES.some(t => t.value === draft.templateType) && <option value={draft.templateType}>{draft.templateType}</option>}
                        </select>
                        {draft.templateType !== 'scholarship' && (
                            <p className="text-[11px] text-amber-400 mt-1.5">This template is written for {draft.templateType === 'looking-for-work' ? 'job interviews (role, company, salary)' : 'another kind of conversation'}. "Scholarship / academic interview" fits a professor panel better.</p>
                        )}
                    </div>
                    {modeSections}
                </>
            ) : hasOwnMode(draft) ? (
                <>
                    <p className="text-[12px] text-text-secondary bg-bg-input border border-border-subtle rounded-xl px-3 py-2">
                        This job profile answers with its own mode, <span className="text-text-primary font-semibold">{modes.find(m => m.id === draft.modeId)?.name ?? 'its own mode'}</span>: the instructions and documents below. A CV or JD uploaded further down this page is not used.
                    </p>
                    {modeSections}
                </>
            ) : (
                <div className="space-y-3">
                    {!draft.id && (
                        <div>
                            <label className={labelCls}>Start with</label>
                            <select className={fieldCls} value={draft.copyFrom ?? ''} onChange={e => setDraft({ ...draft, copyFrom: e.target.value })}>
                                {jobProfiles.map(p => <option key={p.id} value={p.id}>Copy the CV & JD of {p.name}</option>)}
                                <option value="">Empty: upload a new CV and JD</option>
                            </select>
                        </div>
                    )}
                    <p className="text-[12px] text-text-secondary bg-bg-input border border-border-subtle rounded-xl px-3 py-2">
                        Each job profile answers with the <span className="text-text-primary font-semibold">General</span> mode and keeps its <span className="text-text-primary font-semibold">own CV, job description, company research and notes</span>. They are edited further down this page while the profile is in use{draft.id && draft.id !== activeId ? ' — use this profile first to change them' : ''}.
                    </p>
                </div>
            )}

            <Section icon={Languages} title="Speech & language">{languageFields}</Section>

            <Section icon={StickyNote} title="Notes for the AI" hint="Short context applied with this profile, e.g. the panel, the format, what to emphasise.">
                <textarea
                    className={`${fieldCls} min-h-[72px] resize-y`}
                    maxLength={4000}
                    value={draft.customNotes}
                    onChange={e => setDraft({ ...draft, customNotes: e.target.value })}
                />
            </Section>

            <Section icon={Tags} title="Key terms for speech recognition" hint="Names, acronyms and jargon the interviewer may say, comma separated.">
                <textarea
                    className={`${fieldCls} min-h-[56px] resize-y`}
                    value={draft.keyterms}
                    placeholder="e.g. JAIST, MEXT, ContractNLI, LoRA"
                    onChange={e => setDraft({ ...draft, keyterms: e.target.value })}
                />
            </Section>

            <div className="flex items-center justify-between gap-2 pt-1">
                <div>
                    {draft.id && (
                        <button
                            onClick={() => { const p = presets.find(x => x.id === draft.id); if (p) remove(p); }}
                            className="flex items-center gap-1.5 text-[12px] font-semibold text-text-tertiary hover:text-red-500 px-3 py-2 rounded-full hover:bg-red-500/10"
                        >
                            <Trash2 size={13} /> Delete profile
                        </button>
                    )}
                </div>
                <div className="flex gap-2">
                    <button onClick={() => setDraft(null)} className="text-[12px] font-semibold text-text-secondary px-4 py-2 rounded-full hover:text-text-primary">Cancel</button>
                    <button onClick={save} disabled={busy === 'save'} className="flex items-center gap-1.5 text-[12px] font-bold bg-text-primary text-bg-main px-4 py-2 rounded-full hover:opacity-90 disabled:opacity-60">
                        {busy === 'save' && <Loader2 size={12} className="animate-spin" />} Save
                    </button>
                </div>
            </div>
        </div>
    );

    const renderTabButton = (value: ProfileTab, Icon: LucideIcon, title: string) => {
        const selected = tab === value;
        const holdsActive = !!active && kindOf(active) === value;
        const next = presets.filter(p => kindOf(p) === value).sort(byRecent)[0];
        const subtitle = holdsActive ? `In use: ${active!.name}` : next ? `Switches to: ${next.name}` : 'No profile yet: create one';
        return (
            <button
                onClick={() => selectTab(value)}
                disabled={busy !== null}
                className={`flex-1 text-left rounded-2xl border px-4 py-3 transition-colors ${selected ? 'border-accent-primary/60 bg-accent-primary/5' : 'border-border-subtle bg-bg-input/40 hover:bg-bg-input'}`}
                aria-pressed={selected}
            >
                <div className="flex items-center gap-2">
                    <Icon size={15} className={selected ? 'text-accent-primary' : 'text-text-secondary'} />
                    <span className="text-[13px] font-bold text-text-primary">{title}</span>
                    {holdsActive && <span className="ml-auto w-2 h-2 rounded-full bg-emerald-400" title="In use" />}
                </div>
                <p className={`text-[11px] mt-1 truncate ${holdsActive ? 'text-text-secondary' : 'text-text-tertiary'}`}>{subtitle}</p>
            </button>
        );
    };

    return (
        <div className="p-5 space-y-4">
            <div className="flex items-start justify-between gap-4">
                <div>
                    <h4 className="text-sm font-bold text-text-primary tracking-tight">Interview profile</h4>
                    <p className="text-xs text-text-secondary mt-0.5">Pick a tab to answer as a job candidate or a scholarship applicant, then pick the profile. Takes effect at once, even mid-meeting.</p>
                </div>
                <div className="shrink-0 text-right">
                    <div className="text-[10px] font-semibold uppercase tracking-wider text-text-tertiary">In use</div>
                    <div className="flex items-center gap-1.5 justify-end mt-0.5">
                        {active ? (
                            <>
                                {isJob(active) ? <Briefcase size={12} className="text-text-secondary" /> : <GraduationCap size={12} className="text-text-secondary" />}
                                <span className="text-[12px] font-bold text-text-primary max-w-[180px] truncate">{active.name}</span>
                            </>
                        ) : <span className="text-[12px] text-text-tertiary">None</span>}
                    </div>
                </div>
            </div>

            <div className="flex gap-3">
                {renderTabButton('job', Briefcase, 'Job interview · General')}
                {renderTabButton('scholarship', GraduationCap, 'Scholarship')}
            </div>

            {message && (
                <div className={`text-[12px] px-3 py-2 rounded-xl border ${message.kind === 'ok' ? 'text-emerald-400 border-emerald-500/20 bg-emerald-500/10' : 'text-red-400 border-red-500/20 bg-red-500/10'}`}>
                    {message.text}
                </div>
            )}

            {draft ? editor : tab === 'job' ? (
                <div className="space-y-2">
                    {jobProfiles.length > 0 && <div className={labelCls}>Job profiles · click one to use it</div>}
                    {jobProfiles.length === 0 && (
                        <p className="text-[12px] text-text-tertiary px-1 py-2">No job profile yet. Create one to answer with your CV and JD.</p>
                    )}
                    {jobProfiles.map(p => (
                        <div key={p.id} role="button" tabIndex={0} onClick={useOnClick(p)} onKeyDown={e => { if (e.key === 'Enter') useOnClick(p)(); }} className={`flex items-center justify-between gap-3 px-4 py-3 ${rowCls(p)}`}>
                            <div className="flex items-center gap-3 min-w-0">
                                {renderRadio(p)}
                                <div className="min-w-0">
                                    <div className="text-[13px] font-bold text-text-primary truncate">{p.name}</div>
                                    <div className="text-[11px] text-text-tertiary truncate">
                                        {hasOwnMode(p) ? `Own instructions · ${modeOf(p)?.referenceFileCount ?? 0} documents` : jobDocs(p)} · answers {answerLabel(p.aiResponseLanguage)}
                                    </div>
                                </div>
                            </div>
                            <div className="flex items-center gap-2 shrink-0">
                                {renderStatus(p)}
                                <IconButton onClick={() => openEditor(p)} label="Edit profile"><Pencil size={13} /></IconButton>
                                {jobProfiles.length > 1 && <IconButton onClick={() => remove(p)} label="Delete profile" danger><Trash2 size={13} /></IconButton>}
                            </div>
                        </div>
                    ))}
                    <button onClick={newJobProfile} className="flex items-center gap-1.5 text-[12px] font-semibold text-text-primary bg-bg-input border border-border-subtle rounded-full px-3 py-1.5 hover:bg-bg-surface transition-colors">
                        <Plus size={13} /> New job profile
                    </button>
                    <p className="text-[11px] text-text-tertiary px-1 pt-1">Each job profile keeps its own CV, JD, company research and notes: pick a profile, then change them below. Replacing the CV or JD below saves it to the profile in use.</p>
                </div>
            ) : (
                <div className="space-y-3">
                    {scholarshipProfiles.length === 0 && !creating && (
                        <p className="text-[12px] text-text-tertiary px-1 py-2">No scholarship profile yet. Create one per scholarship you apply for.</p>
                    )}
                    {scholarshipProfiles.length > 0 && <div className={labelCls}>Scholarship profiles · click one to use it</div>}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        {scholarshipProfiles.map(p => {
                            const mode = modeOf(p);
                            return (
                                <div key={p.id} role="button" tabIndex={0} onClick={useOnClick(p)} onKeyDown={e => { if (e.key === 'Enter') useOnClick(p)(); }} className={`p-4 flex flex-col gap-3 ${rowCls(p)}`}>
                                    <div className="flex items-start justify-between gap-2">
                                        <div className="flex items-center gap-2.5 min-w-0">
                                            {renderRadio(p)}
                                            <div className="min-w-0">
                                                <div className="text-[13px] font-bold text-text-primary truncate">{p.name}</div>
                                                <div className="text-[11px] text-text-tertiary">{mode ? `${mode.referenceFileCount} document${mode.referenceFileCount === 1 ? '' : 's'}` : 'Instructions missing'} · {p.aiResponseLanguage === 'auto' ? 'answers same as question' : `answers in ${p.aiResponseLanguage}`}</div>
                                            </div>
                                        </div>
                                        <div className="flex items-center gap-0.5 shrink-0">
                                            <IconButton onClick={() => openEditor(p)} label="Edit profile"><Pencil size={13} /></IconButton>
                                            <IconButton onClick={() => setCreating({ name: `${p.name} (copy)`, from: p.id })} label="Duplicate"><Copy size={13} /></IconButton>
                                            <IconButton onClick={() => remove(p)} label="Delete profile" danger><Trash2 size={13} /></IconButton>
                                        </div>
                                    </div>
                                    <div className="mt-auto">{renderStatus(p)}</div>
                                </div>
                            );
                        })}
                    </div>

                    {creating ? (
                        <div className="rounded-2xl border border-border-subtle bg-bg-input/40 p-4 space-y-3">
                            <div className="flex items-center justify-between">
                                <span className="text-[13px] font-bold text-text-primary">New scholarship profile</span>
                                <IconButton onClick={() => setCreating(null)} label="Cancel"><X size={14} /></IconButton>
                            </div>
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                <div>
                                    <label className={labelCls}>Name</label>
                                    <input autoFocus className={fieldCls} value={creating.name} placeholder="e.g. Scholarship – Fulbright" onChange={e => setCreating({ ...creating, name: e.target.value })} />
                                </div>
                                <div>
                                    <label className={labelCls}>Start from</label>
                                    <select className={fieldCls} value={creating.from} onChange={e => setCreating({ ...creating, from: e.target.value })}>
                                        <option value="">Blank template</option>
                                        {scholarshipProfiles.map(p => <option key={p.id} value={p.id}>Copy of {p.name}</option>)}
                                    </select>
                                </div>
                            </div>
                            <p className="text-[11px] text-text-tertiary">
                                {creating.from ? 'Copies the instructions, documents, languages and key terms; edit what differs.' : 'Starts with a template for an English academic panel; add your documents next.'}
                            </p>
                            <div className="flex justify-end gap-2">
                                <button onClick={() => setCreating(null)} className="text-[12px] font-semibold text-text-secondary px-4 py-2 rounded-full hover:text-text-primary">Cancel</button>
                                <button onClick={createScholarship} disabled={busy === 'create'} className="flex items-center gap-1.5 text-[12px] font-bold bg-text-primary text-bg-main px-4 py-2 rounded-full hover:opacity-90 disabled:opacity-60">
                                    {busy === 'create' && <Loader2 size={12} className="animate-spin" />} Create
                                </button>
                            </div>
                        </div>
                    ) : (
                        <button onClick={() => { setDraft(null); setCreating({ name: '', from: scholarshipProfiles[0]?.id ?? '' }); }} className="flex items-center gap-1.5 text-[12px] font-semibold text-text-primary bg-bg-input border border-border-subtle rounded-full px-3 py-1.5 hover:bg-bg-surface transition-colors">
                            <Plus size={13} /> New scholarship profile
                        </button>
                    )}
                </div>
            )}
        </div>
    );
}
