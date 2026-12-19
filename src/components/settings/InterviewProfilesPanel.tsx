import { useEffect, useState } from 'react';
import { AlertTriangle, Briefcase, Check, ChevronDown, FileText, GraduationCap, Languages, Loader2, Pencil, Plus, Trash2, Upload } from 'lucide-react';
import type { ElectronAPI } from '../../types/electron';

export type Profile = Awaited<ReturnType<ElectronAPI['interviewPresetsList']>>['presets'][number];
export type Mode = Awaited<ReturnType<ElectronAPI['modesGetAll']>>[number];
export type Category = 'job' | 'scholarship';
export const categoryOf = (profile: Profile): Category => profile.kind === 'scholarship' ? 'scholarship' : 'job';
export const field = 'min-w-0 w-full rounded-lg border border-border-muted bg-bg-input px-3 py-2 text-[13px] text-text-primary focus:outline-none focus:border-accent-primary';
export const iconButton = 'inline-flex items-center justify-center rounded-lg w-7 h-7 shrink-0 text-text-secondary hover:text-text-primary hover:bg-bg-item-active disabled:opacity-50';
export const button = 'inline-flex items-center justify-center gap-1.5 rounded-lg px-3 h-8 text-xs font-medium transition-colors disabled:opacity-50';
export const primary = button + ' bg-accent-primary text-white hover:brightness-110';
export const secondary = button + ' border border-border-muted text-text-primary hover:bg-bg-item-active';
export const fieldLabel = 'block text-xs font-medium text-text-secondary mb-1.5';

export function InterviewProfilesPanel({ profiles, activeId, editingId, disabled, switching, onApply, onEdit, onCreate }: {
    profiles: Profile[];
    activeId: string | null;
    editingId: string | null;
    disabled: boolean;
    switching: string | null;
    onApply: (profile: Profile) => void;
    onEdit: (profile: Profile) => void;
    onCreate: (kind: Category) => void;
}) {
    return (
        <nav aria-label="Interview profiles" className="shrink-0 w-[30%] min-w-[164px] max-w-[238px] flex flex-col gap-6 bg-bg-sidebar border-r border-border-subtle overflow-y-auto px-3 py-4">
            {(['job', 'scholarship'] as const).map(kind => {
                const items = profiles.filter(p => categoryOf(p) === kind);
                const Icon = kind === 'job' ? Briefcase : GraduationCap;
                const label = kind === 'job' ? 'Job' : 'Scholarship';
                const createLabel = 'New ' + kind + ' profile';
                return (
                    <section key={kind} aria-label={label}>
                        <div className="flex items-center justify-between pl-2 mb-1">
                            <h3 className="flex gap-2 items-center text-xs font-semibold text-text-secondary"><Icon size={15} />{label}</h3>
                            <button disabled={disabled} onClick={() => onCreate(kind)} className={iconButton} title={createLabel} aria-label={createLabel}>
                                <Plus size={16} />
                            </button>
                        </div>
                        {items.length === 0 && <p className="pl-2 py-1 text-xs text-text-secondary">No profiles yet</p>}
                        {items.map(p => {
                            const active = p.id === activeId;
                            const viewing = p.id === editingId;
                            return (
                                <div key={p.id} className={`group flex items-center rounded-lg pr-1 mt-0.5 ${viewing ? 'bg-accent-secondary' : 'hover:bg-bg-item-surface'}`}>
                                    <button
                                        type="button" aria-pressed={active} disabled={disabled}
                                        className="flex items-center gap-2 text-left min-w-0 flex-1 py-2.5 px-2 rounded-lg"
                                        title={active ? p.name + ' (in use)' : 'Use ' + p.name}
                                        onClick={() => onApply(p)}
                                    >
                                        <span className="shrink-0 w-3.5 text-accent-primary">
                                            {switching === p.id ? <Loader2 size={14} className="animate-spin" /> : active && <Check aria-label="In use" size={15} strokeWidth={2.6} />}
                                        </span>
                                        <span className={`text-[13px] line-clamp-2 break-words ${active || viewing ? 'font-semibold text-text-primary' : 'text-text-secondary'}`}>{p.name}</span>
                                    </button>
                                    {!active && <button
                                        disabled={disabled} className={iconButton + ' opacity-0 group-hover:opacity-100 focus-visible:opacity-100'}
                                        onClick={() => onEdit(p)} aria-label={'Edit ' + p.name + ' without switching'} title="Edit without switching"
                                    ><Pencil size={13} /></button>}
                                </div>
                            );
                        })}
                    </section>
                );
            })}
            {profiles.length > 0 && <p className="mt-auto text-[11px] leading-relaxed text-text-secondary px-2">Select a profile to use it immediately.</p>}
        </nav>
    );
}

