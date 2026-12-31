import { researchRegister, renderResearchReport } from './research-evidence.js';
import { pendingResearchDecision, type ResearchProgress, type ResearchTaskStatus } from '../shared/research-queue.js';

// Use whole sentences. A shortened claim can lose a qualifier, unit or negation.
function takeaway(raw = '', maxSentences = 2) {
  const paragraph = raw.split(/\r?\n/).map(line => line.trim())
    .find(line => line && !/^(?:#|\||>|~~~|\x60\x60\x60)/.test(line));
  if (!paragraph) return '';
  const plain = paragraph.replace(/\[\[(?:S\d+(?:\.\d+)?|A-[\w-]+)\]\]/gi, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\*\*|__|\x60/g, '')
    .replace(/^[-*+]\s+/, '').replace(/\s+([，。！？,.!?])/g, '$1').trim();
  const sentences = plain.match(/.+?(?:[。！？]|[.!?](?=\s|$)|$)/gu) ?? [];
  const first = sentences[0] ?? '';
  if (first.length > 300) return '';
  const second = maxSentences > 1 ? sentences[1] ?? '' : '';
  return (first.length + second.length <= 190 ? first + second : first).trim();
}

/** Derive the handoff from saved evidence. Never quote a pending replacement as a finding. */
export function researchDelivery(progress: ResearchProgress, status: ResearchTaskStatus, stopReason?: string): string | undefined {
  if (status === 'running') return;
  const { review, reportDraft: draft, lanes, experimentIssue } = progress;
  if (status === 'complete' && progress.directAnswer) {
    const register = researchRegister(lanes, progress.sourceRevisions, progress.experiment);
    const text = renderResearchReport(progress.directAnswer, register.sources, true);
    return [text, review?.nextStep].filter(Boolean).join('\n\n');
  }
  const accepted = draft?.accepted && draft.through === lanes.length;
  const evidence = lanes.flatMap(lane => lane.failed ? [] : lane.evidence.sources);
  const currentReview = review?.through === lanes.length ? review : undefined;
  const revision = accepted && (draft.revisionSummary || draft.changes?.slice(0, 4).map(edit =>
    edit.after ? '“' + edit.before + '”已改为“' + edit.after + '”。' + edit.reason : '已删去“' + edit.before + '”。' + edit.reason
  ).join('\n\n'));
  const finding = revision || (accepted && takeaway(draft.body)) ||
    (evidence.length && (currentReview?.summary || takeaway(currentReview?.assessment, 1) || takeaway(evidence[0].finding))) || '';
  const decision = pendingResearchDecision(progress);
  if (decision) return finding || undefined; // The actual question follows the answer in a single interactive form.

  const issue = experimentIssue || draft?.issue;
  // Older runs only recorded the checkpoint in the draft issue.
  const outOfCalls = /下一轮可直接复核|调用上限/.test(issue ?? '');
  const limit = stopReason || (outOfCalls ? '本轮已达到调用上限。' : undefined);
  const paragraphs: string[] = [];
  // A one-sentence answer is already in the conversation with its source link.
  const repeatsReport = status === 'complete' && accepted &&
    draft.body.replace(/\[\[S\d+(?:\.\d+)?\]\]/gi, '').replace(/\s+([，。！？,.!?])/g, '$1').trim() === finding;
  if (finding && !repeatsReport) paragraphs.push(finding);
  if (status === 'interrupted') {
    paragraphs.push('研究中断了，已经查到的材料会保留到下次继续。');
  } else if (outOfCalls) {
    const count = draft?.candidate?.blocks.length;
    paragraphs.push(count ? `修订稿还有 ${count} 个段落待复核。回复“继续研究”就能接着核对这几处修订。`
      : '报告还在草稿阶段。回复“继续研究”就能接着复核报告。');
  } else if (issue) {
    paragraphs.push(issue);
  } else if (progress.pausedForEvidence) {
    if (!finding) paragraphs.push(currentReview?.summary || currentReview?.assessment || '现有材料不足以确定结论。');
  } else if (!evidence.length && !accepted) {
    paragraphs.push('这轮还没取得可引用的原文，暂时无法给出可靠结论。');
  } else if (!draft) {
    paragraphs.push('已保存查到的材料，报告还没写完。');
  } else if (!accepted) {
    paragraphs.push('报告尚未通过复核，结论仍需核实。');
  }

  // A direction worth exploring does not itself authorize another search.
  const followUp = currentReview?.followUp?.split('；', 1)[0].trim();
  const next = !revision && (currentReview?.nextStep || (followUp && takeaway(followUp)));
  if (next && next !== finding) {
    paragraphs.push(currentReview?.nextStep ? next : '想继续深入的话，建议先' + next.replace(/[。.]?$/, '。'));
  } else if (!evidence.length && !accepted && !issue) {
    paragraphs.push(takeaway(lanes.at(-1)?.evidence.gaps) || '可以补充原文材料，或回复“继续研究”换个方向查证。');
  }
  if (limit && status === 'partial') paragraphs.push(limit);
  return paragraphs.join('\n\n') || undefined;
}
