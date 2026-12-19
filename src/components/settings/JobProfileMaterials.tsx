import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
    Briefcase, Building2, Check, Copy, FileText, HandCoins, ListChecks,
    Loader2, Search, StickyNote, Trash2, Upload, type LucideIcon,
} from 'lucide-react';
import { copyText } from '../../lib/copyText';
import type { CompanyDossier } from '../../../electron/services/companyResearch/types';

type Props = {
    onBusyChange: (busy: boolean) => void;
    onChanged: () => void;
    showGlobalNotes?: boolean;
};

type Result = { success: boolean; error?: string };
type Material = { filePath?: string; uploadedAt?: string };
type SearchHit = { title: string; snippet: string };
type SalaryRange = { min: number; max: number; currency: string; confidence: string };
type Negotiation = {
    salary_range?: SalaryRange;
    opening_line?: string;
    justification?: string;
    counter_offer_fallback?: string;
    negotiation_scripts?: { opening: string; anchoring: string; pushback_response: string; close: string };
    negotiation_strategy?: string[];
    counter_offer_suggestions?: string[];
};
type CareerState = {
    resume?: Material | null;
    jobDescription?: Material | null;
    status?: { profileMode: boolean };
    profile?: {
        skills?: string[];
        activeJD?: { title: string; company: string; technologies: string[] } | null;
        matchInsights?: {
            overlapSkills: string[];
            gapSkills: string[];
            interviewPreparation: string[];
            personalizedCareerAdvice: string[];
        };
    } | null;
    companyDossier?: CompanyDossier | null;
    negotiation?: Negotiation | null;
};

const button = 'inline-flex items-center justify-center gap-1.5 rounded-lg border border-border-subtle bg-bg-main px-2.5 py-1.5 text-xs font-medium text-text-primary hover:bg-bg-input transition-colors disabled:opacity-50 disabled:cursor-not-allowed';
const input = 'min-w-0 flex-1 bg-bg-main border border-border-subtle rounded-lg px-2.5 py-1.5 text-xs text-text-primary placeholder:text-text-tertiary focus:outline-none focus:border-accent-primary';

function check<T extends Result>(response: T): T {
    if (!response.success) throw new Error(response.error || 'Could not update the job profile.');
    return response;
}

function MaterialRow({ name, icon: Icon, file, busy, onUpload, onRemove }: {
    name: string; icon: LucideIcon; file?: Material | null; busy: boolean;
    onUpload: () => void; onRemove: () => void;
}) {
    const action = file ? 'Replace' : 'Upload';
    const uploadedAt = file?.uploadedAt ? new Date(file.uploadedAt) : null;
    const date = uploadedAt && Number.isFinite(uploadedAt.getTime()) ? uploadedAt.toLocaleDateString() : '';
    const fileName = file?.filePath?.split(/[\\/]/).pop() || 'Pasted text';
    return (
        <div className="flex items-center gap-3 px-3.5 py-2.5">
            <Icon size={16} className="text-text-secondary shrink-0" />
            <div className="flex-1 min-w-0">
                <div className="text-[13px] font-medium text-text-primary">{name}</div>
                {file && <div className="flex min-w-0 gap-1 text-[11px] text-text-secondary" title={file.filePath}>
                    <span className="truncate">{fileName}</span>
                    {date && <span className="shrink-0">· {date}</span>}
                </div>}
            </div>
            <button type="button" className={button} onClick={onUpload} aria-label={action + ' ' + name} title="PDF, DOCX or TXT">
                {busy ? <Loader2 size={13} className="animate-spin" /> : <Upload size={13} />}
                {action}
            </button>
            {file && (
                <button type="button" onClick={onRemove} title={'Remove ' + name} aria-label={'Remove ' + name}
                    className="rounded-lg p-1.5 text-text-secondary hover:bg-red-500/10 hover:text-red-500">
                    <Trash2 size={14} />
                </button>
            )}
        </div>
    );
}

