import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Circle, Plus, Square, X } from 'lucide-react';
import { MessagePlugin } from 'tdesign-react';
import { changeTab, readFrame, recordTab, type BrowserNavState } from '../browserPanel';
import { PREVIEW_TAB_LIMIT, type PreviewFrame } from '../../shared/browser-tabs';
import { CompactButton } from './CompactButton';
import { EnumSelect } from './EnumSelect';

export function BrowserTabs({ nav, children, onTab = changeTab, limit = PREVIEW_TAB_LIMIT }: {
  nav: Pick<BrowserNavState, 'tabs' | 'activeTab'>;
  children: ReactNode;
  onTab?: (action: 'new' | 'select' | 'close', id: string) => void;
  limit?: number;
}) {
  const selected = useRef<HTMLButtonElement>(null);
  const tabs = nav.tabs ?? [];
  const full = tabs.length >= limit;
  useEffect(() => {
    selected.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [nav.activeTab]);
  return <div className="shrink-0 border-b border-[var(--tc-hairline)]">
    <div className="flex min-w-0 items-center gap-1 px-1 py-1">
      <div className="flex min-w-0 flex-1 gap-1 overflow-x-auto" aria-label="浏览器标签页" role="group">
        {tabs.map(t => {
          const current = t.id === nav.activeTab;
          const name = t.title || t.url || '新标签页';
          return <div key={t.id} className={'flex min-w-24 max-w-48 items-center rounded-md ' + (current ? 'bg-[var(--tc-fill-selected)]' : 'hover:bg-[var(--tc-fill-hover)]')}>
            <button type="button" className="min-h-8 min-w-0 flex-1 truncate pl-2 text-left text-secondary"
              data-browser-tab={t.id} ref={current ? selected : undefined} aria-pressed={current} title={name}
              onClick={() => onTab('select', t.id)}>{name}</button>
            <button type="button" className="tc-icon-btn shrink-0" title="关闭标签页" aria-label={'关闭标签页 ' + name}
              data-browser-close-tab={t.id} onClick={() => onTab('close', t.id)}><X size={14} /></button>
          </div>;
        })}
      </div>
      <button type="button" className="tc-icon-btn shrink-0 disabled:opacity-40" aria-label="新建标签页" data-browser-new=""
        title={full ? '请先关闭不用的标签页' : '新建标签页'} disabled={full} onClick={() => onTab('new', nav.activeTab!)}><Plus size={16} /></button>
      {children}
    </div>
  </div>;
}

// Only pixels of this tab are recorded. No desktop, audio, clipboard, DOM or raw keyboard log.
type Options = { fps: number; clicks: boolean; keys: boolean };
function preferences(): Options {
  try {
    const saved = JSON.parse(localStorage.getItem('clab.browser.record') || '{}');
    return { fps: [5, 10, 15, 24].includes(saved.fps) ? saved.fps : 10, clicks: saved.clicks !== false, keys: saved.keys === true };
  } catch { return { fps: 10, clicks: true, keys: false }; }
}

function startMovie(id: string, image: RefObject<HTMLImageElement> | undefined, options: Options, finished: () => void) {
  let ended = false, discard = false, bytes = 0, missed = 0;
  let timer: number | undefined, recorder: MediaRecorder | undefined, stream: MediaStream | undefined;
  const chunks: Blob[] = [];
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { alpha: false })!;
  const started = Date.now();
  let click: PreviewFrame['click'], clickUntil = 0, shortcut = '', keyUntil = 0;
  const stop = (cancel = false) => {
    if (ended) return;
    ended = true;
    discard = cancel;
    clearTimeout(timer);
    if (!image) void recordTab(id, false);
    if (recorder?.state === 'recording') recorder.stop();
    stream?.getTracks().forEach(track => track.stop());
    finished();
  };
  const frame = async () => {
    if (ended) return;
    const begin = performance.now();
    let bitmap: ImageBitmap | undefined;
    try {
      const capture = image ? undefined : await readFrame(id);
      if (ended) return;
      if (capture) {
        bitmap = await createImageBitmap(new Blob([new Uint8Array(capture.jpeg)], { type: 'image/jpeg' }));
        if (capture.click) { click = capture.click; clickUntil = Date.now() + 420; }
        if (capture.shortcut) { shortcut = capture.shortcut; keyUntil = Date.now() + 650; }
      }
      const source = bitmap ?? image?.current;
      if (ended) return;
      if (!source || !source.width || !source.height || (image && !image.current?.naturalWidth)) {
        if (++missed > options.fps * 3) throw Error('画面已不可用');
      } else {
        missed = 0;
        const width = bitmap?.width || image!.current!.naturalWidth;
        const height = bitmap?.height || image!.current!.naturalHeight;
        if (!recorder) {
          canvas.width = width + width % 2;
          canvas.height = height + height % 2;
          stream = canvas.captureStream(options.fps);
          recorder = new MediaRecorder(stream, { mimeType: 'video/webm', videoBitsPerSecond: 2500000 });
          recorder.ondataavailable = event => {
            if (!event.data.size || discard) return;
            chunks.push(event.data);
            bytes += event.data.size;
            if (bytes > 120 * 1024 * 1024) stop();
          };
          recorder.onerror = () => { stop(); MessagePlugin.error('录制中断，请检查保存的视频。'); };
          recorder.onstop = () => {
            if (discard) return;
            if (!chunks.length) {
              MessagePlugin.error('没有生成有效画面，请检查浏览器的视频编码支持后重试。');
              return;
            }
            const link = document.createElement('a');
            link.href = URL.createObjectURL(new Blob(chunks, { type: 'video/webm' }));
            link.download = 'Clab-' + started + '.webm';
            link.click();
            window.setTimeout(() => URL.revokeObjectURL(link.href), 60000);
          };
          recorder.start(1000);
        }
        const scale = Math.min(canvas.width / width, canvas.height / height);
        const w = width * scale, h = height * scale, x = (canvas.width - w) / 2, y = (canvas.height - h) / 2;
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(source, x, y, w, h);
        if (options.clicks && click && Date.now() < clickUntil) {
          ctx.beginPath(); ctx.arc(x + click.x * w, y + click.y * h, 13, 0, Math.PI * 2);
          ctx.strokeStyle = 'orange'; ctx.lineWidth = 4; ctx.stroke();
        }
        if (options.keys && Date.now() < keyUntil) {
          ctx.fillStyle = 'black'; ctx.fillRect(12, canvas.height - 44, 120, 32);
          ctx.fillStyle = 'white'; ctx.font = '16px sans-serif'; ctx.fillText(shortcut, 22, canvas.height - 22);
        }
      }
      if (Date.now() - started >= 600000) stop();
      if (!ended) timer = window.setTimeout(frame, Math.max(0, 1000 / options.fps - (performance.now() - begin)));
    } catch {
      if (!ended) { stop(); MessagePlugin.error('无法继续录制当前网页。'); }
    } finally { bitmap?.close(); }
  };
  void (async () => {
    if (!image && !await recordTab(id, true)) {
      stop(); MessagePlugin.error('请先打开网页。'); return;
    }
    if (!ended) void frame();
  })().catch(() => { stop(); MessagePlugin.error('无法启动录制。'); });
  return stop;
}

