import clabAssistantLogo from '../assets/agent-logos/clab-assistant.svg';
import { AgentAvatar } from './AgentAvatar';
import { accentLogoFor, useAccentPreset } from '../accentPreset';

export function ClabAvatar({ name, tileSize }: { name: string; tileSize?: number }) {
  const [accent] = useAccentPreset();
  return <AgentAvatar name={name} src={accent === 'graphite' ? clabAssistantLogo : accentLogoFor(accent)} tileSize={tileSize} showTooltip={false} />;
}
