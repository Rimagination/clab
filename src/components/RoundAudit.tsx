import { VerifyPanel, type VerifyPanelProps } from './VerifyPanel';
import { FileEvidencePanel } from './FileEvidencePanel';

/** 只在用户打开核对窗口后探测验证命令。文件内容仍由用户另行点击核对。 */
export function RoundAudit(props: VerifyPanelProps) {
  return (
    <div className="tc-round-audit-body" data-round-audit-body>
      <VerifyPanel {...props} />
      <FileEvidencePanel sessionId={props.sessionId} messageId={props.messageId} />
    </div>
  );
}
