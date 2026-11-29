import test from 'node:test';
import assert from 'node:assert/strict';
import { diagramGeometry } from '../core/shared/diagram-geometry';
import type { SmartArtElement } from '../core/shared/contracts';

const diagram = (layout: SmartArtElement['layout'], count: number): SmartArtElement => ({
  kind: 'smartart',
  layout,
  items: Array.from({ length: count }, (_, i) => ({ label: `項目${i + 1}` })),
  x: 60,
  y: 120,
  w: 840,
  h: 360,
  accent: '#335C81',
  color: '#FFFFFF',
  fontSize: 18,
});
const inside = (e: SmartArtElement, b: { x: number; y: number; w: number; h: number }) =>
  b.x >= e.x - 0.01 && b.y >= e.y - 0.01 && b.x + b.w <= e.x + e.w + 0.01 && b.y + b.h <= e.y + e.h + 0.01;
const overlap = (a: { x: number; y: number; w: number; h: number }, b: typeof a) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

test('a four-item list is a two-by-two grid of equal boxes inside the diagram, with no connectors', () => {
  const e = diagram('list', 4),
    { boxes, links } = diagramGeometry(e);
  assert.equal(links.length, 0);
  assert.deepEqual(
    boxes.map(b => b.index),
    [0, 1, 2, 3],
  );
  assert.equal(new Set(boxes.map(b => Math.round(b.x))).size, 2);
  assert.equal(new Set(boxes.map(b => Math.round(b.y))).size, 2);
  assert.ok(boxes.every(b => b.w === boxes[0].w && b.h === boxes[0].h && inside(e, b)));
});

test('a process links each step to the next with an arrow in the gap between them', () => {
  const e = diagram('process', 3),
    { boxes, links } = diagramGeometry(e);
  assert.equal(links.length, 2);
  links.forEach((link, i) => {
    const [from, to] = link.points;
    assert.ok(link.arrow);
    assert.equal(from.y, to.y);
    assert.ok(from.x > boxes[i].x + boxes[i].w && to.x < boxes[i + 1].x);
  });
});

test('a cycle places its boxes round the middle without overlaps and closes the loop', () => {
  // The cycle page's two diagram boxes (with and without a note), and a wide free-design one.
  for (const size of [
    { x: 160, y: 146, w: 640, h: 330 },
    { x: 68, y: 146, w: 534, h: 321 },
    { x: 60, y: 120, w: 840, h: 300 },
  ])
    for (let count = 3; count <= 6; count++) {
      const e = { ...diagram('cycle', count), ...size },
        { boxes, links } = diagramGeometry(e);
      assert.equal(boxes.length, count);
      assert.equal(links.length, count);
      assert.deepEqual(links.at(-1)!.points[1], links[0].points[0]);
      for (const [i, a] of boxes.entries())
        for (const b of boxes.slice(i + 1)) assert.ok(!overlap(a, b), `${count} items in ${size.w}x${size.h}`);
      assert.ok(boxes.every(b => inside(e, b)));
    }
});

test('a hierarchy draws its root last, above its children, joined by elbow lines', () => {
  const e = diagram('hierarchy', 4),
    { boxes, links } = diagramGeometry(e);
  const root = boxes.at(-1)!,
    children = boxes.slice(0, -1);
  assert.equal(root.index, 0);
  assert.deepEqual(
    children.map(b => b.index),
    [1, 2, 3],
  );
  assert.ok(children.every(b => b.y > root.y + root.h));
  assert.equal(links.length, 4);
  for (const [i, child] of children.entries()) {
    const end = links[i + 1].points.at(-1)!;
    assert.equal(end.x, child.x + child.w / 2);
    assert.equal(end.y, child.y);
  }
});

test('an empty diagram has nothing to draw', () => {
  assert.deepEqual(diagramGeometry(diagram('cycle', 0)), { boxes: [], links: [] });
});
