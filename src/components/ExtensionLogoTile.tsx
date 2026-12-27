import { useEffect, useState } from 'react';
import { Brain, Box, CodeXml, ChartColumn, FileText, Globe, Image, Mail, Map, Presentation, BookOpen, Monitor, FileSearch, Boxes, HardDrive } from 'lucide-react';
import { api } from '../api';
import easyGee from '../assets/extension-logos/easygee.png';
import scanSci from '../assets/extension-logos/scansci-pdf.webp';
import type { ExtensionItem } from '../types';

function glyph(name: string) {
  if (/blender/i.test(name)) return Box;
  if (/memory/i.test(name)) return Brain;
  if (/cua_repl/i.test(name)) return Monitor;
  if (/node_repl/i.test(name)) return CodeXml;
  if (/presentation|slides|ppt/i.test(name)) return Presentation;
  if (/image|gif|photo|cover|figma|design/i.test(name)) return Image;
  if (/chart|plot|data|analysis/i.test(name)) return ChartColumn;
  if (/mail/i.test(name)) return Mail;
  if (/document|markdown|word|writing|write/i.test(name)) return FileText;
  if (/pdf|paper|research/i.test(name)) return FileSearch;
  if (/zotero|books?|library/i.test(name)) return BookOpen;
  if (/map|qgis|geo/i.test(name)) return Map;
  if (/browser|web|search/i.test(name)) return Globe;
  if (/computer|desktop|terminal/i.test(name)) return Monitor;
  if (/drive|disk|files/i.test(name)) return HardDrive;
  if (/plugin/i.test(name)) return Boxes;
}

export function ExtensionLogoTile({ item, className = '' }: {
  item: Pick<ExtensionItem, 'kind' | 'enabled' | 'name' | 'logoSrc'>;
  className?: string;
}) {
  const { logoSrc, name } = item;
  const [loaded, setLoaded] = useState<{ path: string; url: string }>();
  const [failed, setFailed] = useState('');
  useEffect(() => {
    if (!logoSrc || logoSrc !== '/api/extensions/skill/' + encodeURIComponent(name) + '/logo') return;
    const abort = new AbortController();
    let url: string | undefined;
    void api.get(logoSrc, { signal: abort.signal }).then(async response => {
      if (!response.ok) return;
      const blob = await response.blob();
      if (abort.signal.aborted || !blob.type.startsWith('image/')) return;
      url = URL.createObjectURL(blob);
      setLoaded({ path: logoSrc, url });
    }).catch(() => {});
    return () => {
      abort.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [logoSrc, name]);

  const src = logoSrc && /^data:image\/(?:png|jpe?g|webp|svg\+xml);base64,/i.test(logoSrc) ? logoSrc
    : loaded && loaded.path === logoSrc ? loaded.url
    : /^easygee(\/|$)/i.test(name) ? easyGee : /^scansci-pdf(\/|$)/i.test(name) ? scanSci : undefined;
  if (src && src !== failed) return (
    <img alt="" data-extension-logo-tile={item.kind} className={'size-8 shrink-0 rounded-lg object-contain ' + className}
      src={src} onError={() => setFailed(src)} />
  );

  const Icon = glyph(name);
  if (Icon) return (
    <span aria-hidden="true" data-extension-logo-tile={item.kind} className={'ext-tile ' + className}
      data-tone={Icon === Map || Icon === CodeXml || Icon === BookOpen ? 'green'
        : Icon === Box || Icon === Presentation || Icon === FileSearch ? 'amber' : 'blue'}>
      <Icon size={19} />
    </span>
  );
  const isSkill = item.kind === 'skill';
  const accent = isSkill ? '#8954d6' : '#199a89';

  return (
    <span aria-hidden="true" data-extension-logo-tile={item.kind}
      className={`grid size-8 shrink-0 place-items-center rounded-lg border ${className}`}
      style={{
        backgroundColor: `color-mix(in srgb, ${accent} 16%, var(--tc-surface-content))`,
        borderColor: `color-mix(in srgb, ${accent} 24%, transparent)`,
        opacity: item.enabled ? undefined : 0.6,
      }}>
      <svg viewBox="0 0 24 24" className="size-6" focusable="false">
        {isSkill ? (
          <>
            <rect x="8" y="3.5" width="12.5" height="15" rx="2.8"
              transform="rotate(13 14.25 11)" fill="#ab87f6" />
            <rect x="3.7" y="5.7" width="13.5" height="15.5" rx="3" fill="#7941c9" />
            <path d="M10.45 8.6c.43 2.9 1.87 4.33 4.77 4.77-2.9.44-4.34 1.87-4.77 4.77-.44-2.9-1.87-4.33-4.77-4.77 2.9-.44 4.33-1.87 4.77-4.77Z"
              fill="#fff4ff" />
            <path d="M19.7 1.9c.27 1.45.96 2.14 2.4 2.4-1.44.27-2.13.96-2.4 2.4-.26-1.44-.95-2.13-2.4-2.4 1.45-.26 2.14-.95 2.4-2.4Z"
              fill="#ed9b35" />
          </>
        ) : (
          <>
            <path d="m10.4 13.25-4.65 4.12a1.95 1.95 0 0 0 2.67 2.84l1.26-1.13a2.12 2.12 0 0 1 3 3"
              fill="none" stroke="#168b82" strokeWidth="1.9" strokeLinecap="round" />
            <g transform="rotate(42 14 9)">
              <path d="M12 7.1V3.4m4 3.7V3.4" fill="none" stroke="#16a88d" strokeWidth="1.9" strokeLinecap="round" />
              <path d="M9.5 6.1h9v4.4a4.5 4.5 0 0 1-9 0Z" fill="#087b72" />
              <path d="M9.5 6.1h9v2.8h-9Z" fill="#31c6a6" />
              <path d="M12.8 11.3h2.4" stroke="#e0fff4" strokeWidth="1.35" strokeLinecap="round" />
            </g>
          </>
        )}
      </svg>
    </span>
  );
}
