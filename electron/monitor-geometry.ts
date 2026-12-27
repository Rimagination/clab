import type { Display, Point, Rectangle, Size } from 'electron';
import { BALL_WINDOW_SIZE, type MonitorEdge, type MonitorMode } from '../shared/desktop-monitor.js';

type Screen = Pick<Display, 'id' | 'bounds' | 'workArea'>;
export type Anchor = Point & {
  right: boolean;
  bottom: boolean;
  edge?: MonitorEdge;
  displayId?: number;
  area?: Rectangle;
};

const edges: MonitorEdge[] = ['left', 'right', 'top', 'bottom'];
const margin = 4;
export const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(n, max));

// Electron reports the pointer, display work areas and BrowserWindow bounds in
// device-independent pixels. Multiplying by scaleFactor would apply scaling twice.
export function anchorFor(bounds: Rectangle, display: Screen, docked?: MonitorEdge): Anchor {
  const { x, y, width, height } = display.workArea;
  const gap = {
    left: bounds.x - x, right: x + width - bounds.x - bounds.width,
    top: bounds.y - y, bottom: y + height - bounds.y - bounds.height,
  };
  const reach = Math.min(BALL_WINDOW_SIZE / 2, Math.min(width, height) / 10);
  const nearest = edges.reduce((a, b) => gap[b] < gap[a] ? b : a);
  // Keep a wider release zone, but allow turning the corner in one gesture.
  const held = docked && gap[docked] <= reach * 1.5 && (gap[nearest] > reach || gap[docked] <= gap[nearest] + 8);
  const edge = held ? docked : gap[nearest] <= reach ? nearest : undefined;
  const right = bounds.x + bounds.width / 2 > x + width / 2;
  const bottom = bounds.y + bounds.height / 2 > y + height / 2;
  const side = edge ?? nearest;
  const pull = edge ? gap[edge] : Math.round(Math.max(0, 2 * reach - gap[side]) ** 2 / reach);
  const dx = side === 'left' ? -pull : side === 'right' ? pull : 0;
  const dy = side === 'top' ? -pull : side === 'bottom' ? pull : 0;
  return {
    x: clamp(bounds.x + (right ? bounds.width : 0) + dx, x, x + width),
    y: clamp(bounds.y + (bottom ? bounds.height : 0) + dy, y, y + height),
    right, bottom, edge, displayId: display.id, area: display.workArea,
  };
}

export function adaptAnchor(p: Anchor, display: Screen): Anchor {
  const area = display.workArea;
  const old = p.area;
  let { x, y } = p;
  let edge = p.edge && edges.includes(p.edge) ? p.edge : undefined;
  if (old && [old.x, old.y, old.width, old.height].every(Number.isFinite) && old.width > 0 && old.height > 0) {
    x = area.x + Math.round((x - old.x) * area.width / old.width);
    y = area.y + Math.round((y - old.y) * area.height / old.height);
  } else if (!edge) {
    // Legacy positions were saved without the display or an explicit edge.
    if (p.right && x >= area.x + area.width - margin) edge = 'right';
    if (!p.right && x <= area.x + margin) edge = 'left';
  }
  return { ...p, edge, displayId: display.id, area,
    x: edge === 'left' ? area.x : edge === 'right' ? area.x + area.width : clamp(x, area.x, area.x + area.width),
    y: edge === 'top' ? area.y : edge === 'bottom' ? area.y + area.height : clamp(y, area.y, area.y + area.height),
  };
}

export function monitorPosition(p: Anchor, area: Rectangle, size: Size, view: MonitorMode): Point {
  const tab = view === 'tab';
  // The hover preview must still cover the edge under the pointer.
  const edge = view === 'panel' ? undefined : p.edge;
  const pos = (base: number, extent: number, anchor: number, far: boolean, length: number, dock: boolean) => {
    if (dock) return far ? base + extent - length : base;
    const span = tab ? Math.min(BALL_WINDOW_SIZE, extent) : length;
    const pad = Math.min(margin, Math.max(0, (extent - span) / 2));
    const start = clamp(anchor - (far ? span : 0), base + pad, base + extent - span - pad);
    return Math.round(start + (span - length) / 2);
  };
  return {
    x: pos(area.x, area.width, p.x, p.right, size.width, edge === 'left' || edge === 'right'),
    y: pos(area.y, area.height, p.y, p.bottom, size.height, edge === 'top' || edge === 'bottom'),
  };
}

export function inReservedArea(cursor: Point, display: Screen) {
  const contains = (r: Rectangle) => cursor.x >= r.x && cursor.x < r.x + r.width &&
    cursor.y >= r.y && cursor.y < r.y + r.height;
  return contains(display.bounds) && !contains(display.workArea);
}
