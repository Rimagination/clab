/**
 * A174：回答正文的证据、代码改动、表格与图表。
 *
 * 块的判定在 src/answer/renderPlan.ts，链接和文件见 AnswerResources。
 *   · 证据块 —— 命令输出折成单行摘要，可展开
 *   · 代码改动卡 —— 路径 + 行区间 + 增删行数，整卡可点
 *
 * 全部只用 `index.css` 里已有的令牌（`--tc-layer-*` / `--tc-edge` /
 * `--text-*` / `--font-mono`），浅深两套主题同一份样式，不写彩色。
 */
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { forwardBoundaryWheel } from './conversationWheel';
import { ArrowUpRight, Check, ChevronDown, Copy, FileText, Maximize2, X } from 'lucide-react';
import type { AnswerChartData, AnswerTableSegment, TableAlign } from '../answer/renderPlan';
import { isCitationLabel, MAX_TABLE_ROWS, sanitizeHttpUrl } from '../answer/renderPlan';
import { openAnswerLink } from '../answer/linkRouter';
import { tableClipboardFormats } from '../answer/tableClipboard';
import { copyText } from '../clipboard';
import { useTranslation } from '../i18n';
import { kbCellText, useKbAnswerReferences } from './kb/KbAnswerCitations';

/** preload 桥（浏览器开发态是 undefined） */
interface WindowBridge {
  openPath?: (path: string) => Promise<string>;
}

function openPathBridge(): WindowBridge['openPath'] {
  return (window as unknown as { clab?: WindowBridge }).clab?.openPath;
}

