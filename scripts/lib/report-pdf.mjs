// A valid single-page report, using only the built-in Helvetica font.
export function reportPdf(value) {
  const stream = 'BT /F1 18 Tf 20 150 Td (' + value + ') Tj ET';
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  let content = '%PDF-1.4\n', table = 'xref\n0 6\n0000000000 65535 f \n';
  for (const [i, object] of objects.entries()) {
    table += String(content.length).padStart(10, '0') + ' 00000 n \n';
    content += (i + 1) + ' 0 obj\n' + object + '\nendobj\n';
  }
  return content + table + 'trailer << /Size 6 /Root 1 0 R >>\nstartxref\n' + content.length + '\n%%EOF\n';
}
