import { EnumSelect } from './EnumSelect';
import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Check, ChevronDown, ChevronLeft, ChevronRight, ClipboardCheck, GitCompareArrows, Maximize2, Minimize2, Quote, Undo2 } from 'lucide-react';
import type { FormulaEvidence } from '../../shared/formula-review';
import { changedCharacters, compareTurnFiles, type ReviewHunk, type ReviewRow, type ReviewSide } from '../../shared/turn-review-diff';
import { readVerificationCases } from '../../shared/verification-cases';
import { api } from '../api';
import type { VerificationRow } from '../hooks/useVerifications';
import { useTranslation } from '../i18n';
import { VerifyPanel } from './VerifyPanel';
import { RoundAudit } from './RoundAudit';
import { FeatureDialog } from './FeatureDialog';
import { TurnEdits } from './TurnEdits';
import { ReviewEditorMenu, type ReviewEditorNotice } from './ReviewEditorMenu';
import { ReviewFollowUp, type ReviewCitation } from './ReviewFollowUp';
import { ReviewEvidencePanel, formulaLines, type ReviewEvidenceDetail, type ReviewVersions } from './ReviewEvidence';
import './turn-review.css';

type ReviewFile = { id: string; path: string; kind: 'added' | 'edited' | 'deleted'; revertedAt?: string | null; reviewed: string[]; revertedHunks: string[] };
type FileDetail = { before: string | null; after: string | null };
type ReviewData = { round?: {
  files: { status: string; root?: string | null; changes: ReviewFile[] };
  formulaEvidence?: FormulaEvidence[];
} };
type LineSelection = { side: ReviewSide; first: number; last: number };
type Position = 'first' | 'last' | 'formula' | number;
type DiffLayout = 'split' | 'inline';
type ReviewSection = { start: number; end: number; fold?: true; hunk?: number };
type HunkAction = 'accept' | 'unaccept' | 'revert';
type OpenDetails = (detail: ReviewEvidenceDetail, trigger: HTMLButtonElement) => void;

const LONG_FILE = 160;
const LONG_LINE = 120;
const CONTEXT_LINES = 3;
const BLOCK_SIZE = 160;
const MAX_QUOTED_CHANGE_LINES = 160;
const EVIDENCE_MIN = 24;
const EVIDENCE_DEFAULT = 33;
const EVIDENCE_MAX = 56;
const SIDES: ReviewSide[] = ['before', 'after'];
const fileStatuses = ['pending', 'history', 'no-workspace', 'unavailable', 'overlap', 'partial'] as const;

async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await api.get(path, { signal });
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}

