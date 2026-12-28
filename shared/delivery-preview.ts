import type { DeliveryChange, DeliveryFile } from './mobile-review.js';

export function deliveryPreviewBytes(change: DeliveryChange, file: DeliveryFile) {
  if (file.mime !== change.mime || !/^(image\/(jpeg|png|webp|gif)|application\/pdf)$/.test(file.mime) ||
      !change.size || change.size > 4 * 1024 * 1024 || file.data.length !== 4 * Math.ceil(change.size / 3)) {
    throw new Error('文件信息已变化，请刷新后重试。');
  }
  const raw = atob(file.data);
  if (raw.length !== change.size) throw new Error('文件传输不完整，请重新打开。');
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; ++i) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

export function deliveryPreviewUrl(change: DeliveryChange, file: DeliveryFile) {
  return URL.createObjectURL(new Blob([deliveryPreviewBytes(change, file)], { type: file.mime }));
}
