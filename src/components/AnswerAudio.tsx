import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Copy, Download, Pause, Play, RotateCw } from 'lucide-react';
import { MessagePlugin } from 'tdesign-react';
import { chatFileUrl } from '../../shared/chat-files';
import { chatAudioFile } from '../../shared/chat-media';
import { mediaTime, openExternalMedia, saveChatFile } from '../answer/media';
import { copyText } from '../clipboard';
import { useTranslation } from '../i18n';
import '../answer/reading.css';

interface AudioProps {
  source: string;
  messageId: string;
  label: string;
  note?: string;
  expanded?: boolean;
}

export function AnswerAudio({ source, label, note, messageId, expanded = false }: AudioProps) {
  const { t } = useTranslation();
  const player = useRef<HTMLAudioElement>(null);
  const [load, setLoad] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [duration, setDuration] = useState(0);
  const [time, setTime] = useState(0);
  const [saving, setSaving] = useState(false);
  const path = chatAudioFile(source) ?? source;
  const filename = path.split('/').at(-1) || label;
  const name = label || filename;
  const format = filename.split('.').pop()?.toUpperCase();
  const url = chatFileUrl(messageId, source, 'audio');
  const failed = status === 'failed';
  const button = failed ? t('chat.answer.retryVideo') : t(playing ? 'chat.answer.audioPause' : 'chat.answer.audioPlay', { name });
  const elapsed = mediaTime(time);
  const total = mediaTime(duration);
  const timestamp = elapsed + ' / ' + total;
  const notice = status !== 'ready' && <span role="status">{t(failed ? 'chat.answer.audioUnavailable' : 'chat.answer.audioLoading')}</span>;

  useEffect(() => {
    const element = player.current;
    if (!element?.parentElement) return;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      setLoad(true);
      observer.disconnect();
    });
    observer.observe(element.parentElement);
    return () => observer.disconnect();
  }, []);

  if (!url) return null;

  async function toggle() {
    const element = player.current;
    if (!element) return;
    if (failed) {
      if (await openExternalMedia({ messageId, source }).catch(() => false)) return;
      setTime(0);
      setDuration(0);
      setStatus('loading');
      element.load();
      return;
    }
    if (!element.paused) return element.pause();
    void element.play().catch(error => {
      if (error.name !== 'AbortError') setStatus('failed');
    });
  }

  async function save() {
    if (!url) return;
    setSaving(true);
    try {
      await saveChatFile(url, filename, 'audio/');
    } catch {
      MessagePlugin.error(t('chat.answer.audioSaveFailed'));
    } finally {
      setSaving(false);
    }
  }

  return <div className="tc-answer-audio" data-answer-audio data-status={status} role="group" aria-label={name}>
    <audio ref={player} preload="metadata" src={load ? url : undefined}
      onDurationChange={({ currentTarget }) => {
        if (Number.isFinite(currentTarget.duration)) setDuration(currentTarget.duration);
      }}
      onLoadedMetadata={() => setStatus('ready')}
      onWaiting={() => setStatus('loading')}
      onCanPlay={() => setStatus('ready')}
      onPlay={({ currentTarget }) => {
        for (const other of document.querySelectorAll<HTMLAudioElement>('[data-answer-audio] audio')) {
          if (other !== currentTarget) other.pause();
        }
        setPlaying(true);
      }}
      onPause={() => setPlaying(false)}
      onTimeUpdate={({ currentTarget }) => setTime(currentTarget.currentTime)}
      onError={() => { setPlaying(false); setStatus('failed'); }} />
    <button type="button" className="tc-audio-toggle" aria-label={button} title={button} onClick={toggle} disabled={!load}>
      {failed ? <RotateCw size={17} /> : playing ? <Pause size={16} fill="currentColor" /> : <Play size={16} fill="currentColor" />}
    </button>
    <div className="tc-audio-main">
      {!expanded && <div className="tc-audio-header">
        <span title={name}>{name}</span>
        <small>{format}</small>
        {notice || <time>{timestamp}</time>}
      </div>}
      <input className="tc-answer-video-progress" type="range" min={0} max={duration || 1} step="0.1"
        disabled={!duration || failed} value={time} aria-label={t('chat.answer.audioSeek', { name })} aria-valuetext={timestamp}
        style={{ '--video-progress': (duration ? time / duration * 100 : 0) + '%' } as CSSProperties}
        onChange={event => {
          const value = event.currentTarget.valueAsNumber;
          if (player.current) player.current.currentTime = value;
          setTime(value);
        }} />
      {expanded && <div className="tc-audio-timing">
        {notice || <><time>{elapsed}</time><time>{total}</time></>}
      </div>}
    </div>
    {!expanded && <>
      <button type="button" className="tc-act-btn" title={t('chat.answer.copyPath')} aria-label={t('chat.answer.copyPath')}
        onClick={async () => {
          if (await copyText(path)) MessagePlugin.success(t('chat.copy.done'));
          else MessagePlugin.warning(t('chat.copy.failedClipboard'));
        }}><Copy size={15} /></button>
      <button type="button" className="tc-act-btn" disabled={saving} title={t('chat.answer.audioSave')}
        aria-label={t('chat.answer.audioSave')} onClick={save}><Download size={16} /></button>
      {note && <span className="tc-audio-note">{note}</span>}
    </>}
  </div>;
}