type ReferenceFile = Awaited<ReturnType<ElectronAPI['modesGetReferenceFiles']>>[number];
const FILE_LIMIT = 12_000;
const TOTAL_LIMIT = 40_000;

export function ReferenceDocuments({ modeId, scholarship, onBusyChange }: {
    modeId: string;
    scholarship: boolean;
    onBusyChange: (busy: boolean) => void;
}) {
    const api = window.electronAPI;
    const [files, setFiles] = useState<ReferenceFile[] | null>(null);
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);
    const [version, setVersion] = useState(0);
    const [expanded, setExpanded] = useState(false);

    useEffect(() => {
        let stale = false;
        api.modesGetReferenceFiles(modeId).then(rows => {
            if (!stale) setFiles(rows);
        }).catch(() => { if (!stale) setError('Could not load documents.'); });
        return () => { stale = true; };
    }, [api, modeId, version]);

    async function changeFile(file?: ReferenceFile) {
        if (busy || (file && !confirm('Remove “' + file.fileName + '” from this profile?'))) return;
        onBusyChange(true);
        setBusy(true);
        setError('');
        try {
            const result = file ? await api.modesDeleteReferenceFile(file.id) : await api.modesUploadReferenceFile(modeId);
            if ('cancelled' in result && result.cancelled) return;
            if (!result.success) throw new Error(result.error || 'Could not update documents.');
            setFiles(await api.modesGetReferenceFiles(modeId));
            if (!file) setExpanded(true);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not update documents.');
        } finally {
            setBusy(false);
            onBusyChange(false);
        }
    }

    // Match ModesManager: trim and cap each file before applying the shared document budget.
    let remaining = TOTAL_LIMIT;
    const rows = files?.map(file => {
        const length = file.content.trim().length;
        const used = Math.min(length, FILE_LIMIT, remaining);
        remaining -= used;
        return { file, used, length };
    });
    const clipped = rows?.some(row => row.used < row.length);
    return (
        <section aria-label="Documents" className="space-y-2">
            <div className="flex items-center justify-between gap-2">
                <h3 className="text-[13px] font-semibold">Documents{rows?.length ? <span className="ml-1.5 font-normal text-text-secondary">{rows.length}</span> : null}</h3>
                <button className={secondary} onClick={() => changeFile()} disabled={busy || !files} title="PDF, Word, PowerPoint, TXT or Markdown">
                    {busy ? <Loader2 size={13} className="animate-spin" /> : <Upload size={13} />} Add file
                </button>
            </div>
            {error && <p role="alert" className="text-xs text-red-500">{error} <button className="underline" onClick={() => { setError(''); setVersion(v => v + 1); }}>Reload</button></p>}
            {!files && !error && <p role="status" className="text-xs text-text-secondary">Loading documents…</p>}
            {rows && rows.length === 0 && (
                <p className="text-xs text-text-secondary border border-dashed border-border-muted p-4 rounded-xl">
                    {scholarship ? 'Add an academic CV, research plan or slides.' : 'Add a CV, job description or interview notes.'}
                </p>
            )}
            {!!rows?.length && (
                <ul className="rounded-xl bg-bg-item-surface border border-border-subtle divide-y divide-border-subtle">
                    {(expanded || rows.length <= 3 ? rows : rows.slice(0, 2)).map(({ file, used, length }) => (
                        <li key={file.id} className="flex items-center gap-2.5 min-w-0 px-3 py-1">
                            <FileText size={14} className="text-text-secondary shrink-0" />
                            <span className="text-xs flex-1 truncate" title={file.fileName}>{file.fileName}</span>
                            {used < length && <span className="text-[11px] flex items-center gap-1 text-text-secondary" title={used.toLocaleString() + ' of ' + length.toLocaleString() + ' characters used'}>
                                <AlertTriangle size={13} className="text-amber-500" />{used ? 'Partial' : 'Excluded'}
                            </span>}
                            <button className={iconButton + ' hover:text-red-500'} disabled={busy} aria-label={'Remove ' + file.fileName} onClick={() => changeFile(file)}><Trash2 size={13} /></button>
                        </li>
                    ))}
                    {rows.length > 3 && <li>
                        <button className="flex w-full items-center justify-center gap-1 py-2 text-xs text-text-secondary hover:text-text-primary" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
                            {expanded ? 'Show fewer files' : 'Show all ' + rows.length + ' files'} <ChevronDown size={13} className={expanded ? 'rotate-180' : ''} />
                        </button>
                    </li>}
                </ul>
            )}
            {clipped && <p className="text-[11px] text-text-secondary">Some text is omitted. Answers use up to 12,000 characters per file and 40,000 total.</p>}
        </section>
    );
}

