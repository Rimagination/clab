import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Download, Maximize, Minimize, Pause, Play, Volume2, VolumeX } from 'lucide-react';
import { chatFileUrl } from '../../shared/chat-files';
import { useTranslation } from '../i18n';
import '../answer/reading.css';

import { mediaTime as formatTime, openExternalMedia } from '../answer/media';

function drawVideoFrame(video: HTMLVideoElement, width: number) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = Math.max(1, Math.round(width * video.videoHeight / video.videoWidth));
  const context = canvas.getContext('2d');
  if (!context) return;
  context.drawImage(video, 0, 0, canvas.width, canvas.height);
  return { canvas, context };
}

function hasDarkOpening(video: HTMLVideoElement): boolean {
  try {
    const sample = drawVideoFrame(video, 32);
    if (!sample) return false;
    const { data } = sample.context.getImageData(0, 0, sample.canvas.width, sample.canvas.height);
    let visiblePixels = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (Math.max(data[i], data[i + 1], data[i + 2]) > 40) visiblePixels++;
    }
    return visiblePixels < data.length / 400;
  } catch {
    return false;
  }
}

export function AnswerVideo({ source, label, note, messageId, expanded = false }: {
  source: string; label: string; note?: string; messageId: string; expanded?: boolean;
}) {
  const { t } = useTranslation();
  const player = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const preview = useRef<'capture' | 'rewind' | null>(null);
  const [load, setLoad] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [duration, setDuration] = useState(0);
  const [time, setTime] = useState(0);
  const [poster, setPoster] = useState<string>();
  const name = label || t('chat.answer.video');
  const url = chatFileUrl(messageId, source, 'video');

  useEffect(() => {
    const element = player.current;
    if (!element) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      setLoad(true);
      observer.disconnect();
    }, { rootMargin: '180px' });
    observer.observe(element);
    const syncFullscreen = () => setFullscreen(document.fullscreenElement === element);
    element.addEventListener('fullscreenchange', syncFullscreen);
    return () => {
      observer.disconnect();
      element.removeEventListener('fullscreenchange', syncFullscreen);
    };
  }, []);

  if (!url) return null;

  const start = () => {
    if (video.current?.paused) void video.current.play().catch(() => {});
  };
  const toggle = () => {
    if (video.current?.paused) start();
    else video.current?.pause();
  };
  const retry = async () => {
    if (await openExternalMedia({ messageId, source }).catch(() => false)) return;
    preview.current = null;
    setPoster(undefined);
    setFailed(false);
    setReady(false);
    setPlaying(false);
    setTime(0);
    setDuration(0);
    setAttempt(previous => previous + 1);
  };
  const toggleFullscreen = () => {
    const request = document.fullscreenElement === player.current
      ? document.exitFullscreen()
      : player.current?.requestFullscreen();
    void request?.catch(() => {});
  };
  const elapsed = formatTime(time);
  const total = duration ? formatTime(duration) : '–:––';
  const muteLabel = t(muted ? 'chat.answer.unmuteVideo' : 'chat.answer.muteVideo');
  const fullscreenLabel = t(fullscreen ? 'chat.answer.exitVideoFullscreen' : 'chat.answer.videoFullscreen');
  const active = load && !failed;
  const canPlay = active && ready;
  const playLabel = t(playing ? 'chat.answer.pauseVideo' : 'chat.answer.playVideo', { name });
  return (
    <figure className="tc-answer-video" data-answer-video>
      <div ref={player} className="tc-answer-video-player">
        <div className="tc-answer-video-stage" data-ready={ready && !failed ? '1' : '0'}>
          {active && <video key={attempt} ref={video} src={url} muted={muted} playsInline preload="metadata"
            aria-hidden="true"
            onLoadedData={({ currentTarget }) => {
              if (ready || preview.current) return;
              const offset = Math.min(4, currentTarget.duration * 0.12);
              if (Number.isFinite(offset) && offset > 0.15 && currentTarget.seekable.length && hasDarkOpening(currentTarget)) {
                preview.current = 'capture';
                currentTarget.currentTime = offset;
              } else {
                setReady(true);
              }
            }}
            onSeeked={({ currentTarget }) => {
              if (preview.current === 'capture') {
                try {
                  const frame = drawVideoFrame(currentTarget, Math.min(960, currentTarget.videoWidth));
                  if (frame) setPoster(frame.canvas.toDataURL('image/jpeg', 0.88));
                } catch {
                  // The formatted player can still show the video if canvas capture is unavailable.
                }
                preview.current = 'rewind';
                currentTarget.currentTime = 0;
              } else if (preview.current === 'rewind') {
                preview.current = null;
                setReady(true);
              }
            }}
            onDurationChange={({ currentTarget }) => setDuration(Number.isFinite(currentTarget.duration) ? currentTarget.duration : 0)}
            onTimeUpdate={({ currentTarget }) => { if (!preview.current) setTime(currentTarget.currentTime); }}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onEnded={() => setPlaying(false)}
            onError={() => { setFailed(true); setPlaying(false); }} />}
          {canPlay && poster && !playing && time === 0 && <img className="tc-answer-video-poster" src={poster} alt="" />}
          {failed ? <div className="tc-answer-video-status">
            <span role="status">{t('chat.answer.videoUnavailable')}</span>
            <button type="button" onClick={retry}>{t('chat.answer.retryVideo')}</button>
          </div> : !ready ? <p className="tc-answer-video-status" role={load ? 'status' : undefined}>
            {load ? t('chat.answer.loadingVideo') : name}
          </p> : <button className="tc-answer-video-frame" type="button" onClick={expanded ? toggle : start}
            aria-label={expanded ? playLabel : t('chat.answer.playVideo', { name })} tabIndex={-1}>
            {expanded && !playing && time === 0 && <span className="tc-resource-play" aria-hidden="true">
              <Play size={20} fill="currentColor" />
            </span>}
          </button>}
        </div>
        <div className="tc-answer-video-controls" role="group" aria-label={name}>
          <button type="button" onClick={toggle} disabled={!canPlay}
            title={t(playing ? 'chat.answer.pauseVideo' : 'chat.answer.startVideo')}
            aria-label={playLabel}>
            {playing ? <Pause aria-hidden="true" size={17} fill={expanded ? 'currentColor' : 'none'} />
              : <Play aria-hidden="true" size={17} fill={expanded ? 'currentColor' : 'none'} />}
          </button>
          {expanded && <span className="tc-answer-video-time" aria-hidden="true">{elapsed}</span>}
          <input type="range" className="tc-answer-video-progress" min={0} max={duration || 1} step="any"
            value={time} disabled={!canPlay || !duration}
            aria-label={t('chat.answer.videoProgress')} aria-valuetext={elapsed + ' / ' + total}
            style={{ '--video-progress': (duration ? time / duration * 100 : 0) + '%' } as CSSProperties}
            onChange={event => {
              const position = event.currentTarget.valueAsNumber;
              if (video.current) video.current.currentTime = position;
              setTime(position);
            }} />
          <span className="tc-answer-video-time" aria-hidden="true">{!expanded && <>{elapsed} / </>}{total}</span>
          <button type="button" onClick={() => setMuted(previous => !previous)} disabled={!canPlay}
            aria-label={muteLabel} title={muteLabel}>
            {muted ? <VolumeX aria-hidden="true" size={17} /> : <Volume2 aria-hidden="true" size={17} />}
          </button>
          <button type="button" onClick={toggleFullscreen} disabled={!canPlay}
            aria-label={fullscreenLabel} title={fullscreenLabel}>
            {fullscreen ? <Minimize aria-hidden="true" size={16} /> : <Maximize aria-hidden="true" size={16} />}
          </button>
        </div>
      </div>
      {!expanded && <figcaption className="tc-answer-video-caption">
        <a href={url} download={name} aria-label={t('chat.answer.downloadVideo', { name })}>
          <Download size={13} aria-hidden="true" /><span title={name}>{name}</span>
        </a>
        {note && <span>{note}</span>}
      </figcaption>}
    </figure>
  );
}
