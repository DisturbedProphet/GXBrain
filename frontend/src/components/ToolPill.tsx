import { Brain, Check, ChevronDown, CircleAlert, Globe, GraduationCap, Lightbulb, LoaderCircle, Wrench } from 'lucide-react';
import { useState } from 'react';
import type { ToolTrace } from '../lib/types';

export interface TalkTool extends ToolTrace {
  offset: number;
  started: number;
  duration?: number;
}

function details(name: string) {
  if (name.includes('search') || name === 'read_page') return [Globe, 'Searching the web', 'Searched the web', 'Search failed'] as const;
  if (name.startsWith('fol_')) return [GraduationCap, 'Checking FanshaweOnline', 'Checked FanshaweOnline', 'FanshaweOnline check failed'] as const;
  if (name === 'lights' || name.startsWith('lights_')) return [Lightbulb, 'Adjusting room lights', 'Adjusted room lights', 'Lights action failed'] as const;
  if (name.startsWith('memory_') || name.includes('fact') || name.startsWith('recall')) return [Brain, 'Checking memory', 'Updated memory', 'Memory action failed'] as const;
  return [Wrench, 'Using a tool', 'Used a tool', 'Tool failed'] as const;
}

export const runningToolLabel = (name: string) => details(name)[1];

export function ToolPill({ tool }: { tool: TalkTool }) {
  const [open, setOpen] = useState(false);
  const [raw, setRaw] = useState(false);
  const [Icon, running, done, failed] = details(tool.name);
  const label = tool.status === 'running' ? `${running}…` : tool.status === 'done' ? done : failed;
  const entries = Object.entries(tool.arguments);
  return (
    <div className="tool" data-open={open || undefined} data-state={tool.status}>
      <button type="button" className="tool-pill" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon size={16} />{label}
        {tool.status === 'running' ? <LoaderCircle size={14} className="spin" /> :
          tool.status === 'done' ? <Check size={14} /> : <CircleAlert size={14} />}
        {tool.duration !== undefined && <small>{(tool.duration / 1000).toFixed(1)}s</small>}
        <ChevronDown size={14} className="tool-chevron" />
      </button>
      <div className="tool-expand" inert={!open}>
        <div>
          <div className="tool-detail">
            {entries.length > 0 && <><strong>Input</strong>
              {entries.length <= 3
                ? <dl>{entries.map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{typeof value === 'string' ? value : JSON.stringify(value)}</dd></div>)}</dl>
                : <pre>{JSON.stringify(tool.arguments, null, 2)}</pre>}
            </>}
            {tool.summary && <><strong>Result</strong><p>{tool.summary}</p></>}
            <button className="text-link" type="button" onClick={() => setRaw(!raw)}>{raw ? 'Hide raw' : 'Show raw'}</button>
            {raw && <pre>{JSON.stringify({ name: tool.name, input: tool.arguments, result: tool.summary }, null, 2)}</pre>}
          </div>
        </div>
      </div>
    </div>
  );
}
