import type { ChartSpec, FreeElement, SlideSpec, TableSpec } from './contracts';

/** Content and design of a slide, kept apart so one slide's content can be set in
 * another slide's design (combining drafts of different AIs), and so a design can be
 * requested with placeholders only (designs that never receive confidential text). */
export type SlotRole = 'heading' | 'number' | 'body' | 'caption';
export interface ContentSlot {
  role: SlotRole;
  text: string;
  refs?: number[];
}
export interface SlideContent {
  title: string;
  texts: ContentSlot[];
  charts: ChartSpec[];
  tables: TableSpec[];
}
type TextElement = Extract<FreeElement, { t: 'text' }>;

const readingOrder = (a: { x: number; y: number }, b: { x: number; y: number }) =>
  Math.abs(a.y - b.y) > 8 ? a.y - b.y : a.x - b.x;
const isTitle = (e: TextElement, slide: SlideSpec) =>
  e.role === 'title' || (slide.layoutId === 'cover' && e.text === slide.title);
/** Indexes of text elements in reading order: the texts of one card (the smallest
 * filled or framed box around them) stay together, cards and loose texts are read
 * top to bottom, then left to right. */
function textOrder(elements: FreeElement[], indexes: number[]) {
  const boxes = elements
    .map((e, i) => ({ e, i }))
    .filter(({ e }) => e.t === 'box' && (e.fill !== 'none' || !!e.line)) as {
    e: Extract<FreeElement, { t: 'box' }>;
    i: number;
  }[];
  const groups = new Map<string, { x: number; y: number; items: number[] }>();
  for (const index of indexes) {
    const t = elements[index] as TextElement,
      cx = t.x + t.w / 2,
      cy = t.y + Math.min(t.h, t.size * 1.4) / 2;
    const box = boxes
      .filter(({ e }) => cx >= e.x && cx <= e.x + e.w && cy >= e.y && cy <= e.y + e.h && e.w * e.h < 940 * 520)
      .sort((a, b) => a.e.w * a.e.h - b.e.w * b.e.h)[0];
    const key = box ? `box${box.i}` : `text${index}`,
      group = groups.get(key) ?? { x: box ? box.e.x : t.x, y: box ? box.e.y : t.y, items: [] };
    group.items.push(index);
    groups.set(key, group);
  }
  return [...groups.values()]
    .sort(readingOrder)
    .flatMap(g => g.items.sort((a, b) => readingOrder(elements[a] as TextElement, elements[b] as TextElement)));
}

/** What a slide says, independent of how it is laid out (reading order). */
export function slideContent(slide: SlideSpec): SlideContent {
  if (slide.design) {
    const elements = slide.design.elements;
    const texts = textOrder(
      elements,
      elements.flatMap((e, i) => (e.t === 'text' && !isTitle(e, slide) ? [i] : [])),
    )
      .map(i => elements[i] as TextElement)
      .map(e => ({
        role: (e.role === 'title' || !e.role ? 'body' : e.role) as SlotRole,
        text: e.text,
        ...(e.refs?.length ? { refs: e.refs } : {}),
      }));
    return {
      title: slide.title,
      texts,
      charts: elements.flatMap(e => (e.t === 'chart' ? [e.chart] : [])),
      tables: elements.flatMap(e => (e.t === 'table' ? [{ headers: e.headers, rows: e.rows }] : [])),
    };
  }
  const texts: ContentSlot[] = [];
  const add = (role: SlotRole, text?: string, refs?: number[]) => {
    if (text && text.trim()) texts.push({ role, text, ...(refs?.length ? { refs } : {}) });
  };
  add('body', slide.headline);
  add('body', slide.body);
  for (const item of [...slide.items, ...(slide.diagram?.items ?? [])]) {
    add('heading', item.label, item.refs);
    add('number', item.value);
    add('body', item.description);
  }
  add('body', slide.equation?.text);
  add('caption', slide.equation?.explanation);
  return {
    title: slide.title,
    texts,
    charts: slide.chart ? [slide.chart] : [],
    tables: slide.table ? [slide.table] : [],
  };
}
