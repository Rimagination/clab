import { modelLogoKey } from '../agentLogos';
import { AgentAvatar } from './AgentAvatar';

export function ModelAvatar({ id, name = id, provider, size = 20 }: {
  id: string;
  name?: string;
  provider?: string;
  size?: number;
}) {
  return <AgentAvatar kind="model" name={name} icon={modelLogoKey(id, name, provider)} tileSize={size} showTooltip={false} noTile />;
}
