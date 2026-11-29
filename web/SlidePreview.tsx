import React from 'react';
import type {
  Rect,
  RenderDocument,
  SceneElement,
  ShapeElement,
  SmartArtElement,
  TextElement,
} from '../core/shared/contracts';
import { tableParts, wrapText } from '../core/shared/layouts';
import { BLANK } from '../core/shared/free-design';
import { presetOutline } from '../core/shared/shape-outline';
import { diagramGeometry } from '../core/shared/diagram-geometry';
import { ChartPreview } from './ChartPreview';

/** The picture's place in its box as SVG has it, from the shares cut off its left, top, right and bottom. */
function photoFit([left, top, right, bottom]: number[] = [0, 0, 0, 0]) {
  const x = left < right ? 'xMin' : left > right ? 'xMax' : 'xMid',
    y = top < bottom ? 'YMin' : top > bottom ? 'YMax' : 'YMid';
  return `${x}${y} slice`;
}
type Part = { text: string; color?: string; bold?: boolean };
/** One drawn line in parts: the coloured or bold parts of a measured text (start: where the line begins in
 * the text), and the blanks still to fill (［実施日］) in their colour. */
function lineParts(element: TextElement, line: string, start?: number): Part[] {
  const styles: { color?: string; bold?: boolean }[] = Array.from({ length: line.length }, () => ({}));
  if (start !== undefined)
    for (const run of element.runs ?? [])
      for (let i = Math.max(run.start, start); i < Math.min(run.start + run.length, start + line.length); i++)
        styles[i - start] = {
          ...styles[i - start],
          ...(run.color ? { color: run.color } : {}),
          ...(run.bold !== undefined ? { bold: run.bold } : {}),
        };
  if (element.blankColor)
    for (const m of line.matchAll(BLANK))
      for (let i = m.index!; i < m.index! + m[0].length; i++) styles[i] = { ...styles[i], color: element.blankColor };
  const parts: Part[] = [];
  for (let i = 0; i < line.length; i++) {
    const style = styles[i],
      last = parts[parts.length - 1];
    if (last && last.color === style.color && last.bold === style.bold) last.text += line[i];
    else parts.push({ text: line[i], ...style });
  }
  return parts;
}

function Text({ element }: { element: TextElement }) {
  const lines = element.noWrap ? element.text.split('\n') : wrapText(element.text, element.w - 8, element.fontSize);
  const starts = element.noWrap
    ? lines.map((_, i) => lines.slice(0, i).reduce((sum, line) => sum + line.length + 1, 0))
    : undefined;
  const anchor = element.align === 'center' ? 'middle' : element.align === 'right' ? 'end' : 'start';
  const x = element.x + (anchor === 'middle' ? element.w / 2 : anchor === 'end' ? element.w : 0);
  const used = lines.length * element.fontSize * 1.35,
    offset =
      element.verticalAlign === 'middle'
        ? Math.max(0, (element.h - used) / 2)
        : element.verticalAlign === 'bottom'
          ? Math.max(0, element.h - used)
          : 0;
  return (
    <text
      x={x}
      y={element.y + offset + element.fontSize * 0.91}
      fontStyle={element.italic ? 'italic' : undefined}
      fontSize={element.fontSize}
      fill={element.color}
      fontFamily={
        element.font
          ? `"${element.font}", "${element.fontFarEast ?? element.font}", "Yu Gothic", sans-serif`
          : undefined
      }
      fontWeight={element.bold ? 700 : 400}
      letterSpacing={element.spacing}
      textAnchor={anchor}
    >
      {lines.map((line, i) => (
        <tspan x={x} dy={i ? (element.lineHeight ?? element.fontSize * 1.35) : 0} key={i}>
          {element.runs?.length
            ? lineParts(element, line, starts?.[i]).map((part, j) =>
                part.color || part.bold !== undefined ? (
                  <tspan
                    key={j}
                    fill={part.color}
                    fontWeight={part.bold === undefined ? undefined : part.bold ? 700 : 400}
                  >
                    {part.text}
                  </tspan>
                ) : (
                  part.text
                ),
              )
            : line}
        </tspan>
      ))}
    </text>
  );
}

