import { AudioLines, Brain, GraduationCap, Lightbulb } from 'lucide-react';
import type { TabId } from '../lib/types';

const tabs = [
  { id: 'talk', label: 'Talk', Icon: AudioLines },
  { id: 'lights', label: 'Lights', Icon: Lightbulb },
  { id: 'school', label: 'School', Icon: GraduationCap },
  { id: 'memory', label: 'Memory', Icon: Brain },
] as const;

export function BottomDock({ active, due, onSelect }: { active: TabId; due: number; onSelect: (tab: TabId) => void }) {
  return (
    <nav className="dock" role="tablist" aria-label="Main navigation">
      <span className="dock-glow" aria-hidden="true" style={{ transform: `translateX(${100 * tabs.findIndex(({ id }) => id === active)}%)` }} />
      {tabs.map(({ id, label, Icon }, index) => (
        <button key={id} id={`tab-${id}`} role="tab" aria-selected={active === id} aria-controls={id}
          tabIndex={active === id ? 0 : -1} onClick={() => onSelect(id)}
          onKeyDown={(event) => {
            const destination = { ArrowLeft: (index + 3) % 4, ArrowRight: (index + 1) % 4, Home: 0, End: 3 }[event.key];
            if (destination === undefined) return;
            event.preventDefault();
            const next = tabs[destination].id;
            onSelect(next);
            document.getElementById(`tab-${next}`)?.focus();
          }}>
          <span className="dock-icon"><Icon size={24} />
            {id === 'school' && due > 0 && <span className="dock-badge" aria-label={`${due} due within 24 hours`}>{due}</span>}
          </span>
          {label}
        </button>
      ))}
    </nav>
  );
}