/** 卡片里的路径是「相对会话 cwd」的，主进程只接受绝对路径 */
function toAbsolutePath(filePath: string, cwd?: string | null): string | null {
  const normalized = filePath.replace(/\\/g, '/');
  if (/^[A-Za-z]:\//.test(normalized) || normalized.startsWith('/')) return normalized;
  if (!cwd) return null;
  return `${cwd.replace(/\\/g, '/').replace(/\/+$/, '')}/${normalized}`;
}

/* ── 证据块 ──────────────────────────────────────────────────────────── */

export function AnswerEvidence({
  command,
  output,
  lines,
  at,
}: {
  command: string;
  output: string;
  lines: number;
  at?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="tc-answer-evidence" data-answer-evidence data-open={open ? '1' : '0'}>
      <button
        type="button"
        className="tc-answer-evidence-head"
        data-answer-evidence-toggle
        aria-expanded={open}
        onClick={() => setOpen(v => !v)}
      >
        <ChevronDown size={13} className="tc-answer-evidence-caret" aria-hidden="true" />
        <span className="tc-answer-evidence-kicker">命令输出</span>
        <span className="tc-answer-evidence-cmd">{command}</span>
        <span className="tc-answer-evidence-meta">
          {at ? `${at} ` : ''}
          {lines} 行
        </span>
      </button>
      {open ? (
        <pre className="tc-answer-evidence-pre" data-answer-evidence-body>
          {output}
        </pre>
      ) : null}
    </div>
  );
}

/* ── 代码改动卡 ──────────────────────────────────────────────────────── */

export function AnswerCodeCard({
  path: filePath,
  from,
  to,
  added,
  removed,
  note,
  cwd,
}: {
  path: string;
  from: number;
  to: number;
  added: number;
  removed: number;
  note?: string;
  cwd?: string | null;
}) {
  const absolute = toAbsolutePath(filePath, cwd);
  const body = (
    <>
      <FileText size={15} aria-hidden="true" className="tc-answer-codecard-icon" />
      <span className="tc-answer-codecard-main">
        <span className="tc-answer-codecard-path">{filePath}</span>
        <span className="tc-answer-codecard-sub">
          <span className="tc-answer-codecard-range">
            L{from}–L{to}
          </span>
          <span className="tc-answer-codecard-diff">
            <span className="tc-answer-diff-add">+{added}</span>
            <span className="tc-answer-diff-del">−{removed}</span>
          </span>
          {note ? <span className="tc-answer-codecard-note">{note}</span> : null}
        </span>
      </span>
      <ArrowUpRight size={13} aria-hidden="true" className="tc-answer-codecard-arrow" />
    </>
  );

  const shared = {
    className: 'tc-answer-codecard',
    'data-answer-code-card': '1',
    'data-code-path': filePath,
    'data-code-range': `L${from}–L${to}`,
  } as const;

  // 拿不到绝对路径时不做假按钮：样式一致，但没有点击面
  if (!absolute) {
    return (
      <div {...shared} data-code-inert="1">
        {body}
      </div>
    );
  }
  return (
    <button
      {...shared}
      type="button"
      onClick={() => {
        void openPathBridge()?.(absolute);
      }}
    >
      {body}
    </button>
  );
}

/* ── 表格卡 ──────────────────────────────────────────────────────────── */
/*
 * 单元格支持链接、行内代码、粗体和斜体。这不是「再造一个
 * markdown 解析器」—— 表格本来就只由这几种行内元素构成，其余字符一律按
 * 纯文本交给 React 转义，因此**不存在 HTML 注入面**（没有 innerHTML）。
 * 单元格里的链接与正文行内链接走同一个 `openAnswerLink`（含协议白名单）。
 */

function renderCellText(text: string): ReactNode {
  const pieces = text.split(/(\b\d{4}-\d{2}-\d{2}\b[、，,]?|\b[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+\b)/g);
  if (pieces.length === 1) return text;
  return pieces.map((piece, index) => index % 2 === 0 ? piece : (
    <span key={index} className="tc-answer-table-value">{piece}</span>
  ));
}

function renderCell(raw: string, refs: ReturnType<typeof useKbAnswerReferences>, table?: AnswerTableSegment): ReactNode[] {
  const files = table?.files?.get(raw);
  if (files?.length) {
    const pieces: ReactNode[] = [];
    let cursor = 0;
    for (const link of files) {
      pieces.push(<span key={'before-' + link.from}>{renderCell(raw.slice(cursor, link.from), refs)}</span>);
      pieces.push(<a key={link.from} className="tc-answer-table-link" href={link.href}
        data-clab-file={link.index} data-file-line={link.line}>{renderCellText(link.label)}</a>);
      cursor = link.to;
    }
    pieces.push(<span key="tail">{renderCell(raw.slice(cursor), refs)}</span>);
    return pieces;
  }
  const prose = (text: string) => kbCellText(text, refs, renderCellText);
  // 末尾的裸 URL 也要给可点面：表格里贴文档地址很常见，退化成纯文本等于
  // 比正文少一种能力。伪协议没有对应的分支，因此不会出现可点面。
  const token = /\[([^\]]+)\]\(\s*(<[^>]+>|(?:[^\s()<>]|\([^()\s]*\))+)(?:\s+["'][^"']*["'])?\s*\)|`([^`]+)`|\*\*([^*]+)\*\*|(https?:\/\/[^\s`|<>()]+)|(?<!\\)\*([^*\r\n]+)\*|(?<![\w\\])_([^_\r\n]+)_(?!\w)/g;
  const nodes: ReactNode[] = [];
  let last = 0;
  let key = 0;
  let m: RegExpExecArray | null;
  while ((m = token.exec(raw))) {
    if (m.index > last) nodes.push(prose(raw.slice(last, m.index)));
    last = m.index + m[0].length;
    if (m[1] !== undefined) {
      // 只放行 http/https；伪协议退化成纯文本，不给可点面
      const url = sanitizeHttpUrl(m[2].replace(/^<|>$/g, ''));
      nodes.push(
        url ? (
          <a
            key={key++}
            className="tc-answer-table-link"
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            data-clab-url={url}
            data-clab-citation={isCitationLabel(m[1]) ? '1' : undefined}
            onClick={ev => {
              ev.preventDefault();
              ev.stopPropagation();
              void openAnswerLink(url);
            }}
          >
            {renderCellText(m[1])}
          </a>
        ) : (
          renderCellText(m[1])
        ),
      );
    } else if (m[3] !== undefined) {
      const singleValue = !/\s/.test(m[3]);
      nodes.push(
        <code key={key++} className={singleValue ? 'tc-answer-table-code tc-answer-table-value' : 'tc-answer-table-code'}>
          {singleValue ? m[3] : renderCellText(m[3])}
        </code>,
      );
    } else if (m[4] !== undefined) {
      nodes.push(<strong key={key++}>{prose(m[4])}</strong>);
    } else if (m[5] !== undefined) {
      const trail = /[.,;:!?，。；：！？]+$/.exec(m[5])?.[0] ?? '';
      const visible = trail ? m[5].slice(0, -trail.length) : m[5];
      const url = sanitizeHttpUrl(visible);
      if (url) {
        nodes.push(
          <a
            key={key++}
            className="tc-answer-table-link"
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            data-clab-url={url}
            onClick={ev => {
              ev.preventDefault();
              ev.stopPropagation();
              void openAnswerLink(url);
            }}
          >
            {visible}
          </a>,
        );
        if (trail) nodes.push(trail);
      } else {
        nodes.push(m[5]);
      }
    } else if (m[6] !== undefined || m[7] !== undefined) {
      nodes.push(<em key={key++}>{prose(m[6] ?? m[7])}</em>);
    } else {
      nodes.push(m[0]);
    }
  }
  if (last < raw.length) nodes.push(prose(raw.slice(last)));
  return nodes;
}

