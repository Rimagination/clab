import { Archive, ChevronRight, Database, FileText, Folder } from 'lucide-react';
import { useTranslation } from '../../i18n';
import zotero from '../../assets/knowledge-logos/zotero.ico';
import endnote from '../../assets/knowledge-logos/endnote.png';
import mendeley from '../../assets/knowledge-logos/mendeley.svg';
import citavi from '../../assets/knowledge-logos/citavi.ico';
import obsidian from '../../assets/knowledge-logos/obsidian.svg';
import notion from '../../assets/knowledge-logos/notion.svg';
import onenote from '../../assets/knowledge-logos/onenote.png';
import feishu from '../../assets/knowledge-logos/feishu.png';

const groups = {
  literature: ['zotero', 'endnote', 'mendeley', 'citavi'],
  notes: ['obsidian', 'notion', 'onenote', 'feishu'],
  files: ['folder', 'papers', 'paper-archive'],
} as const;
export type SourceKind = (typeof groups)[keyof typeof groups][number];
const kinds = Object.values(groups).flat();
const logos = { zotero, endnote, mendeley, citavi, obsidian, notion, onenote, feishu };
const icons = { folder: Folder, papers: FileText, 'paper-archive': Archive };

export function sourceNamePlaceholder(kind: SourceKind) {
  if (groups.literature.some(item => item === kind)) return 'settings.kb.sourceNameExample.references';
  if (groups.notes.some(item => item === kind)) return 'settings.kb.sourceNameExample.notes';
  return kind === 'folder' ? 'settings.kb.sourceNameExample.folder' : 'settings.kb.sourceNameExample.papers';
}

export function useSourceName() {
  const { t } = useTranslation();
  return (kind: string) => {
    const key = kind as SourceKind;
    return kinds.includes(key)
      ? t(`settings.kb.kind.${key === 'paper-archive' ? 'paperArchive' : key}`)
      : kind;
  };
}

export function SourceIcon({ kind }: { kind: string }) {
  const logo = Object.prototype.hasOwnProperty.call(logos, kind) ? logos[kind as keyof typeof logos] : undefined;
  const Icon = Object.prototype.hasOwnProperty.call(icons, kind) ? icons[kind as keyof typeof icons] : Database;
  return <span className={logo ? 'kb-source-icon is-brand' : 'kb-source-icon'} aria-hidden="true">
    {logo ? <img src={logo} alt="" draggable={false} /> : <Icon size={17} />}
  </span>;
}

export function KbSourceCatalog({ onChoose }: { onChoose: (kind: SourceKind, button: HTMLButtonElement) => void }) {
  const { t } = useTranslation();
  const name = useSourceName();
  return <div className="kb-source-catalog">
    {(Object.keys(groups) as (keyof typeof groups)[]).map(group => (
      <section key={group}>
        <h3 className="tc-section-title">{t(`settings.kb.group.${group}`)}</h3>
        <div className="clab-setting-surface kb-source-options">
          {groups[group].map(kind => (
            <button type="button" key={kind} data-kb-kind={kind} onClick={event => onChoose(kind, event.currentTarget)}>
              <SourceIcon kind={kind} />
              <span>{name(kind)}</span>
              <ChevronRight size={14} aria-hidden="true" />
            </button>
          ))}
        </div>
      </section>
    ))}
  </div>;
}
