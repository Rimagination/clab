import { useEffect, useRef } from 'react';
import { encode } from 'uqr';
import { useTranslation } from '../i18n';

export function PairingQr({ url, label }: { url: string; label?: string }) {
  const { t } = useTranslation();
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const node = canvas.current;
    const context = node?.getContext('2d');
    if (!node || !context) return;
    const { data } = encode(url, { ecc: 'M', border: 4 });
    const scale = 5;
    node.width = node.height = data.length * scale;
    context.fillStyle = '#fff';
    context.fillRect(0, 0, node.width, node.height);
    context.fillStyle = '#19191d';
    data.forEach((row, y) => row.forEach((dark, x) => {
      if (dark) context.fillRect(x * scale, y * scale, scale, scale);
    }));
  }, [url]);
  return <canvas ref={canvas} role="img" aria-label={label ?? t('remoteAccess.pairingQr')}
    className="size-40 shrink-0 rounded-lg bg-white [image-rendering:pixelated]" />;
}
