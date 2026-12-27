import { Check, CircleAlert, Clock3 } from 'lucide-react';
import type { ReactNode } from 'react';
import './activity-avatar.css';

type Phase = 'idle' | 'starting' | 'thinking' | 'writing' | 'tool' | 'running' | 'approval' | 'question' | 'decision'
  | 'finished' | 'failed' | 'interrupted' | 'stopped' | 'unanswered' | 'paused' | 'reconnecting';

export function ActivityAvatar({ phase, children }: { phase?: Phase; children: ReactNode }) {
  const waiting = phase === 'approval' || phase === 'question' || phase === 'decision';
  const failed = phase === 'failed' || phase === 'interrupted';
  const Marker = waiting ? Clock3 : failed ? CircleAlert : phase === 'finished' ? Check : undefined;
  // An active run reports idle between blocks. Inactive rows omit phase.
  const visualPhase = phase === 'idle' || phase === 'starting' ? 'running' : phase;
  const tone = waiting ? 'wait' : failed ? 'error' : phase === 'finished' ? 'done' :
    phase === 'reconnecting' ? 'reconnecting' :
    ['running', 'thinking', 'tool', 'writing'].includes(visualPhase ?? '') ? 'working' : undefined;
  return <span className="activity-avatar" data-phase={visualPhase} data-activity={tone}>
    {children}
    {Marker && <span aria-hidden="true" className="activity-marker" data-tone={waiting ? 'wait' : failed ? 'error' : 'done'}>
      <Marker size={14} strokeWidth={1.75} />
    </span>}
  </span>;
}