function alignOf(align: TableAlign): TableAlign {
  return align === 'right' || align === 'center' ? align : 'left';
}

function AnswerTableGrid({ table, rows, noteId }: { table: AnswerTableSegment; rows: string[][]; noteId: string }) {
  const refs = useKbAnswerReferences();
  return (
    <table aria-describedby={table.note ? noteId : undefined}>
      <thead data-answer-table-head>
        <tr>
          {table.header.map((cell, ci) => (
            <th key={ci} scope="col" data-align={alignOf(table.align[ci])} data-numeric={table.numeric[ci] ? '1' : '0'}>
              {renderCell(cell, refs, table)}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row, ri) => (
          <tr key={ri}>
            {row.map((cell, ci) => (
              <td key={ci} data-align={alignOf(table.align[ci])} data-numeric={table.numeric[ci] ? '1' : '0'}
                data-first-col={ci === 0 ? '1' : undefined}>
                {renderCell(cell, refs, table)}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function AnswerTableCopyButton({ table, withLabel = false }: { table: AnswerTableSegment; withLabel?: boolean }) {
  const { t } = useTranslation();
  const [feedback, setFeedback] = useState<'copied' | 'failed' | null>(null);
  const label = t('chat.answer.tableCopy');
  const status = feedback === 'copied' ? t('chat.answer.tableCopied') : feedback === 'failed' ? t('chat.copy.failedClipboard') : '';
  useEffect(() => {
    if (!feedback) return;
    const reset = window.setTimeout(() => setFeedback(null), 2000);
    return () => window.clearTimeout(reset);
  }, [feedback]);

  async function copyTable() {
    const { text, html } = tableClipboardFormats(table);
    try {
      if (navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
        await navigator.clipboard.write([new ClipboardItem({
          'text/plain': new Blob([text], { type: 'text/plain' }),
          'text/html': new Blob([html], { type: 'text/html' }),
        })]);
        setFeedback('copied');
        return;
      }
    } catch {
      // Some browsers allow plain-text writes while blocking the rich clipboard.
    }
    setFeedback(await copyText(text) ? 'copied' : 'failed');
  }

  return <>
    <button type="button" aria-label={label} title={status || label} data-copy-state={feedback ?? undefined}
      className="tc-answer-table-copy" onClick={() => void copyTable()}>
      {feedback === 'copied' ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
      {withLabel && (status || label)}
    </button>
    <span className="sr-only" role="status">{status}</span>
  </>;
}

function AnswerTableDialog({ table, onClose }: { table: AnswerTableSegment; onClose: () => void }) {
  const { t } = useTranslation();
  const refs = useKbAnswerReferences();
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const noteId = useId();
  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
  }, []);

  return (
    <dialog ref={dialog} className="tc-answer-table-dialog" aria-labelledby={titleId} onClose={onClose}>
      <div className="tc-answer-table-dialog-head">
        <h2 id={titleId}>{t('chat.answer.table')}</h2>
        <div className="tc-answer-table-dialog-actions">
          <AnswerTableCopyButton table={table} withLabel />
          <button type="button" aria-label={t('chat.answer.tableClose')} onClick={() => dialog.current?.close()}>
            <X size={19} aria-hidden="true" />
          </button>
        </div>
      </div>
      <div className="tc-answer-table-scroll" tabIndex={0} role="region" aria-label={t('chat.answer.table')}>
        <AnswerTableGrid table={table} rows={table.rows} noteId={noteId} />
      </div>
      {table.note && <p className="tc-answer-table-note" id={noteId}>{renderCell(table.note, refs)}</p>}
    </dialog>
  );
}

export function AnswerTableCard({ table }: { table: AnswerTableSegment }) {
  const { t } = useTranslation();
  const refs = useKbAnswerReferences();
  const [expanded, setExpanded] = useState(false);
  const [showDialog, setShowDialog] = useState(false);
  const [overflow, setOverflow] = useState({ left: false, right: false });
  const scroll = useRef<HTMLDivElement>(null);
  const noteId = useId();
  const hintId = useId();
  const foldable = table.rows.length > MAX_TABLE_ROWS;
  const folded = foldable && !expanded;
  const visible = folded ? table.rows.slice(0, MAX_TABLE_ROWS) : table.rows;
  const canScroll = overflow.left || overflow.right;

  const measureOverflow = useCallback(() => {
    const element = scroll.current;
    if (!element) return;
    const left = element.scrollLeft > 1;
    const right = element.scrollWidth - element.clientWidth - element.scrollLeft > 1;
    setOverflow(previous => previous.left === left && previous.right === right ? previous : { left, right });
  }, []);

  useEffect(() => {
    const element = scroll.current;
    const grid = element?.querySelector('table');
    if (!element || !grid) return;
    const observer = new ResizeObserver(measureOverflow);
    observer.observe(element);
    observer.observe(grid);
    measureOverflow();
    const body = element.closest<HTMLElement>('[data-chat-scroll], [data-conversation-scroll]');
    const wheel = (event: WheelEvent) => forwardBoundaryWheel(event, element, body);
    if (body) element.addEventListener('wheel', wheel, { passive: false });
    return () => {
      observer.disconnect();
      element.removeEventListener('wheel', wheel);
    };
  }, [measureOverflow]);

  return (
    <div
      className="tc-answer-table"
      data-answer-table
      data-table-rows={table.rows.length}
      data-table-visible={visible.length}
      data-table-folded={folded ? '1' : '0'}
      data-table-long={foldable ? '1' : undefined}
    >
      <div className="tc-answer-table-viewport" data-scroll-left={overflow.left || undefined} data-scroll-right={overflow.right || undefined}>
        {canScroll && <span className="sr-only" id={hintId}>{t('chat.answer.tableScroll')}</span>}
        <div className="tc-answer-table-actions" data-answer-table-actions>
          <AnswerTableCopyButton table={table} />
          <button type="button" aria-haspopup="dialog" aria-label={t('chat.answer.tableOpen')} title={t('chat.answer.tableOpen')}
            onClick={() => setShowDialog(true)}>
            <Maximize2 size={16} aria-hidden="true" />
          </button>
        </div>
        <div ref={scroll} onScroll={measureOverflow} className="tc-answer-table-scroll" data-answer-table-scroll
          tabIndex={0} role="region" aria-label={t('chat.answer.table')} aria-describedby={canScroll ? hintId : undefined}>
          <AnswerTableGrid table={table} rows={visible} noteId={noteId} />
        </div>
      </div>
      {table.note && <p className="tc-answer-table-note" id={noteId}>{renderCell(table.note, refs)}</p>}
      {foldable ? (
        <button
          type="button"
          className="tc-answer-table-fold"
          data-answer-table-fold
          aria-expanded={expanded}
          onClick={() => setExpanded(v => !v)}
        >
          <ChevronDown size={14} aria-hidden="true" className="tc-answer-table-fold-caret" />
          {expanded ? '收起' : `展开全部 ${table.rows.length} 行`}
        </button>
      ) : null}
      {showDialog && <AnswerTableDialog table={table} onClose={() => setShowDialog(false)} />}
    </div>
  );
}

/* ── 图表卡（表格驱动的横条对比） ────────────────────────────────────── */

export function AnswerChartCard({ table, chart }: { table: AnswerTableSegment; chart: AnswerChartData }) {
  const [showData, setShowData] = useState(false);
  return (
    <div className="tc-answer-chart" data-answer-chart data-chart-rows={chart.rows.length}>
      <div className="tc-answer-chart-head">
        <span className="tc-answer-chart-head-label" data-chart-label-header>
          {chart.labelHeader}
        </span>
        <span className="tc-answer-chart-head-value" data-chart-value-header>
          {chart.valueHeader}
        </span>
      </div>
      <div className="tc-answer-chart-body">
        {chart.rows.map((row, idx) => (
          <div className="tc-answer-chart-row" key={idx} data-chart-row>
            <span className="tc-answer-chart-label" title={row.label}>
              {row.label}
            </span>
            <span className="tc-answer-chart-track">
              <span
                className="tc-answer-chart-bar"
                data-chart-bar
                data-chart-value={row.value}
                style={{ width: `${(row.value / chart.max) * 100}%` }}
              />
            </span>
            <span className="tc-answer-chart-value">{row.text}</span>
          </div>
        ))}
      </div>
      {/* 图表不是「唯一形态」：随时能看回原始表格（回退路径） */}
      <button
        type="button"
        className="tc-answer-chart-toggle"
        data-answer-chart-toggle
        aria-expanded={showData}
        onClick={() => setShowData(v => !v)}
      >
        <ChevronDown size={14} aria-hidden="true" className="tc-answer-chart-caret" />
        {showData ? '收起表格' : `查看表格（${table.rows.length} 行）`}
      </button>
      {showData ? <AnswerTableCard table={table} /> : null}
    </div>
  );
}
