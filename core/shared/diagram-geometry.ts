import type { SmartArtElement } from './contracts.js';

export interface DiagramBox {
  index: number;
  x: number;
  y: number;
  w: number;
  h: number;
}
/** A connector as a run of points; arrow means it points at its last point. */
export interface DiagramLink {
  points: { x: number; y: number }[];
  arrow: boolean;
}

/** Where a diagram's boxes and connectors sit (process/list grid, cycle, hierarchy), so the preview and the
 * PowerPoint made in the browser draw the same picture. Boxes come in drawing order, after the connectors. */
export function diagramGeometry(e: SmartArtElement): { boxes: DiagramBox[]; links: DiagramLink[] } {
  const count = e.items.length,
    boxes: DiagramBox[] = [],
    links: DiagramLink[] = [];
  if (!count) return { boxes, links };
  const box = (index: number, x: number, y: number, w: number, h: number) => boxes.push({ index, x, y, w, h });
  if (e.layout === 'cycle') {
    // Round an ellipse that fills the box: on a circle, the two bottom boxes of five met in a wide, low diagram.
    const w = Math.min(150, e.w * 0.27),
      h = 70,
      rx = (Math.max(0, e.w - w) / 2) * 0.9,
      ry = Math.max(0, e.h - h) / 2,
      cx = e.x + e.w / 2,
      cy = e.y + e.h / 2;
    const points = e.items.map((_, i) => ({
      x: cx + Math.cos((i / count) * Math.PI * 2 - Math.PI / 2) * rx,
      y: cy + Math.sin((i / count) * Math.PI * 2 - Math.PI / 2) * ry,
    }));
    if (count > 1) points.forEach((p, i) => links.push({ points: [p, points[(i + 1) % count]], arrow: true }));
    points.forEach((p, i) => box(i, p.x - w / 2, p.y - h / 2, w, h));
    return { boxes, links };
  }
  if (e.layout === 'hierarchy') {
    const rootW = Math.min(230, e.w * 0.38),
      rootH = 75,
      childW = Math.min(190, (e.w - 12 * (count - 2)) / Math.max(1, count - 1));
    const middle = e.x + e.w / 2,
      topY = e.y + 12,
      childY = e.y + e.h * 0.55,
      childH = Math.min(100, e.h * 0.38),
      bar = childY - 20;
    if (count > 1)
      links.push({
        points: [
          { x: middle, y: topY + rootH },
          { x: middle, y: bar },
        ],
        arrow: false,
      });
    e.items.slice(1).forEach((_, i) => {
      const x = e.x + (e.w * (i + 0.5)) / (count - 1) - childW / 2,
        center = x + childW / 2;
      links.push({
        points: [
          { x: middle, y: bar },
          { x: center, y: bar },
          { x: center, y: childY },
        ],
        arrow: false,
      });
      box(i + 1, x, childY, childW, childH);
    });
    box(0, e.x + (e.w - rootW) / 2, topY, rootW, rootH);
    return { boxes, links };
  }
  const columns = e.layout === 'list' ? (count === 4 ? 2 : Math.min(count, 3)) : count,
    rows = Math.ceil(count / columns),
    gap = e.layout === 'list' ? 18 : 25;
  const w = (e.w - gap * (columns - 1)) / columns,
    h = Math.min(e.layout === 'list' ? 115 : 145, (e.h - gap * (rows - 1)) / rows),
    startY = e.y + (e.h - (h * rows + gap * (rows - 1))) / 2;
  e.items.forEach((_, i) => {
    const x = e.x + (i % columns) * (w + gap),
      y = startY + Math.floor(i / columns) * (h + gap);
    if (e.layout === 'process' && i < count - 1)
      links.push({
        points: [
          { x: x + w + 3, y: y + h / 2 },
          { x: x + w + gap - 3, y: y + h / 2 },
        ],
        arrow: true,
      });
    box(i, x, y, w, h);
  });
  return { boxes, links };
}