function Field({ label, children }: { label: string; children?: ReactNode }) {
    if (!children) return null;
    return (
        <div className="space-y-1">
            <h5 className="text-xs font-semibold text-text-primary">{label}</h5>
            <div className="text-xs leading-relaxed text-text-secondary break-words">{children}</div>
        </div>
    );
}

function Items({ label, items }: { label: string; items?: string[] }) {
    if (!items?.length) return null;
    return <Field label={label}><ul className="list-disc pl-4 space-y-1">
        {items.map((item, i) => <li key={i}>{item}</li>)}
    </ul></Field>;
}

function Salary({ range }: { range: SalaryRange }) {
    return <p className="text-xs text-text-secondary">
        {range.currency} {range.min.toLocaleString()}–{range.max.toLocaleString()} · {range.confidence} confidence. Verify this estimate independently.
    </p>;
}

function ResearchResults({ dossier }: { dossier: CompanyDossier }) {
    const local = dossier.sources?.includes('Local Persona Engine');
    return (
        <div className="space-y-3">
            {local && <p className="text-xs text-text-secondary">Local suggestions based on your documents. No web sources were used.</p>}
            {!local && <Field label="Overview">{dossier.company_overview}</Field>}
            <Field label="Interview focus">{dossier.interview_focus}</Field>
            <Field label="Interview tips">{dossier.interview_insights}</Field>
            {!local && (
                <details>
                    <summary className="cursor-pointer text-xs font-medium text-text-primary">Company details and sources</summary>
                    <div className="mt-3 space-y-3">
                        <Field label="Products and services">{dossier.products_and_services?.join(', ')}</Field>
                        <Field label="Business model">{dossier.business_model}</Field>
                        <Field label="Hiring trends">{dossier.hiring_trends}</Field>
                        <Field label="Culture">{dossier.company_culture_summary}</Field>
                        <Items label="Competitors" items={dossier.competitors} />
                        <Items label="Recent news" items={dossier.recent_news} />
                        {dossier.evidence?.map((source, i) => {
                            const url = source.url;
                            if (!url || !/^https?:\/\//i.test(url)) return null;
                            return <button key={i} type="button" className="block text-left text-xs underline text-text-secondary break-words"
                                title={url} onClick={() => window.electronAPI.openExternal(url)}>{source.title}</button>;
                        })}
                    </div>
                </details>
            )}
            {dossier.salary_estimates?.map((range, i) => <Salary key={i} range={range} />)}
        </div>
    );
}

function NegotiationResults({ script }: { script: Negotiation }) {
    const [copied, setCopied] = useState('');
    const parts = [
        ['Opening', script.opening_line || script.negotiation_scripts?.opening],
        ['Justification', script.justification || script.negotiation_scripts?.anchoring || script.negotiation_strategy?.join(' ')],
        ['Counteroffer', script.counter_offer_fallback || script.negotiation_scripts?.pushback_response || script.counter_offer_suggestions?.join(' ')],
        ['Closing', script.negotiation_scripts?.close],
    ] as const;
    return (
        <div className="space-y-3">
            {script.salary_range && <Salary range={script.salary_range} />}
            {parts.map(([label, text]) => text && (
                <div key={label} className="flex items-start gap-2">
                    <div className="min-w-0 flex-1"><Field label={label}>{text}</Field></div>
                    <button type="button" className="flex items-center gap-1 text-xs text-text-secondary hover:text-text-primary"
                        aria-label={'Copy ' + label} onClick={async () => {
                            try { await copyText(text); setCopied(label); } catch { setCopied('error'); }
                        }}>
                        {copied === label ? <><Check size={12} /> Copied</> : <><Copy size={12} /> Copy</>}
                    </button>
                </div>
            ))}
            {copied === 'error' && <p role="alert">Could not copy the text.</p>}
        </div>
    );
}

type Tool = 'search' | 'match' | 'company' | 'negotiation' | 'notes';

export function JobProfileMaterials({ onBusyChange, onChanged, showGlobalNotes = false }: Props) {
    const api = window.electronAPI;
    const [state, setState] = useState<CareerState | null>(null);
    const [busy, setBusy] = useState('');
    const [error, setError] = useState('');
    const [tool, setTool] = useState<Tool | null>(null);
    const [query, setQuery] = useState('');
    const [results, setResults] = useState<SearchHit[] | null>(null);
    const [searching, setSearching] = useState(false);
    const [company, setCompany] = useState('');
    const [key, setKey] = useState('');
    const [hasKey, setHasKey] = useState<boolean | null>(null);
    const [notes, setNotes] = useState('');
    const [savedNotes, setSavedNotes] = useState<string | null>(null);
    const [reload, setReload] = useState(0);
    const mutating = useRef(false);

    useEffect(() => {
        let stale = false;
        api.profileState().then(result => {
            if (stale) return;
            const data = check(result);
            setState(data);
            const name = data.profile?.activeJD?.company;
            setCompany(name && name !== 'Target Company' ? name : '');
        }).catch(() => { if (!stale) setError('Could not load job documents.'); });
        if (showGlobalNotes) {
            api.profileGetNotes().then(result => {
                if (stale) return;
                const { content } = check(result);
                setNotes(content);
                setSavedNotes(content);
            }).catch(() => { if (!stale) setError('Could not load global notes.'); });
        }
        return () => { stale = true; };
    }, [api, reload, showGlobalNotes]);

    useEffect(() => {
        if (tool !== 'company' || hasKey !== null) return;
        let stale = false;
        api.getStoredCredentials().then(credentials => {
            if (!stale) setHasKey(!!credentials.hasTavilyKey);
        }).catch(() => { if (!stale) setError('Could not check the Tavily API key.'); });
        return () => { stale = true; };
    }, [api, hasKey, tool]);

    // All document actions share one live persona. Keep the profile fixed through the
    // file picker, the write, and the reload of any derived profile and match data.
    async function mutate(action: string, operation: () => Promise<Result | undefined>) {
        if (mutating.current) return;
        mutating.current = true;
        setBusy(action);
        setError('');
        onBusyChange(true);
        try {
            const result = await operation();
            if (!result) return;
            check(result);
            const updated = check(await api.profileState());
            setState(updated);
            if (action === 'cv' || action === 'jd') {
                const name = updated.profile?.activeJD?.company;
                setCompany(name && name !== 'Target Company' ? name : '');
                setTool(null);
            }
            setResults(null);
            onChanged();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not update job documents.');
        } finally {
            mutating.current = false;
            setBusy('');
            onBusyChange(false);
        }
    }

    const upload = (target: 'cv' | 'jd') => mutate(target, async () => {
        const choice = await api.profileSelectFile();
        if (choice.cancelled) return;
        if (!choice.filePath) throw new Error(choice.error || 'Could not open the file.');
        return target === 'cv' ? api.profileUploadResume(choice.filePath) : api.profileUploadJD(choice.filePath);
    });

    const remove = (target: 'cv' | 'jd') => {
        if (!confirm(target === 'cv' ? 'Remove the CV from this profile?' : 'Remove the job description and its company research and negotiation script?')) return;
        void mutate(target, () => target === 'cv' ? api.profileDelete() : api.profileDeleteJD());
    };

    async function search() {
        if (searching || !query.trim()) return;
        setSearching(true);
        setError('');
        try {
            const response = check(await api.profileSemanticSearch(query.trim(), 8));
            setResults(response.results ?? []);
        } catch { setError('Could not search these materials.'); }
        finally { setSearching(false); }
    }

    const profile = state?.profile;
    const jd = profile?.activeJD;
    const match = profile?.matchInsights;
    const tools: { id: Tool; label: string; icon: LucideIcon; visible: boolean }[] = [
        { id: 'notes', label: 'Global notes', icon: StickyNote, visible: showGlobalNotes },
        { id: 'search', label: 'Search', icon: Search, visible: !!profile },
        { id: 'match', label: 'Role match', icon: ListChecks, visible: !!jd && !!match },
        { id: 'company', label: 'Company', icon: Building2, visible: !!state?.jobDescription },
        { id: 'negotiation', label: 'Negotiation', icon: HandCoins, visible: !!jd },
    ];
    const visibleTools = tools.filter(item => item.visible);
    const showTool = visibleTools.some(item => item.id === tool);
    const hasFiles = !!(state?.resume || state?.jobDescription);

    return (
        <section aria-label="Job documents" className="min-w-0 text-xs text-text-primary">
            {error && <div className="flex items-center justify-between gap-2 mb-2 px-3 py-2 rounded-lg bg-red-500/10 text-red-600 dark:text-red-400 break-words" role="alert">
                {error}
                {!state && <button type="button" className={button} onClick={() => { setError(''); setReload(v => v + 1); }}>Retry</button>}
            </div>}
            {!state && !error && <p role="status" className="text-text-secondary">Loading job documents…</p>}
            {state && <fieldset disabled={!!busy} aria-busy={!!busy} className="min-w-0 rounded-xl border border-border-subtle bg-bg-item-surface divide-y divide-border-muted">
                <MaterialRow name="CV" icon={FileText} file={state.resume} busy={busy === 'cv'} onUpload={() => upload('cv')} onRemove={() => remove('cv')} />
                <MaterialRow name="Job description" icon={Briefcase} file={state.jobDescription} busy={busy === 'jd'} onUpload={() => upload('jd')} onRemove={() => remove('jd')} />
                {hasFiles && <div className="flex items-center justify-between gap-2 px-3.5 py-2.5">
                    <span id="job-use-files" className="font-medium">Use job documents in answers</span>
                    <button type="button" role="switch" aria-labelledby="job-use-files" aria-checked={!!state.status?.profileMode}
                        className={`relative w-8 h-[18px] rounded-full shrink-0 transition-colors ${state.status?.profileMode ? 'bg-accent-primary' : 'bg-bg-toggle-switch'}`}
                        onClick={() => mutate('mode', () => api.profileSetMode(!state.status?.profileMode))}>
                        <span className={`absolute top-0.5 left-0.5 w-3.5 h-3.5 rounded-full bg-white shadow-sm transition-transform ${state.status?.profileMode ? 'translate-x-3.5' : ''}`} />
                    </button>
                </div>}
                {!!visibleTools.length && <div className="flex flex-wrap gap-1 p-2">
                    {visibleTools.map(({ id, label, icon: Icon }) => (
                        <button type="button" key={id} aria-expanded={tool === id}
                            className={`inline-flex gap-1.5 items-center px-2 py-1.5 text-[11px] font-medium rounded-lg transition-colors ${tool === id ? 'text-text-primary bg-bg-input' : 'text-text-secondary hover:bg-bg-input hover:text-text-primary'}`}
                            onClick={() => { setTool(tool === id ? null : id); setError(''); }}>
                            <Icon size={13} /> {label}
                        </button>
                    ))}
                </div>}
                {showTool && <div className="space-y-3 p-3.5 bg-bg-input/30 rounded-b-xl break-words">
                    {tool === 'notes' && showGlobalNotes && <>
                        <label htmlFor="job-global-notes" className="font-medium">Notes for answers without a saved profile</label>
                        <textarea id="job-global-notes" className={input + ' block w-full min-h-24 resize-y'} value={notes} maxLength={4000}
                            disabled={savedNotes === null} onChange={e => setNotes(e.target.value)} />
                        <div className="flex items-center justify-between">
                            <span className="text-text-tertiary">{notes.length}/4000</span>
                            <button type="button" className={button} disabled={savedNotes === null || notes === savedNotes}
                                onClick={() => mutate('notes', async () => {
                                    const result = check(await api.profileSaveNotes(notes));
                                    setSavedNotes(notes);
                                    return result;
                                })}>{busy === 'notes' ? 'Saving…' : 'Save notes'}</button>
                        </div>
                    </>}
                    {tool === 'search' && <>
                        <form className="flex gap-2" onSubmit={e => { e.preventDefault(); void search(); }}>
                            <input type="search" aria-label="Search job documents" className={input} placeholder="Find a skill, project or company" value={query}
                                onChange={e => { setQuery(e.target.value); setResults(null); }} disabled={searching} />
                            <button type="submit" className={button} disabled={!query.trim() || searching}>{searching ? 'Searching…' : 'Search'}</button>
                        </form>
                        {results?.length === 0 && <p role="status" className="text-text-secondary">No matches found.</p>}
                        {results?.map((hit, index) => <Field key={index} label={hit.title}>{hit.snippet}</Field>)}
                        {!results && <Field label="Skills in your CV">{profile?.skills?.join(', ')}</Field>}
                    </>}
                    {tool === 'match' && <>
                        <Field label={jd?.title || 'Role'}>{[jd?.company, ...(jd?.technologies ?? [])].filter(Boolean).join(' · ')}</Field>
                        <Field label="Matching skills">{match?.overlapSkills?.join(', ')}</Field>
                        <Field label="Skills to prepare">{match?.gapSkills?.join(', ')}</Field>
                        <Items label="Interview preparation" items={match?.interviewPreparation} />
                        <Items label="Career advice" items={match?.personalizedCareerAdvice} />
                    </>}
                    {tool === 'company' && <>
                        <form className="flex gap-2" onSubmit={e => {
                            e.preventDefault();
                            if (company.trim()) void mutate('research', () => api.profileResearchCompany(company.trim()));
                        }}>
                            <input className={input} aria-label="Company name" placeholder="Company name" value={company} onChange={e => setCompany(e.target.value)} />
                            <button type="submit" className={button} disabled={!company.trim()}>{busy === 'research' ? 'Researching…' : 'Research company'}</button>
                        </form>
                        <details>
                            <summary className="cursor-pointer text-xs text-text-secondary">
                                {hasKey ? 'Tavily web search connected' : 'Local research · Set up Tavily web search'}
                            </summary>
                            <div className="flex gap-2 mt-2">
                                {hasKey ? <button type="button" className={button} onClick={() => {
                                    if (confirm('Remove the Tavily API key for all profiles?')) void mutate('key', async () => {
                                        const result = check(await api.setTavilyApiKey(''));
                                        setHasKey(false);
                                        return result;
                                    });
                                }}>Remove key</button> : <>
                                    <input type="password" aria-label="Tavily API key" placeholder="Tavily API key" autoComplete="off" className={input}
                                        value={key} onChange={e => setKey(e.target.value)} />
                                    <button type="button" className={button} disabled={!key.trim() || hasKey === null}
                                        onClick={() => mutate('key', async () => {
                                            const result = check(await api.setTavilyApiKey(key.trim()));
                                            setHasKey(true);
                                            setKey('');
                                            return result;
                                        })}>Save key</button>
                                </>}
                            </div>
                            {!hasKey && <button type="button" className="mt-2 text-xs text-text-secondary underline" onClick={() => api.openExternal('https://app.tavily.com/home')}>Get an API key</button>}
                        </details>
                        {state.companyDossier && <ResearchResults dossier={state.companyDossier} />}
                    </>}
                    {tool === 'negotiation' && <>
                        <button type="button" className={button} onClick={() => mutate('negotiation', () => api.profileGenerateNegotiation(!!state.negotiation))}>
                            {busy === 'negotiation' ? 'Generating…' : state.negotiation ? 'Regenerate script' : 'Generate negotiation script'}
                        </button>
                        {state.negotiation && <NegotiationResults script={state.negotiation} />}
                    </>}
                </div>}
            </fieldset>}
            {state && !hasFiles && <p className="mt-1.5 text-[11px] text-text-secondary">Supported formats include PDF, DOCX and TXT.</p>}
        </section>
    );
}