function SmartArt({ element: e }: { element: SmartArtElement }) {
  if (!e.items.length) return null;
  const item = (index: number, x: number, y: number, w: number, h: number) => (
    <g key={`item${index}`}>
      <rect x={x} y={y} width={w} height={h} rx="5" fill={e.fills?.[index] ?? e.accent} />
      <Text
        element={{
          kind: 'text',
          x: x + 10,
          y: y + 13,
          w: w - 20,
          h: h - 20,
          text: e.items[index].label,
          fontSize: e.fontSize,
          color: e.inks?.[index] ?? e.color,
          bold: true,
          align: 'center',
        }}
      />
      {e.items[index].description && (
        <Text
          element={{
            kind: 'text',
            x: x + 10,
            y: y + h * 0.53,
            w: w - 20,
            h: h * 0.44,
            text: e.items[index].description!,
            fontSize: Math.max(11, e.fontSize - 4),
            color: e.inks?.[index] ?? e.color,
            align: 'center',
          }}
        />
      )}
    </g>
  );
  const { boxes, links } = diagramGeometry(e);
  return (
    <g>
      {links.map(({ points, arrow }, i) => {
        const [a, b] = points.slice(-2),
          angle = Math.atan2(b.y - a.y, b.x - a.x),
          head = (turn: number) => `${b.x - 8 * Math.cos(angle + turn)} ${b.y - 8 * Math.sin(angle + turn)}`;
        return (
          <g key={`link${i}`} stroke={e.accent} strokeWidth="1.5" fill="none">
            <polyline points={points.map(p => `${p.x},${p.y}`).join(' ')} />
            {arrow && <path d={`M${head(0.6)} L${b.x} ${b.y} L${head(-0.6)}`} />}
          </g>
        );
      })}
      {boxes.map(b => item(b.index, b.x, b.y, b.w, b.h))}
    </g>
  );
}

function Element({ element: e, textColor }: { element: SceneElement; textColor: string }) {
  const id = `de-grad-${React.useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  if (e.kind === 'text') return <Text element={e} />;
  if (e.kind === 'line')
    return (
      <line
        x1={e.x}
        y1={e.y + (e.flipY ? e.h : 0)}
        x2={e.x + e.w}
        y2={e.y + (e.flipY ? 0 : e.h)}
        stroke={e.stroke}
        strokeWidth={e.strokeWidth ?? 1}
        strokeDasharray={e.dash ? '6 4' : undefined}
        markerEnd={e.arrow ? 'url(#de-arrow)' : undefined}
        markerStart={e.arrowStart ? 'url(#de-arrow-start)' : undefined}
      />
    );
  if (e.kind === 'chart') return <ChartPreview element={e} textColor={textColor} />;
  if (e.kind === 'smartart') return <SmartArt element={e} />;
  if (e.kind === 'table')
    return (
      <g>
        {tableParts(e).map((part, i) => (
          <Element key={i} element={part} textColor={textColor} />
        ))}
      </g>
    );
  if (e.kind === 'image')
    return (
      <image
        x={e.x}
        y={e.y}
        width={e.w}
        height={e.h}
        // A photo of the app's image store fills its box, cut where PowerPoint cuts it.
        preserveAspectRatio={e.src ? photoFit(e.crop) : undefined}
        href={
          e.src
            ? `/api/images/${e.src}`
            : e.svg
              ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(e.svg)}`
              : `data:image/png;base64,${e.png}`
        }
      />
    );
  const gradient = e.gradient && e.fill !== 'none' ? e.gradient : undefined,
    shadow = e.shadow;
  const paint: Paint = {
    fill: gradient ? `url(#${id})` : e.fill === 'none' ? 'none' : e.fill,
    fillOpacity: e.opacity,
    stroke: e.stroke,
    strokeWidth: e.strokeWidth,
    strokeDasharray: e.dash ? '6 4' : undefined,
    transform: e.rotation ? `rotate(${e.rotation} ${e.x + e.w / 2} ${e.y + e.h / 2})` : undefined,
    style: shadow
      ? {
          filter: `drop-shadow(${shadow.x}px ${shadow.y}px ${shadow.blur / 2}px ${shadow.color}${Math.round(
            shadow.opacity * 255,
          )
            .toString(16)
            .padStart(2, '0')})`,
        }
      : undefined,
  };
  return (
    <>
      {gradient && (
        <defs>
          {/* The angle as in CSS (0 upwards, 90 to the right); SVG's own direction is to the right. */}
          <linearGradient id={id} gradientTransform={`rotate(${gradient.angle - 90} .5 .5)`}>
            {gradient.stops.map((stop, i) => (
              <stop key={i} offset={stop.at} stopColor={stop.color} stopOpacity={stop.op} />
            ))}
          </linearGradient>
        </defs>
      )}
      <Shape element={e} paint={paint} />
    </>
  );
}
type Paint = Pick<
  React.SVGAttributes<SVGElement>,
  'fill' | 'fillOpacity' | 'stroke' | 'strokeWidth' | 'strokeDasharray' | 'transform' | 'style'
