import { modelLogoKey } from '../agentLogos';
import { AgentAvatar } from './AgentAvatar';
import { parseModelRouteValue } from '../../shared/model-route';
import { jimengAuto, jimengChoice } from '../../shared/jimeng';

export function ModelAvatar({ id, name = id, provider, agentId, size = 20 }: {
  id: string;
  name?: string;
  provider?: string;
  agentId?: string;
  size?: number;
}) {
  const nativeId = jimengChoice(id)?.id ?? id;
  const icon = id === jimengAuto ? agentId : modelLogoKey(nativeId, name, provider, agentId);
  let fallback;
  if (!icon && agentId) {
    // 新档位保留闪电轮廓，用本地首字母区分。仅绘制一个字符，不加载远程头像。
    const label = (parseModelRouteValue(nativeId)?.modelId ?? nativeId).split(/[/:]/).pop()?.trim();
    const initial = label?.match(/^[a-z]/i)?.[0].toUpperCase();
    if (label && initial && !/^(?:unknown|default|none|null|undefined)$/i.test(label)) {
      // 设计系统 §4 的单图例外。闪电右下留出开口，首字母嵌在轮廓内。
      fallback = <svg data-model-initial={initial} width={size} height={size} viewBox="0 0 24 24"
        className="block" aria-hidden="true" fill="currentColor">
        <path d="M11 19.4 9.3 21V14H4.2L14 3v6.5h5.3L17 12" fill="none" stroke="currentColor"
          strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
        <text x="17.5" y="22" textAnchor="middle" fontSize="11" fontWeight="800" fontFamily="system-ui">{initial}</text>
      </svg>;
    }
  }
  return <AgentAvatar kind="model" name={name} icon={icon} fallback={fallback} tileSize={size} showTooltip={false} noTile />;
}