function readSelection(panes: HTMLElement | null): LineSelection | undefined {
  const selection = window.getSelection();
  if (!panes || !selection || selection.isCollapsed || !selection.rangeCount) return;
  const range = selection.getRangeAt(0);
  const lineOf = (node: Node) => (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>('[data-review-line]');
  const start = lineOf(range.startContainer);
  const end = lineOf(range.endContainer);
  if (!start || !end || !panes.contains(start) || !panes.contains(end)) return;
  const side = start.closest<HTMLElement>('[data-review-side]')?.dataset.reviewSide;
  if (!side || side !== end.closest<HTMLElement>('[data-review-side]')?.dataset.reviewSide) return;
  if (start !== end && Array.from(panes.querySelectorAll('[data-review-fold][aria-expanded="false"]')).some(fold => range.intersectsNode(fold))) return;
  const first = Number(start.dataset.reviewLine);
  const endLine = Number(end.dataset.reviewLine);
  const endCode = end.querySelector('code');
  const prefix = document.createRange();
  if (endCode) {
    prefix.selectNodeContents(endCode);
    prefix.setEnd(range.endContainer, range.endOffset);
  }
  return { side: side as ReviewSide, first, last: endLine > first && !prefix.toString() ? endLine - 1 : endLine };
}

function fileDimensions(file?: FileDetail) {
  let lines = 0;
  let wide = false;
  for (const text of [file?.before, file?.after]) {
    if (!text) continue;
    const source = text.split(/\r\n|\n|\r/);
    lines = Math.max(lines, source.length);
    wide ||= source.some(line => line.length > LONG_LINE);
  }
  return { expanded: lines > LONG_FILE || wide, layout: wide ? 'inline' as const : 'split' as const };
}

function reviewSections(rowCount: number, hunks: ReviewHunk[]): ReviewSection[] {
  const sections: ReviewSection[] = [];
  function addGap(start: number, end: number, leading: number, trailing: number) {
    if (end <= start) return;
    if (end - start <= leading + trailing + 1) { sections.push({ start, end }); return; }
    if (leading) sections.push({ start, end: start + leading });
    sections.push({ start: start + leading, end: end - trailing, fold: true });
    if (trailing) sections.push({ start: end - trailing, end });
  }
  let end = 0;
  hunks.forEach((hunk, index) => {
    addGap(end, hunk.start, index ? CONTEXT_LINES : 0, CONTEXT_LINES);
    sections.push({ start: hunk.start, end: hunk.end, hunk: index });
    end = hunk.end;
  });
  addGap(end, rowCount, CONTEXT_LINES, 0);
  return sections;
}

function hunkLineRange(rows: ReviewRow[], hunk: ReviewHunk) {
  const block = rows.slice(hunk.start, hunk.end);
  const side = block.some(row => row.after) ? 'after' : 'before';
  const lines = block.flatMap(row => row[side]?.number ?? []);
  return lines.length > 1 ? `${lines[0]}–${lines.at(-1)}` : lines[0];
}

function DiffCode({ row, side }: { row: ReviewRow; side: ReviewSide }) {
  const line = row[side];
  const opposite = row[side === 'before' ? 'after' : 'before'];
  if (!line) return null;
  const parts = row.changed && opposite && line.text.length + opposite.text.length < 4_000
    ? changedCharacters(line.text, opposite.text) : undefined;
  return <code>{parts ? <>{parts[0]}{parts[1] && <mark>{parts[1]}</mark>}{parts[2]}</> : line.text || '\u00a0'}</code>;
}

const ReviewBlock = memo(function ReviewBlock({ rows, start, end, layout, lazy, citation, locatedLine }: {
  rows: ReviewRow[];
  start: number;
  end: number;
  layout: DiffLayout;
  lazy: boolean;
  citation?: LineSelection;
  locatedLine?: number;
}) {
  const [loaded, setLoaded] = useState(!lazy);
  const placeholder = useRef<HTMLDivElement>(null);
  const ready = loaded || locatedLine !== undefined;

  useEffect(() => {
    const element = placeholder.current;
    if (!element) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) { setLoaded(true); observer.disconnect(); }
    }, { root: element.closest('.turn-review-scroll'), rootMargin: '400px 0px' });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ready]);

  const block = rows.slice(start, end);
  if (!ready) {
    const replacements = layout === 'inline' ? block.filter(row => row.changed && row.before && row.after).length : 0;
    return <div ref={placeholder} aria-hidden="true" style={{ height: (block.length + replacements) * 24 }} />;
  }

  return <>{block.map((row, index) => {
    const inline = layout === 'inline';
    const sides = inline ? (row.changed ? SIDES.filter(side => row[side]) : ['after'] as const) : SIDES;
    return <div key={start + index} className={inline ? undefined : 'turn-review-split-row'}>
      {sides.map(side => {
        const number = row[side]?.number;
        const cited = citation?.side === side && number !== undefined && number >= citation.first && number <= citation.last;
        const located = side === 'after' && locatedLine !== undefined && number === locatedLine;
        return <div key={side} className="turn-review-line" data-review-line={number} data-review-cited={cited || undefined}
          data-review-located={located || undefined}
          data-review-side={side} data-review-tone={row.changed && row[side] ? side : undefined}>
        {inline && <span className="turn-review-line-number" aria-hidden="true">{(!row.changed || side === 'before') && row.before?.number}</span>}
        <span className="turn-review-line-number" aria-hidden="true">{(!inline || side === 'after') && row[side]?.number}</span>
        {inline && <span className="turn-review-inline-sign" aria-hidden="true">{row.changed && (side === 'before' ? '−' : '+')}</span>}
        <DiffCode row={row} side={side} />
        </div>;
      })}
    </div>;
  })}</>;
});

function scrollToChange(view: HTMLElement | null, index: number) {
  const anchor = view?.querySelector(`[data-review-hunk="${index}"]`);
  if (!view || !anchor) return view?.scrollTop ?? 0;
  const target = view.scrollTop + anchor.getBoundingClientRect().top - view.getBoundingClientRect().top - 78;
  view.scrollTop = index === 0 && target < 90 ? 0 : target;
  return view.scrollTop;
}

function ReviewDivider({ evidenceId }: { evidenceId: string }) {
  const { t } = useTranslation();
  const handle = useRef<HTMLDivElement>(null);
  const drag = useRef({ x: 0, width: 0, ratio: EVIDENCE_DEFAULT });
  const [ratio, setRatio] = useState(EVIDENCE_DEFAULT);

  useLayoutEffect(() => {
    if (!handle.current) return;
    setRatio(parseFloat(getComputedStyle(handle.current).getPropertyValue('--turn-review-evidence-width')) || EVIDENCE_DEFAULT);
  }, []);

  function resize(value: number) {
    const next = Math.round(Math.min(EVIDENCE_MAX, Math.max(EVIDENCE_MIN, value)));
    handle.current?.closest<HTMLElement>('.turn-review-dialog')?.style.setProperty('--turn-review-evidence-width', `${next}%`);
    setRatio(next);
  }

  return <div ref={handle} role="separator" aria-orientation="vertical" aria-controls={evidenceId}
    aria-label={t('chat.review.resizeEvidence')} aria-valuenow={ratio} aria-valuemin={EVIDENCE_MIN} aria-valuemax={EVIDENCE_MAX}
    tabIndex={0} className="turn-review-divider" title={t('chat.review.resizeEvidenceHint')}
    onPointerDown={event => {
      const workspace = event.currentTarget.parentElement;
      if (event.button !== 0 || !workspace?.clientWidth) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      workspace.dataset.reviewResizing = 'true';
      drag.current = { x: event.clientX, width: workspace.clientWidth, ratio };
    }} onPointerMove={event => {
      if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
      const { x, width, ratio } = drag.current;
      resize(ratio + (x - event.clientX) / width * 100);
    }} onLostPointerCapture={event => {
      event.currentTarget.parentElement?.removeAttribute('data-review-resizing');
    }} onDoubleClick={() => resize(EVIDENCE_DEFAULT)} onKeyDown={event => {
      const widths: Record<string, number> = { ArrowLeft: ratio + 2, ArrowRight: ratio - 2, Home: EVIDENCE_MIN, End: EVIDENCE_MAX };
      const value = widths[event.key];
      if (value === undefined) return;
      event.preventDefault();
      resize(value);
    }} />;
}

