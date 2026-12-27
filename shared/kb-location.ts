import type { KbCitationRef } from './blocks.js';

/** The page number of the PDF file and a printed page label are distinct. */
export function citationPdfLocation(ref: Pick<KbCitationRef, 'sourceType' | 'locator'>) {
  if (ref.sourceType !== 'native' || !ref.locator) return undefined;
  // A source may prepend a library URI or archive path. Assemble the closest
  // absolute path preceding the page marker, preserving middle dots in names.
  const parts = ref.locator.split(' · ');
  // ScanSci archive rows put the PDF path first and store the physical page
  // as `page:N`, after the synthetic Markdown anchor and section name.
  const archivePage = parts.map(part => /^page:([1-9]\d{0,6})$/u.exec(part)).find(Boolean);
  if (archivePage && /^(?:[A-Za-z]:[\\/]|\/|\\\\)/u.test(parts[0]!)) {
    const pdf = parts.findIndex(part => /\.pdf$/iu.test(part));
    if (pdf >= 0) return { file: parts.slice(0, pdf + 1).join(' · '), page: Number(archivePage[1]) };
  }
  for (let pos = 1; pos < parts.length; pos++) {
    const marker = /^第\s*(\d{1,7})\s*页$/u.exec(parts[pos]!);
    if (!marker || Number(marker[1]) < 1 || !/\.pdf$/iu.test(parts[pos-1]!)) continue;
    for (let start = pos-1; start >= 0; start--) {
      if (/^(?:[A-Za-z]:[\\/]|\/|\\\\)/u.test(parts[start]!)) {
        return { file:parts.slice(start,pos).join(' · '), page:Number(marker[1]) };
      }
    }
  }
  return undefined;
}

export function citationPageLabel(
  ref: Pick<KbCitationRef, 'sourceType' | 'locator'>,
  locale: 'zh' | 'en' = 'zh',
): string | undefined {
  const pdf = citationPdfLocation(ref);
  if (pdf) return locale === 'en' ? `PDF page ${pdf.page}` : `PDF 第 ${pdf.page} 页`;
  const physical = ref.sourceType === 'native' && ref.locator?.match(/^PDF 第 ([1-9]\d{0,6}) 页$/);
  if (physical) return locale === 'en' ? `PDF page ${physical[1]}` : ref.locator;
  const printed = ref.sourceType === 'native' && ref.locator?.match(/ · 页 ([^·\r\n]{1,24})(?= · |$)/u);
  if (!printed) return undefined;
  const page = printed[1].trim();
  return locale === 'en' ? `Page ${page}` : `页码 ${page}`;
}

export function zoteroAnnotationLocator(locator: string) {
  const m = /^zotero:\/\/open-pdf\/(?:library|groups\/(\d+))\/items\/([A-Za-z0-9]+)\?annotation=([A-Za-z0-9]+)(?=$| · )/u.exec(locator);
  return m ? { group:m[1], attachment:m[2], annotation:m[3] } : undefined;
}
