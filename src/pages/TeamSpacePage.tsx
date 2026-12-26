import { useTheme } from '../hooks/useTheme';
import { SpaceBoard } from '../components/TeamSpace';

// Capture before the initial render, including React's strict-mode remount.
const space = location.pathname.split('/')[2];
let invite = new URLSearchParams(location.hash.slice(1)).get('invite') ?? '';
if (location.hash) history.replaceState(history.state, '', location.pathname);

export default function TeamSpacePage() {
  useTheme();
  return <main className="h-dvh overflow-auto bg-[var(--tc-surface-content)] text-[var(--td-text-color-primary)]">
    <div className="tc-chat-column">
      <SpaceBoard member endpoint={'/api/team-space/' + encodeURIComponent(space)}
        invite={invite} forget={() => { invite = ''; }} />
    </div>
  </main>;
}