function VerificationSummary({ checks, versions, onDetails, detailsOpen }: {
  checks: VerificationRow[];
  versions?: ReviewVersions;
  onDetails: OpenDetails;
  detailsOpen: boolean;
}) {
  const { t } = useTranslation();
  const captured = checks.filter(check => check.workspace_version && check.workspace_version !== 'unstable');
  const matching = versions?.current && versions.current === versions.snapshot
    ? captured.filter(check => check.workspace_version === versions.current) : [];
  const failed = matching.filter(check => check.status !== 'pass');
  const stale = captured.find(check => versions?.current && check.workspace_version !== versions.current);
  const different = captured.find(check => versions?.current && versions.snapshot && check.workspace_version === versions.current);
  const state = !checks.length ? 'empty' : matching.length ? (failed.length ? 'fail' : 'pass') :
    captured.length && !versions ? 'checking' : stale ? 'stale' : different ? 'different' :
    checks.some(check => check.workspace_version === 'unstable') ? 'unstable' : 'unknown';
  const selected = failed.at(-1) ?? matching.at(-1) ?? stale ?? different ?? checks.at(-1);
  const version = selected?.workspace_version === 'unstable' ? undefined : selected?.workspace_version?.slice(0, 8);
  const cases = useMemo(() => readVerificationCases(selected?.output ?? null), [selected?.output]);
  const caseCount = selected && !selected.output_truncated && (state === 'pass' || state === 'fail') ? cases.length : 0;
  const failedCases = caseCount ? cases.filter(item => item.status === 'fail').length : 0;
  const output = selected?.status === 'pass' && state === 'pass'
    ? selected.output?.trim().split(/\r?\n/).at(-1)?.slice(0, 200) : undefined;
  return <section className="turn-review-verification" data-review-verdict={state}>
    <h3>{t('chat.review.verification')}</h3>
    <strong role="status">{state === 'pass' ? <Check size={15} aria-hidden="true" /> : null} {t(`chat.review.result.${state}`)}</strong>
    {matching.length > 0 && <p>{t('chat.review.checkedCount', { passed: matching.length - failed.length, total: matching.length })}
      {matching.length < checks.length && <>，{t('chat.review.otherChecks', { count: checks.length - matching.length })}</>}
    </p>}
    {selected && <button type="button" className="turn-review-detail-trigger turn-review-verify-trigger" aria-expanded={detailsOpen}
      data-review-failed-cases={failedCases || undefined}
      onClick={event => onDetails({ kind: 'verification', check: selected }, event.currentTarget)}>
      {caseCount === 0 ? t('chat.review.verificationDetails') : failedCases ? t('chat.review.casesFailed', { count: failedCases }) :
        t('chat.review.casesPassed', { count: caseCount })}
      <ChevronRight size={14} aria-hidden="true" />
    </button>}
    {output && !caseCount && <p data-review-test-summary>{output}</p>}
    {version && <p className="turn-review-version">{t('chat.review.testedVersion')} <code>{version}</code></p>}
  </section>;
}

