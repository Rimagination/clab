import clabAssistantLogo from '../assets/agent-logos/clab-assistant.svg';
import { AgentAvatar } from './AgentAvatar';
import { accentLogoFor, useAccentPreset } from '../accentPreset';

export function ClabAvatar({ name }: { name: string }) {
  const [accent] = useAccentPreset();
  return <AgentAvatar name={name} src={accent === 'graphite' ? clabAssistantLogo : accentLogoFor(accent)} showTooltip={false} />;
}