>;
function Shape({ element: e, paint }: { element: ShapeElement; paint: Paint }) {
  if (e.path)
    return (
      <path
        d={e.path}
        {...paint}
        markerEnd={e.arrow ? 'url(#de-arrow)' : undefined}
        markerStart={e.arrowStart ? 'url(#de-arrow-start)' : undefined}
      />
    );
  if (e.shape === 'ellipse')
    return <ellipse cx={e.x + e.w / 2} cy={e.y + e.h / 2} rx={e.w / 2} ry={e.h / 2} {...paint} />;
  if (e.shape === 'donut')
    return (
      <g {...paint}>
        <ellipse
          cx={e.x + e.w / 2}
          cy={e.y + e.h / 2}
          rx={e.w * 0.375}
          ry={e.h * 0.375}
          fill="none"
          stroke={e.fill}
          strokeWidth={Math.min(e.w, e.h) * 0.25}
        />
      </g>
    );
  const points = presetOutline(e.shape, e.w, e.h);
  if (points) return <polygon points={points.map((v, i) => v + (i % 2 ? e.y : e.x)).join(' ')} {...paint} />;
  return (
    <rect
      x={e.x}
      y={e.y}
      width={e.w}
      height={e.h}
      rx={e.shape === 'roundRect' ? (e.radius ?? 0.12) * Math.min(e.w, e.h) : 0}
      {...paint}
    />
  );
}

/** Outlines around changed places (refreshed numbers). Drawn only in the app, never exported. */
function Marks({ marks }: { marks: Rect[] }) {
  return (
    <g className="refresh-marks" aria-hidden="true">
      {marks.map((r, i) => (
        <rect
          key={i}
          x={r.x - 4}
          y={r.y - 4}
          width={r.w + 8}
          height={r.h + 8}
          rx="5"
          fill="#f2b33d22"
          stroke="#d9901a"
          strokeWidth="3"
          strokeDasharray="7 4"
        />
      ))}
    </g>
  );
}

export function SlidePreview({
  document,
  index,
  nativeUrl,
  marks,
}: {
  document: RenderDocument;
  index: number;
  nativeUrl?: string;
  marks?: Rect[];
}) {
  const slide = document.slides[index];
  if (!slide) return null;
  if (nativeUrl)
    return marks?.length ? (
      <>
        <img src={nativeUrl} alt={slide.title} loading="lazy" />
        <svg className="mark-layer" viewBox={`0 0 ${document.width} ${document.height}`} aria-hidden="true">
          <Marks marks={marks} />
        </svg>
      </>
    ) : (
      <img src={nativeUrl} alt={slide.title} loading="lazy" />
    );
  return (
    <svg
      viewBox={`0 0 ${document.width} ${document.height}`}
      role="img"
      aria-label={slide.title}
      style={{
        background: slide.background ?? document.theme.background,
        fontFamily: `"${document.theme.font}", "Yu Gothic UI", sans-serif`,
      }}
    >
      <title>{slide.title}</title>
      <defs>
        <marker id="de-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto">
          <path d="M0 0 L10 5 L0 10 z" fill="context-stroke" />
        </marker>
        <marker
          id="de-arrow-start"
          viewBox="0 0 10 10"
          refX="1"
          refY="5"
          markerWidth="5"
          markerHeight="5"
          orient="auto-start-reverse"
        >
          <path d="M0 0 L10 5 L0 10 z" fill="context-stroke" />
        </marker>
      </defs>
      {slide.elements.map((element, i) => (
        <Element key={i} element={element} textColor={document.theme.muted} />
      ))}
      {marks?.length ? <Marks marks={marks} /> : null}
    </svg>
  );
}