function FileComparison({ file, detail, fileUrl, evidence, position, previousFile, nextFile, onPosition, onDecision, onQuote, summary,
  expanded, layout, onLayout, citation, onDetails, inspection, versions, onCloseDetails }: {
  file: ReviewFile;
  detail: FileDetail;
  fileUrl: string;
  evidence: FormulaEvidence[];
  position: Position;
  previousFile?: () => void;
  nextFile?: () => void;
  onPosition: (index: number) => void;
  onDecision: (key: string, action: HunkAction) => Promise<void>;
  onQuote?: (citation: ReviewCitation) => void;
  summary: ReactNode;
  expanded: boolean;
  layout: DiffLayout;
  onLayout: (layout: DiffLayout) => void;
  citation?: ReviewCitation;
  onDetails: OpenDetails;
  inspection?: ReviewEvidenceDetail;
  versions?: ReviewVersions;
  onCloseDetails: () => void;
}) {
  const { t } = useTranslation();
  const { rows, source, hunks, aligned } = useMemo(() => compareTurnFiles(detail.before, detail.after), [detail]);
  const sections = useMemo(() => reviewSections(rows.length, hunks), [rows.length, hunks]);
  const formulas = evidence.filter(entry => entry.path === file.path && entry.endLine <= source.after.length);
  const related = (start: number, end: number, entry: FormulaEvidence) => rows.slice(start, end)
    .some(row => row.after && row.after.number >= entry.startLine && row.after.number <= entry.endLine);
  const [active, setActive] = useState(() => Math.max(0, Math.min(hunks.length - 1, typeof position === 'number' ? position :
    position === 'last' ? hunks.length - 1 : position === 'first' ? 0 :
      hunks.findIndex(hunk => formulas.some(entry => related(hunk.start, hunk.end, entry))))));
  const current = hunks[active];
  const activeIndex = useRef(active);
  const lastScroll = useRef(0);
  const [expandedFolds, setExpandedFolds] = useState<Set<number>>(() => new Set());
  const [selected, setSelected] = useState<LineSelection>();
  const [editorStatus, setEditorStatus] = useState<ReviewEditorNotice>();
  const [confirmation, setConfirmation] = useState<string>();
  const [deciding, setDeciding] = useState<string>();
  const [decisionError, setDecisionError] = useState<{ key: string; action: HunkAction }>();
  const [expandedEvidence, setExpandedEvidence] = useState<boolean>();
  const [located, setLocated] = useState<{ index: number; line: number }>();
  const scrollport = useRef<HTMLDivElement>(null);
  const panes = useRef<HTMLDivElement>(null);
  const cancelRevertButton = useRef<HTMLButtonElement>(null);
  const evidenceId = useId();
  const formula = current && formulas.find(entry => related(current.start, current.end, entry));
  const targetFormula = inspection?.kind === 'verification' ? formula ?? (formulas.length === 1 ? formulas[0] : undefined) : undefined;
  const targetIndex = targetFormula ? rows.findIndex(row => row.changed && row.after &&
    row.after.number >= targetFormula.startLine && row.after.number <= targetFormula.endLine) : -1;
  const targetLine = rows[targetIndex]?.after?.number;
  const showEvidence = !expanded || (expandedEvidence ?? (formulas.length > 0));
  const hasReverts = !!file.revertedAt || !!file.revertedHunks?.length;
  const afterHeading = t(hasReverts ? 'chat.review.afterSnapshot' : 'chat.review.after');

  useLayoutEffect(() => {
    if (confirmation) cancelRevertButton.current?.focus({ preventScroll: true });
  }, [confirmation]);

  useLayoutEffect(() => {
    lastScroll.current = scrollToChange(scrollport.current, activeIndex.current);
  }, [expanded, layout]);

  useLayoutEffect(() => {
    const view = scrollport.current;
    const row = view?.querySelector('[data-review-located]');
    if (!located || !view || !row) return;
    const bounds = view.getBoundingClientRect();
    const line = row.getBoundingClientRect();
    const header = view.firstElementChild?.getBoundingClientRect().height ?? 0;
    const contextAbove = Math.max(0, (bounds.height - header - line.height) / 2);
    view.scrollTop += line.top - bounds.top - header - contextAbove;
    lastScroll.current = view.scrollTop;
    view.focus({ preventScroll: true });
  }, [located, layout, expanded]);

  useLayoutEffect(() => {
    const view = scrollport.current;
    if (!citation || !view) return;
    const cited = view.querySelector('[data-review-cited]');
    if (!cited) return;
    const bounds = view.getBoundingClientRect();
    const line = cited.getBoundingClientRect();
    const header = view.firstElementChild?.getBoundingClientRect().height ?? 0;
    const top = line.top - bounds.top - header;
    const bottom = line.bottom - bounds.bottom;
    if (top < 0 || bottom > 0) {
      view.scrollTop += top < 0 || line.height >= bounds.height - header ? top : bottom;
      lastScroll.current = view.scrollTop;
    }
  }, [citation, expanded, layout]);

  useEffect(() => {
    const sync = () => setSelected(readSelection(panes.current));
    document.addEventListener('selectionchange', sync);
    return () => document.removeEventListener('selectionchange', sync);
  }, []);

  function navigate(index: number) {
    if (index < 0) { previousFile?.(); return; }
    if (index >= hunks.length) { nextFile?.(); return; }
    if (selected) window.getSelection()?.removeAllRanges();
    setLocated(undefined);
    activate(index);
    lastScroll.current = scrollToChange(scrollport.current, index);
  }

  function activate(index: number) {
    if (index === activeIndex.current) return;
    activeIndex.current = index;
    setActive(index);
    onPosition(index);
  }

  function syncScroll(view: HTMLElement) {
    const top = view.scrollTop;
    if (hunks.length < 2 || top === lastScroll.current) return;
    lastScroll.current = top;
    if (view.scrollHeight - view.clientHeight - top <= 1) { activate(hunks.length - 1); return; }
    const readingTop = view.getBoundingClientRect().top + Math.min(100, view.clientHeight / 3);
    let index = 0;
    for (const [i, anchor] of view.querySelectorAll('[data-review-hunk]').entries()) {
      if (anchor.getBoundingClientRect().top > readingTop) break;
      index = i;
    }
    activate(index);
  }

  function toggleFold(start: number) {
    setExpandedFolds(previous => {
      const next = new Set(previous);
      if (next.has(start)) next.delete(start);
      else next.add(start);
      return next;
    });
  }

  async function decide(key: string, action: HunkAction) {
    if (deciding) return;
    setConfirmation(undefined);
    setDecisionError(undefined);
    setDeciding(key);
    if (action === 'revert') scrollport.current?.focus({ preventScroll: true });
    try { await onDecision(key, action); }
    catch { setDecisionError({ key, action }); }
    finally { setDeciding(undefined); }
  }

  function cancelRevert() {
    setConfirmation(undefined);
    scrollport.current?.focus({ preventScroll: true });
  }

  function quote() {
    const focused = current && rows.slice(current.start, Math.min(current.end, current.start + MAX_QUOTED_CHANGE_LINES));
    const selection = readSelection(panes.current) ?? selected;
    const side = selection?.side ?? (focused?.some(row => row.after) ? 'after' : 'before');
    const numbers = focused?.map(row => row[side]?.number).filter((value): value is number => value !== undefined);
    const first = selection?.first ?? numbers?.[0];
    const last = selection?.last ?? numbers?.at(-1);
    if (!onQuote || first === undefined || last === undefined) return;
    const code = source[side].slice(first - 1, last).map((text, index) => `${first + index} | ${text}`).join('\n');
    const location = `${file.path}:${first}${last > first ? `–${last}` : ''} (${t(`chat.review.${side}`)})`;
    onQuote({ fileId: file.id, side, first, last, code, location });
  }

  function openFormula(entry: FormulaEvidence, trigger: HTMLButtonElement) {
    const first = rows.findIndex(row => row.after?.number === entry.startLine);
    const last = rows.findIndex(row => row.after?.number === entry.endLine);
    const before = aligned && first >= 0 && last >= first ? rows.slice(first, last + 1).flatMap(row =>
      row.before ? [`${row.before.number} | ${row.before.text}`] : []).join('\n') : '';
    const after = source.after.slice(entry.startLine - 1, entry.endLine)
      .map((text, offset) => `${entry.startLine + offset} | ${text}`).join('\n');
    onDetails({ kind: 'formula', formula: entry, before, after }, trigger);
  }

  function locateFormula() {
    if (targetLine === undefined) return;
    const index = hunks.findIndex(hunk => targetIndex >= hunk.start && targetIndex < hunk.end);
    if (index >= 0) activate(index);
    setLocated({ index: targetIndex, line: targetLine });
    onCloseDetails();
  }

  const side = selected?.side ?? (detail.after === null ? 'before' : 'after');
  const line = selected?.first ?? rows.find((row, index) => index >= (current?.start ?? 0) && row[side])?.[side]?.number ?? 1;

  return <>
    <div className="turn-review-toolbar">
      <div className="turn-review-navigation" aria-label={t('chat.review.navigation')} role="group">
        <button type="button" className="tc-icon-btn" title={t('chat.review.prevChange')} aria-label={t('chat.review.prevChange')}
          disabled={!previousFile && active === 0} onClick={() => navigate(active - 1)}><ChevronLeft size={17} /></button>
        <span aria-live="polite" data-review-position>{t('chat.review.changePosition', { index: hunks.length ? active + 1 : 0, count: hunks.length })}</span>
        <button type="button" className="tc-icon-btn" title={t('chat.review.nextChange')} aria-label={t('chat.review.nextChange')}
          disabled={!nextFile && active + 1 >= hunks.length} onClick={() => navigate(active + 1)}><ChevronRight size={17} /></button>
      </div>
      {onQuote && <button type="button" className="tc-btn-secondary" disabled={!current && !selected}
        onMouseDown={event => event.preventDefault()} onClick={quote}><Quote size={14} aria-hidden="true" />
        {t(selected ? 'chat.review.ask' : 'chat.review.askChange')}</button>}
      <div className="turn-review-layout" role="group" aria-label={t('chat.review.layout')}>
        {(['split', 'inline'] as const).map(mode => <button key={mode} type="button" aria-pressed={layout === mode}
          className="tc-btn-secondary" onClick={() => {
            if (selected) window.getSelection()?.removeAllRanges();
            onLayout(mode);
          }}>{t(`chat.review.layout.${mode}`)}</button>)}
      </div>
      {expanded && <button type="button" className="tc-btn-secondary" aria-expanded={showEvidence}
        onClick={() => setExpandedEvidence(!showEvidence)}>{t('chat.review.toggleEvidence')}</button>}
      <ReviewEditorMenu filePath={file.path} fileUrl={fileUrl} location={{ side, line }} onNotice={setEditorStatus} />
    </div>
    {editorStatus && <p role="status">{t(`chat.review.editor.${editorStatus}`)}</p>}
    <div className="turn-review-workspace" data-review-evidence={showEvidence ? 'shown' : 'hidden'}>
      <section className="turn-review-code">
        {!aligned && <p role="status">{t('chat.review.unaligned')}</p>}
        {aligned && current?.end === 0 && <p role="status">{t('chat.review.invisible')}</p>}
        <div className="turn-review-scroll" ref={scrollport} data-review-layout={layout} tabIndex={0}
          aria-label={t(`chat.review.layout.${layout}`)} onScroll={event => syncScroll(event.currentTarget)}>
          {layout === 'inline' ? <div className="turn-review-heading turn-review-inline-heading" aria-hidden="true">
            <span title={t('chat.review.before')}>{t('chat.review.oldLine')}</span><span title={afterHeading}>{t('chat.review.newLine')}</span>
            {hasReverts && <small>{afterHeading}</small>}
          </div> : <div className="turn-review-heading turn-review-split-row">
            {SIDES.map(side => <h3 key={side}>{side === 'after' ? afterHeading : t('chat.review.before')}</h3>)}
          </div>}
          <div className="turn-review-lines" ref={panes}>
            {sections.map(({ start, end, fold, hunk }) => {
              const unfolded = expandedFolds.has(start);
              const count = end - start;
              const block = hunk === undefined ? undefined : hunks[hunk];
              const accepted = !!block && file.reviewed.includes(block.key);
              const reverted = !!block && (!!file.revertedAt || file.revertedHunks?.includes(block.key));
              const range = block && hunkLineRange(rows, block);
              const confirming = !!block && confirmation === block.key;
              const failure = decisionError?.key === block?.key ? decisionError : undefined;
              return <div key={`${start}:${end}:${hunk ?? ''}`} data-review-hunk={hunk} data-review-active={hunk === active || undefined}
                data-review-decision={block ? reverted ? 'reverted' : accepted ? 'accepted' : 'pending' : undefined}
                onPointerDown={hunk === undefined ? undefined : () => activate(hunk)}>
                {block && <div className="turn-review-hunk-bar" aria-busy={deciding === block.key || undefined}
                  onKeyDown={event => {
                    if (event.key === 'Escape' && confirming) { event.preventDefault(); event.stopPropagation(); cancelRevert(); }
                  }}>
                  <span>{range === undefined ? t('chat.review.fileChange') : t('chat.review.hunkLines', { lines: range })}</span>
                  {reverted ? <span className="turn-review-hunk-result" role="status"><Undo2 size={14} aria-hidden="true" />{t('chat.review.reverted')}</span> :
                    confirming ? <div className="turn-review-hunk-actions">
                      <span>{t('chat.review.confirmRevertHint')}</span>
                      <button ref={cancelRevertButton} type="button" className="tc-btn-secondary" onClick={cancelRevert}>{t('chat.review.cancelRevert')}</button>
                      <button type="button" className="tc-btn-secondary turn-review-revert-confirm" disabled={!!deciding}
                        onClick={() => void decide(block.key, 'revert')}>{t('chat.review.confirmRevert')}</button>
                    </div> : <div className="turn-review-hunk-actions">
                      <button type="button" className="tc-btn-secondary" aria-pressed={accepted} disabled={!!deciding}
                        title={accepted ? t('chat.review.unacceptHunk') : undefined}
                        onClick={() => void decide(block.key, accepted ? 'unaccept' : 'accept')}>
                        <Check size={14} aria-hidden="true" />{t(accepted ? 'chat.review.acceptedHunk' : 'chat.review.acceptHunk')}</button>
                      {aligned && <button type="button" className="tc-btn-secondary" disabled={!!deciding}
                        onClick={() => { setDecisionError(undefined); setConfirmation(block.key); }}>
                        <Undo2 size={14} aria-hidden="true" />{t('chat.review.revertHunk')}</button>}
                    </div>}
                  {failure && <p className="turn-review-hunk-error" role="alert">{t(failure.action === 'revert' ? 'chat.review.revertFailed' : 'chat.review.markFailed')}</p>}
                </div>}
                {fold && <button type="button" className="turn-review-fold" data-review-fold aria-expanded={unfolded}
                  onClick={() => toggleFold(start)}>
                  {unfolded ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
                  {t(unfolded ? 'chat.review.foldContext' : 'chat.review.unfoldContext', { count })}
                </button>}
                {(!fold || unfolded) && Array.from({ length: Math.ceil(count / BLOCK_SIZE) }, (_, index) => {
                  const blockStart = start + index * BLOCK_SIZE;
                  const blockEnd = Math.min(end, blockStart + BLOCK_SIZE);
                  const locatedLine = located && located.index >= blockStart && located.index < blockEnd ? located.line : undefined;
                  return <ReviewBlock key={blockStart} rows={rows} start={blockStart} end={blockEnd}
                    layout={layout} lazy={index > 0} citation={citation} locatedLine={locatedLine} />;
                })}
              </div>;
            })}
          </div>
        </div>
      </section>
      {showEvidence && <><ReviewDivider evidenceId={evidenceId} /><aside id={evidenceId} className="turn-review-evidence">
        {formula && <section className="turn-review-formula" data-review-formula>
          <h3><button type="button" className="turn-review-detail-trigger" aria-expanded={inspection?.kind === 'formula'}
            onClick={event => openFormula(formula, event.currentTarget)}>{t('chat.review.basis')}<ChevronRight size={14} aria-hidden="true" /></button></h3>
          <p className="turn-review-location">{t('chat.review.formulaLocation', { lines: formulaLines(formula) })}</p>
          <p className="turn-review-basis-preview">{formula.basis}</p>
        </section>}
        {summary}
      </aside></>}
      {inspection && <ReviewEvidencePanel detail={inspection} versions={versions} onClose={onCloseDetails}
        formulaTarget={targetLine === undefined ? undefined : { path: file.path, line: targetLine, onLocate: locateFormula }} />}
    </div>
  </>;
}

export function TurnReviewButton({ sessionId, messageId, roundId, pending, hasSnapshot, auditFiles, cwd, rows, onUpdated, onAsk }: {
  sessionId: string;
  messageId: string;
  roundId?: string;
  pending: boolean;
  hasSnapshot: boolean;
  auditFiles?: boolean;
  cwd?: string;
  rows: VerificationRow[];
  onUpdated: () => void;
  onAsk?: (text: string) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<ReviewData>();
  const [fileId, setFileId] = useState('');
  const [position, setPosition] = useState<Position>('formula');
  const [detail, setDetail] = useState<{ id: string; value: FileDetail }>();
  const [failed, setFailed] = useState(false);
  const [fileFailed, setFileFailed] = useState(false);
  const [versions, setVersions] = useState<ReviewVersions>();
  const [workspaceRevision, setWorkspaceRevision] = useState(0);
  const [expandedPreference, setExpandedPreference] = useState<boolean>();
  const [layoutPreference, setLayoutPreference] = useState<DiffLayout>();
  const [citation, setCitation] = useState<ReviewCitation>();
  const [inspection, setInspection] = useState<ReviewEvidenceDetail>();
  const [logsVisited, setLogsVisited] = useState(false);
  const detailTrigger = useRef<HTMLButtonElement | null>(null);
  const reviewBody = useRef<HTMLDivElement>(null);
  const savedPositions = useRef(new Map<string, number>());
  const path = `/api/sessions/${encodeURIComponent(sessionId)}/turn-records`;
  const params = new URLSearchParams({ messageId });
  if (roundId) params.set('roundId', roundId);
  const roundUrl = `${path}?${params}`;
  const versionUrl = `${path}/review-version?${params}`;
  const round = data?.round;
  const files = round?.files.changes ?? [];
  const fileIndex = files.findIndex(item => item.id === fileId);
  const file = files[fileIndex];
  const dimensions = useMemo(() => fileDimensions(detail?.value), [detail]);
  const expanded = expandedPreference ?? dimensions.expanded;
  const layout = layoutPreference ?? dimensions.layout;
  const fileUrl = fileId ? `${path}/files/${encodeURIComponent(fileId)}` : '';
  const latestCheck = rows.at(-1)?.id;
  const trackWorkspace = rows.some(row => row.workspace_version && row.workspace_version !== 'unstable');

  useEffect(() => {
    if (!open || (auditFiles && !hasSnapshot)) return;
    const controller = new AbortController();
    void getJson<ReviewData>(roundUrl, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setFailed(false);
      setData(result);
      setFileId(previous => {
        const changes = result.round?.files.changes ?? [];
        return changes.find(item => item.id === previous)?.id ??
          changes.find(item => result.round?.formulaEvidence?.some(entry => entry.path === item.path))?.id ?? changes[0]?.id ?? '';
      });
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [open, roundUrl, pending, auditFiles, hasSnapshot]);

  useEffect(() => {
    if (!open || !fileUrl) return;
    const controller = new AbortController();
    void getJson<FileDetail>(fileUrl, controller.signal).then(result => {
      if (!controller.signal.aborted) setDetail({ id: fileId, value: result });
    }).catch(() => { if (!controller.signal.aborted) setFileFailed(true); });
    return () => controller.abort();
  }, [open, fileId, fileUrl]);

  useEffect(() => {
    if (!open || !trackWorkspace) return;
    const controller = new AbortController();
    let busy = false;
    const refresh = async () => {
      if (busy || document.visibilityState === 'hidden') return;
      busy = true;
      try {
        const result = await getJson<ReviewVersions>(versionUrl, controller.signal);
        if (!controller.signal.aborted) setVersions(previous => previous && previous.current === result.current &&
          previous.snapshot === result.snapshot ? previous : result);
      } catch { if (!controller.signal.aborted) setVersions({ current: null, snapshot: null }); }
      finally { busy = false; }
    };
    void refresh();
    const timer = window.setInterval(refresh, 5_000);
    window.addEventListener('focus', refresh);
    return () => { controller.abort(); window.clearInterval(timer); window.removeEventListener('focus', refresh); };
  }, [open, versionUrl, trackWorkspace, latestCheck, workspaceRevision]);

  useLayoutEffect(() => {
    const body = reviewBody.current;
    if (open && body && document.activeElement === document.body) body.focus({ preventScroll: true });
  }, [open, detail?.id]);

  function choose(id: string, entry: Position = savedPositions.current.get(id) ?? 'formula') {
    if (fileId === id) return;
    setPosition(entry);
    setFileFailed(false);
    setFileId(id);
    setInspection(undefined);
  }

  function openDetails(detail: ReviewEvidenceDetail, trigger: HTMLButtonElement) {
    detailTrigger.current = trigger;
    setInspection(detail);
  }

  function closeDetails() {
    setInspection(undefined);
    detailTrigger.current?.focus({ preventScroll: true });
    detailTrigger.current = null;
  }

  async function decide(key: string, action: HunkAction) {
    const reverting = action === 'revert';
    const response = await api.post(`${fileUrl}/${reverting ? 'revert' : 'review-mark'}`, {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(reverting ? { key, confirmation: `${fileId}:${key}` } : { key, reviewed: action === 'accept' }),
    });
    if (!response.ok) throw new Error(String(response.status));
    setData(previous => {
      if (!previous?.round) return previous;
      const { round: oldRound } = previous;
      const changes = oldRound.files.changes.map(item => item.id !== fileId ? item : {
        ...item,
        reviewed: action === 'accept' ? [...new Set([...item.reviewed, key])] : item.reviewed.filter(value => value !== key),
        revertedHunks: reverting ? [...new Set([...(item.revertedHunks ?? []), key])] : item.revertedHunks,
      });
      return { ...previous, round: { ...oldRound, files: { ...oldRound.files, changes } } };
    });
    if (reverting) {
      setVersions(undefined);
      setWorkspaceRevision(previous => previous + 1);
    }
  }

  const status = fileStatuses.find(value => value === (round?.files.status ?? 'history'));
  const title = t(hasSnapshot ? 'chat.review.title' : auditFiles ? 'chat.audit.title' : 'chat.review.verificationOnly');
  const summary = <VerificationSummary checks={rows} versions={versions} onDetails={openDetails} detailsOpen={inspection?.kind === 'verification'} />;
  const standaloneSummary = !files.length && rows.length > 0 && <div className="turn-review-summary-only">
    {summary}
    {inspection && <ReviewEvidencePanel detail={inspection} versions={versions} onClose={closeDetails} />}
  </div>;
  function openReview(id?: string) {
    setFileId(id ?? '');
    setDetail(undefined);
    setData(undefined);
    setPosition(id ? savedPositions.current.get(id) ?? 'first' : 'formula');
    setFailed(false); setFileFailed(false); setVersions(undefined); setOpen(true);
  }
  const trigger = <button type="button" className="tc-act-btn" data-round-audit={messageId}
    title={title} aria-label={title} aria-haspopup="dialog" onClick={() => openReview(fileId)}>
    <ClipboardCheck size={16} aria-hidden="true" />
  </button>;
  return <>
    {roundId ? <TurnEdits key={roundId} url={path + '/edits/' + encodeURIComponent(roundId)}
      messageId={messageId} pending={pending} revision={workspaceRevision}
      fallback={<button type="button" className="tc-verify-bar w-fit" data-turn-review={messageId}
        onClick={() => openReview(fileId)}><GitCompareArrows size={14} aria-hidden="true" />
        <span className="tc-verify-title">{t('chat.edits.review')}</span></button>}
      onOpen={openReview} onUpdated={onUpdated} /> : trigger}
    {open && <FeatureDialog title={title} closeOnEscape={!inspection} onClose={() => {
      closeDetails(); setOpen(false); setCitation(undefined); setLogsVisited(false);
    }}
      expanded={expanded} width={hasSnapshot ? 1000 : 520}>
      <div className="clab-feature-body turn-review-dialog" data-turn-review-dialog data-review-expanded={expanded || undefined} ref={reviewBody} tabIndex={-1}
        onKeyDown={event => {
          if (event.key !== 'Escape' || !inspection) return;
          event.stopPropagation();
          closeDetails();
        }}>
        {failed && <p className="clab-feature-status" role="alert">{t('chat.review.failed')}</p>}
        {!data && !failed && hasSnapshot && <p className="clab-feature-status" role="status">{t('chat.review.loading')}</p>}
        {data && status && hasSnapshot && <p className="clab-feature-status" role="status">{t(`chat.review.status.${status}`)}</p>}
        {data && !files.length && hasSnapshot && !status && <p className="clab-feature-status">{t('chat.review.empty')}</p>}
        {files.length > 0 && <div className="turn-review-files">
          <EnumSelect label={t('chat.review.files')} size="field" value={fileId} onChange={choose}
            options={files.map(item => ({
              value: item.id, hint: item.path,
              label: [item.path, t(item.revertedAt ? 'chat.review.reverted' : `chat.review.kind.${item.kind}`),
                item.reviewed.length && t('chat.review.reviewedCount', { count: item.reviewed.length }),
                !item.revertedAt && item.revertedHunks?.length && t('chat.review.revertedCount', { count: item.revertedHunks.length }),
              ].filter(Boolean).join('，'),
            }))} />
          <div className="turn-review-file-actions">
            <span data-review-progress>{t('chat.review.fileCount', { count: files.length })}，{t('chat.review.reviewedCount', { count: files.reduce((sum, item) => sum + item.reviewed.length, 0) })}</span>
            <button type="button" className="tc-btn-secondary" onClick={() => setExpandedPreference(!expanded)}>
              {expanded ? <Minimize2 size={14} aria-hidden="true" /> : <Maximize2 size={14} aria-hidden="true" />}
              {t(expanded ? 'chat.review.exitExpanded' : 'chat.review.expand')}
            </button>
          </div>
        </div>}
        {file && fileFailed && <p role="alert">{t('chat.review.failed')}</p>}
        {file && detail?.id !== file.id && !fileFailed && <p role="status">{t('chat.review.loading')}</p>}
        {file && detail?.id === file.id && <FileComparison key={file.id} file={file} detail={detail.value} fileUrl={fileUrl}
          evidence={round?.formulaEvidence ?? []} position={position} onPosition={index => savedPositions.current.set(file.id, index)}
          previousFile={files[fileIndex - 1] ? () => choose(files[fileIndex - 1].id, 'last') : undefined}
          nextFile={files[fileIndex + 1] ? () => choose(files[fileIndex + 1].id, 'first') : undefined}
          onDecision={decide} onQuote={onAsk ? setCitation : undefined} summary={summary}
          citation={citation?.fileId === file.id ? citation : undefined}
          onDetails={openDetails} inspection={inspection} versions={versions} onCloseDetails={closeDetails}
          expanded={expanded} layout={layout} onLayout={setLayoutPreference} />}
        {onAsk && citation && <ReviewFollowUp citation={citation} busy={pending} onSend={onAsk} onClose={() => setCitation(undefined)} />}
        {auditFiles ? <RoundAudit sessionId={sessionId} messageId={messageId} cwd={cwd} rows={rows}
          onUpdated={onUpdated} resultDetails={standaloneSummary} /> : standaloneSummary}
        {!auditFiles && round && (files.length > 0 || rows.length > 0) && <details className="turn-review-logs"
          onToggle={event => { if (event.currentTarget.open) setLogsVisited(true); }}>
          <summary><ChevronDown size={15} aria-hidden="true" /> {t(rows.length ? 'chat.review.logs' : 'chat.verify.run')}</summary>
          {logsVisited && <VerifyPanel sessionId={sessionId} messageId={messageId} cwd={round.files.root ?? undefined}
            rows={rows} onUpdated={onUpdated} defaultExpanded embedded />}
        </details>}
      </div>
    </FeatureDialog>}
  </>;
}