export type ProfileFields = Pick<Profile, 'name' | 'customNotes' | 'sttLanguage' | 'sttLanguageInterviewer' | 'aiResponseLanguage'> & {
    keyterms: string;
    customContext: string;
};

export function LanguageFields({ values, onChange }: {
    values: ProfileFields;
    onChange: (change: Partial<ProfileFields>) => void;
}) {
    const [speech, setSpeech] = useState<{ key: string; label: string }[]>([]);
    const [answers, setAnswers] = useState<{ code: string; label: string }[]>([]);
    useEffect(() => {
        let stale = false;
        const api = window.electronAPI;
        api.getRecognitionLanguages().then(languages => {
            if (!stale) setSpeech(Object.entries(languages).map(([key, l]) =>
                ({ key, label: l.group === 'English' ? 'English (' + l.label + ')' : l.label })));
        }).catch(() => {});
        api.getAiResponseLanguages().then(rows => { if (!stale) setAnswers(rows); }).catch(() => {});
        return () => { stale = true; };
    }, []);
    const answerLabel = values.aiResponseLanguage === 'auto' ? 'Match question' : answers.find(l => l.code === values.aiResponseLanguage)?.label || values.aiResponseLanguage;
    const count = new Set(values.keyterms.split(/[,\n]/).map(t => t.trim()).filter(Boolean)).size;
    return (
        <details className="group border-t border-border-subtle pt-3">
            <summary className="list-none flex items-center gap-2 cursor-pointer text-[13px] font-semibold py-1">
                <Languages size={15} className="text-text-secondary shrink-0" />
                Speech &amp; language
                <span className="ml-auto min-w-0 text-xs font-normal text-text-secondary truncate">{answerLabel}{count > 0 && ' · ' + count + (count === 1 ? ' term' : ' terms')}</span>
                <ChevronDown size={14} className="shrink-0 text-text-secondary group-open:rotate-180" />
            </summary>
            <div className="grid grid-cols-2 gap-3 mt-3">
                {(['sttLanguageInterviewer', 'sttLanguage'] as const).map(key => (
                    <label key={key} className="min-w-0">
                        <span className={fieldLabel}>{key === 'sttLanguage' ? 'I speak' : 'Interviewer speaks'}</span>
                        <select className={field} value={values[key]} onChange={e => onChange({ [key]: e.target.value })}>
                            {key === 'sttLanguageInterviewer' && <option value="">Same as me</option>}
                            {values[key] && !speech.some(s => s.key === values[key]) && <option value={values[key]}>{values[key]}</option>}
                            {speech.map(s => <option key={s.key} value={s.key}>{s.label}</option>)}
                        </select>
                    </label>
                ))}
                <label className="col-span-2">
                    <span className={fieldLabel}>Answer language</span>
                    <select className={field} value={values.aiResponseLanguage} onChange={e => onChange({ aiResponseLanguage: e.target.value })}>
                        {!answers.some(l => l.code === values.aiResponseLanguage) && <option value={values.aiResponseLanguage}>{answerLabel}</option>}
                        {answers.map(l => <option key={l.code} value={l.code}>{l.code === 'auto' ? 'Match question' : l.label}</option>)}
                    </select>
                </label>
                <label className="col-span-2">
                    <span className={fieldLabel}>Recognition terms · separate with commas</span>
                    <textarea className={field + ' resize-y'} rows={2} value={values.keyterms} onChange={e => onChange({ keyterms: e.target.value })} placeholder="Names, acronyms and technical terms" />
                </label>
                {count > 100 && <p role="alert" className="col-span-2 text-xs text-red-500">Use at most 100 terms.</p>}
            </div>
        </details>
    );
}
