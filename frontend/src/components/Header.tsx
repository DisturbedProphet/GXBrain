import { RefreshCw, Square, SquarePen } from 'lucide-react';
import { useId, useLayoutEffect, useRef } from 'react';
import type { TabId } from '../lib/types';

export function Emblem({ size = 28 }: { size?: number }) {
  const id = useId();
  return (
    <svg width={size} height={size} viewBox="0 0 1024 1024" aria-hidden="true" className="emblem">
      <defs>
        <linearGradient id={`${id}-blade`} x1="222" y1="222" x2="802" y2="802" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#f8fcff" /><stop offset=".5" stopColor="#bae6fd" /><stop offset="1" stopColor="#38bdf8" />
        </linearGradient>
        <radialGradient id={`${id}-lens`} cx="50%" cy="38%" r="62%">
          <stop offset="0" stopColor="#f8fcff" /><stop offset=".45" stopColor="#bae6fd" /><stop offset="1" stopColor="#38bdf8" />
        </radialGradient>
      </defs>
      <circle cx="512" cy="512" r="212" fill="#15181b" stroke="white" strokeOpacity=".08" strokeWidth="4" />
      <g fill="none" stroke={`url(#${id}-blade)`} strokeWidth="52" strokeLinecap="round">
        <path d="M325.6 289.8 A290 290 0 0 1 698.4 289.8" />
        <path d="M797.6 461.6 A290 290 0 0 1 611.2 784.5" />
        <path d="M412.8 784.5 A290 290 0 0 1 226.4 461.6" />
      </g>
      <circle cx="512" cy="512" r="140" fill={`url(#${id}-lens)`} />
      <ellipse cx="512" cy="440" rx="74" ry="28" fill="white" opacity=".55" />
    </svg>
  );
}

export function MeterBars() {
  return <span className="meter-bars" aria-hidden="true"><i /><i /><i /></span>;
}

interface HeaderProps {
  tab: TabId;
  engine?: string;
  status: { label: string; tone: 'ok' | 'warn' | 'danger' | 'checking' };
  activity?: 'listening' | 'speaking';
  syncing: boolean;
  onActivity: () => void;
  onNew: () => void;
  onRefreshSchool: () => void;
}

export function Header({ tab, engine = 'Haiku 5.5', status, activity, syncing, onActivity, onNew, onRefreshSchool }: HeaderProps) {
  const pill = useRef<HTMLButtonElement>(null);
  const contents = useRef<HTMLSpanElement>(null);
  const label = activity === 'listening' ? 'Listening' : activity === 'speaking' ? 'Speaking' : status.label;

  useLayoutEffect(() => {
    if (!contents.current) return;
    const measure = () => pill.current?.style.setProperty('--pill-width', `${Math.ceil(contents.current!.getBoundingClientRect().width) + 24}px`);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(contents.current);
    return () => observer.disconnect();
  }, [label]);

  return (
    <header className="header">
      <div className="header-row">
        {tab === 'talk' ? <div className="header-brand"><Emblem /><strong>GXBrain</strong><span>{engine}</span></div>
          : <h1>{tab === 'lights' ? 'Lights' : tab === 'school' ? 'School' : 'Memory'}</h1>}
        <button ref={pill} className="activity-pill" data-tone={status.tone} onClick={onActivity}
          aria-label={activity === 'speaking' ? 'Stop speech' : activity === 'listening' ? 'Listening, go to Talk' : label}>
          <span ref={contents} className="activity-content">
            {activity ? <MeterBars /> : <i className="status-dot" />}
            {label}
            {activity === 'speaking' && <Square size={20} />}
          </span>
        </button>
        {tab === 'talk' && <button className="icon-btn header-action" aria-label="New conversation" onClick={onNew}><SquarePen size={20} /></button>}
        {tab === 'school' && <button className="icon-btn header-action" aria-label="Refresh school" aria-busy={syncing} onClick={onRefreshSchool}><RefreshCw size={20} /></button>}
      </div>
    </header>
  );
}