export function PageRecorder({ id, image, disabled = false }: { id: string; image?: RefObject<HTMLImageElement>; disabled?: boolean }) {
  const [config, setConfig] = useState(false);
  const [opts, setOpts] = useState(preferences);
  const [seconds, setSeconds] = useState<number>();
  const stop = useRef<ReturnType<typeof startMovie>>();
  const running = seconds !== undefined;
  const supported = typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported('video/webm');
  useEffect(() => () => { stop.current?.(); }, [id]);
  useEffect(() => {
    if (!running) return;
    const start = Date.now();
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - start) / 1000)), 1000);
    return () => clearInterval(timer);
  }, [running]);
  const title = running ? '停止并保存录制' : supported ? '录制当前网页' : '当前浏览器不支持 WebM 录制';
  return <div className="relative flex shrink-0 items-center gap-1">
    {running && <span role="timer" className="text-caption tabular-nums">{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</span>}
    <button type="button" title={title} aria-label={title} aria-expanded={config} data-browser-record=""
      disabled={!running && (disabled || !supported)} className="tc-icon-btn shrink-0 disabled:opacity-40"
      onClick={() => running ? stop.current?.() : setConfig(!config)}>
      {running ? <Square size={14} className="fill-current text-[var(--td-error-color)]" /> : <Circle size={15} className="text-[var(--td-error-color)]" />}
    </button>
    {config && <div role="dialog" aria-label="录制网页" data-clab-overlay="" className="tc-glass absolute right-0 top-full z-50 w-56 space-y-3 rounded-lg p-3 text-secondary"
      onKeyDown={event => { if (event.key === 'Escape') setConfig(false); }}>
      <div className="flex items-center justify-between">帧率
        <EnumSelect label="录制帧率" size="compact" value={String(opts.fps)} onChange={value => setOpts({ ...opts, fps: Number(value) })}
          options={[5, 10, 15, 24].map(n => ({ label: n + ' fps', value: String(n) }))} /></div>
      {!image && <>
        <label className="flex items-center gap-2"><input type="checkbox" checked={opts.clicks} onChange={e => setOpts({ ...opts, clicks: e.target.checked })} />标记点击位置</label>
        <label className="flex items-center gap-2"><input type="checkbox" checked={opts.keys} onChange={e => setOpts({ ...opts, keys: e.target.checked })} />显示回车、方向等导航键</label>
      </>}
      <p>仅录当前网页，无声音。可见内容将入镜，请避开敏感信息。结束或切换标签时下载 WebM，最多 10 分钟或 120 MB。</p>
      <div className="flex justify-end gap-2">
        <CompactButton variant="text" onClick={() => setConfig(false)}>取消</CompactButton>
        <CompactButton data-record-start="" theme="primary" disabled={disabled} onClick={() => {
          setConfig(false);
          try { localStorage.setItem('clab.browser.record', JSON.stringify(opts)); } catch { /* Current session only. */ }
          setSeconds(0);
          stop.current = startMovie(id, image, opts, () => { stop.current = undefined; setSeconds(undefined); });
        }}>开始录制</CompactButton>
      </div>
    </div>}
  </div>;
}
