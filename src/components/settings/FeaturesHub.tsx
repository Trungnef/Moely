import { useState } from 'react';
import { ArrowUpRight, Layers, UserSearch, X, type LucideIcon } from 'lucide-react';
import ModesSettings from './ModesSettings';

type FeaturesHubProps = {
  onClose: () => void;
  onOpenProfile: (profileId?: string) => void;
  onOpenNativelyAPI?: () => void;
};

/**
 * One entry of the Features panel. A feature either renders inside the panel
 * (panel) or opens a screen of its own (open). New features are added here.
 */
type Feature = {
  id: string;
  title: string;
  description: string;
  icon: LucideIcon;
  panel?: (props: FeaturesHubProps) => JSX.Element;
  open?: (props: FeaturesHubProps) => void;
};

const FEATURES: Feature[] = [
  {
    id: 'modes',
    title: 'Modes',
    description: 'Manage conversation templates, instructions and reference files.',
    icon: Layers,
    panel: (props) => (
      <ModesSettings
        embedded
        onClose={props.onClose}
        onOpenProfile={props.onOpenProfile}
        onOpenNativelyAPI={props.onOpenNativelyAPI}
      />
    ),
  },
  {
    id: 'interview-profiles',
    title: 'Interview profiles',
    description: 'Manage job and scholarship profiles.',
    icon: UserSearch,
    open: (props) => props.onOpenProfile(),
  },
];

/** The launcher's Features panel: the app's tools in one place, Modes first. */
export default function FeaturesHub(props: FeaturesHubProps) {
  const [selectedId, setSelectedId] = useState(FEATURES[0].id);
  const selected = FEATURES.find(f => f.id === selectedId) ?? FEATURES[0];

  return (
    <div className="h-full w-full bg-bg-main text-text-primary flex flex-col">
      <div className="h-14 shrink-0 border-b border-border-subtle px-5 flex items-center justify-between bg-bg-surface/70">
        <div className="min-w-0">
          <h2 className="text-[15px] font-semibold tracking-tight">Features</h2>
          <p className="text-[11px] text-text-tertiary mt-0.5 truncate">{selected.description}</p>
        </div>
        <button onClick={props.onClose} className="w-8 h-8 rounded-lg flex items-center justify-center text-text-tertiary hover:text-text-primary hover:bg-bg-input shrink-0" aria-label="Close">
          <X size={16} />
        </button>
      </div>

      <div className="flex min-h-0 flex-1">
        <nav className="w-48 shrink-0 border-r border-border-subtle bg-bg-sidebar p-2.5 flex flex-col gap-1" aria-label="Features">
          {FEATURES.map(f => {
            const Icon = f.icon;
            const isSelected = f.id === selected.id;
            return (
              <button
                key={f.id}
                onClick={() => (f.open ? f.open(props) : setSelectedId(f.id))}
                className={`w-full text-left rounded-lg px-3 py-2 flex items-center gap-2.5 border transition-colors ${isSelected ? 'bg-bg-item-active border-border-muted text-text-primary' : 'border-transparent text-text-secondary hover:text-text-primary hover:bg-bg-input'}`}
                aria-current={isSelected ? 'page' : undefined}
              >
                <Icon size={15} className="shrink-0" />
                <span className="text-xs font-semibold truncate flex-1">{f.title}</span>
                {f.open && <ArrowUpRight size={12} className="shrink-0 text-text-tertiary" />}
              </button>
            );
          })}
        </nav>
        <div className="flex-1 min-w-0 min-h-0">
          {selected.panel?.(props)}
        </div>
      </div>
    </div>
  );
}
