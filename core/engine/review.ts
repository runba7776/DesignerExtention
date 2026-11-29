import { randomUUID } from 'node:crypto';
import { storage } from '../storage.js';
import path from 'node:path';
import {
  GENERATION_OUTPUT_TOKENS,
  REVIEW_BATCH_SIZE,
  REVIEW_OUTPUT_TOKENS,
  type DeckSpec,
  type DeckVariant,
  type LayoutIssue,
  type Outline,
  type PhotoSide,
  type PolishState,
  type ReviewHint,
  type SlideSpec,
} from '../shared/contracts.js';
import { AppError } from '../errors.js';
import { validateReview } from '../validation.js';
import { fitProblems, assertTextFits } from '../text-fit.js';
import { improveTextFit } from '../shared/layout-selection.js';
import { applySavedDesign } from '../design-application.js';
import { draftMarks } from '../shared/blanks.js';
import { coverCrop } from '../shared/free-design.js';
import type { SessionEngine } from '../engine.js';
import type { SessionState } from './session-state.js';
import { continued, plainOutline } from './helpers.js';

/** A page made again after the look at it, with its picture when it was drawn in a browser. */
interface RemadePage {
  slide: SlideSpec;
  shot?: string;
}
/** The pictures of the pages a look is given (drawn in PowerPoint when final) and the HTML each page was read from. */
interface Look {
  shots: Record<string, string>;
  html: Record<string, string>;
  final: boolean;
}

/** Pages touched up after one look at most: one call each, one after another (a subscription takes one call at a time). */
const TOUCH_UPS = 4;
/** Pages written in HTML made again after one look at most (a monthly plan keeps its quota for the user's own fixes). */
const HTML_TOUCH_UPS = 2;
/** Text PowerPoint left over other text, past its box or in a chevron's cut-in is a high problem; text close to the
 * edge of its card is a medium one. */
const LAYOUT_HINTS: Record<LayoutIssue['kind'], (issue: LayoutIssue) => Omit<ReviewHint, 'slideId' | 'title'>> = {
  overlap: i => ({
    severity: 'high',
    what: `「${i.text}」が${i.other ? `「${i.other}」` : 'ほかの文字'}と重なっています`,
    fix: '言葉は削らずに、重ならないよう位置をずらすか、枠を広げます',
  }),
  overflow: i => ({
    severity: 'high',
    what: `「${i.text}」が枠からはみ出しています`,
    fix: '言葉は削らずに、枠を広げるか、文字を少し小さくします',
  }),
  notch: i => ({
    severity: 'high',
    what: `「${i.text}」が矢印の切り欠きにかかっています`,
    fix: '言葉は削らずに、矢印の左右の余白を広げるか、矢印を高くして折り返すか、文字を矢印の下に置きます',
  }),
  edge: i => ({
    severity: 'medium',
    what: `「${i.text}」が囲みの端に接しています`,
    fix: '言葉は削らずに、囲みを広げて余白を取ります',
  }),
};
/** What PowerPoint's check of the drawn text found, as findings on the deck's pages. */
function layoutHints(slides: SlideSpec[], issues: LayoutIssue[] = []): ReviewHint[] {
  return issues.flatMap(issue => {
    const slide = slides[issue.slide - 1];
    return slide ? [{ slideId: slide.id, title: slide.title, ...LAYOUT_HINTS[issue.kind](issue), layout: true }] : [];
  });
}
/** Text PowerPoint left over other text, past its box or in a cut-in on each page (text close to an edge not counted). */
function badText(slides: SlideSpec[], issues: LayoutIssue[] = []) {
  const count = new Map<string, number>();
  for (const issue of issues) {
    const slide = slides[issue.slide - 1];
    if (slide && issue.kind !== 'edge') count.set(slide.id, (count.get(slide.id) ?? 0) + 1);
  }
  return count;
}
/** What PowerPoint's check of the drawn text found in the variant's last drawing (read through a call: the drawing
 * is dropped and made again in between). */
const renderIssues = (variant: DeckVariant) => variant.render?.issues;
/** A finding of the look that is the app's to act on without making the page again (a photo it replaces). */
const photoOnly = (hint: ReviewHint) => (hint as ReviewHint & { photo?: boolean }).photo === true;
/** The look's words for a new photo, with a finding that its photo is not to be used. */
const newPhotoWords = (hint: ReviewHint) => (hint as ReviewHint & { q?: string }).q;
/** A finding about a place the user fills in (［実施日］) is not acted on: the place is the user's to fill. */
const BLANK = /［|未記入|記入欄/;
/** The photos of a page. */
const photosOf = (slide: SlideSpec) => (slide.design?.elements ?? []).flatMap(e => (e.t === 'image' ? [e] : []));
/** A page as the look is told of it: with the words its photos were found by, for new ones if they are not to be
 * used (the same words find the same kind of picture). */
const lookedAt = (slide: SlideSpec) => {
  const photos = photosOf(slide).map(e => e.q);
  return { id: slide.id, title: slide.title, ...(photos.length ? { photos } : {}) };
};

/** The one photo of a page, when its cut can move towards the side (it is cut along that side). */
function photoToMove(slide: SlideSpec, side: PhotoSide) {
  const photos = photosOf(slide),
    [photo] = photos;
  if (photos.length !== 1 || !photo.iw || !photo.ih) return undefined;
  const moved = coverCrop(photo.iw, photo.ih, photo.w, photo.h, side);
  return String(moved) === String(coverCrop(photo.iw, photo.ih, photo.w, photo.h)) ? undefined : photo;
}

/** Looking at drawn pages as pictures: samples of the directions, the look after the deck is shown, a page on request. */
export class ReviewService {
  constructor(private readonly engine: SessionEngine) {}

  /** Shows the drawn pages to the AI, a deck of usual length in one look so that its pages are compared too. What it
   * finds is shown for the user to fix. A local model has a page made from a layout in place of its design (no
   * HTML at hand) made again once, when the page has a high or medium problem or one the app found (up to
   * TOUCH_UPS, high ones first); a monthly plan has a page written in HTML made again once from its HTML and its
   * picture, when it has a high problem (up to HTML_TOUCH_UPS). Returns the new pages (checked, not yet finished), the findings acted on by page,
   * the other findings, and the pages that could not be made again. Nothing in the deck is changed here. */
  private async reviewPages(
    state: SessionState,
    outline: Outline,
    slides: SlideSpec[],
    look: Look,
    compact: boolean,
    known: ReviewHint[] = [],
  ) {
    const pages = slides.filter(s => look.shots[s.id]),
      hints: ReviewHint[] = [],
      severe = new Map<string, ReviewHint[]>(),
      replaced: Record<string, RemadePage> = {},
      unresolved: string[] = [];
    // What the app found itself (a note to the maker left on a slide, a part close to a side, the same kind of page
    // three in a row) is weighed with what the AI finds.
    for (const hint of known) severe.set(hint.slideId, [...(severe.get(hint.slideId) ?? []), hint]);
    const crops = new Map<string, PhotoSide>();
    let checked = 0,
      photos = false;
    const size = Math.ceil(pages.length / Math.ceil(pages.length / REVIEW_BATCH_SIZE));
    for (let i = 0; i < pages.length && this.engine.ai.callsLeft(state); i += size) {
      const batch = pages.slice(i, i + size);
      try {
        const reply = validateReview(
          await this.engine.ai.complete(
            state,
            'review',
            { pages: batch.map(lookedAt), ...(look.final ? { final: true } : {}) },
            REVIEW_OUTPUT_TOKENS,
            undefined,
            batch.map(s => look.shots[s.id]),
          ),
          batch.map(s => s.id),
        );
        checked += batch.length;
        for (const page of reply) {
          const slide = batch.find(s => s.id === page.id)!;
          if (await this.passOverPhotos(slide, page.problems)) photos = true;
          for (const problem of page.problems) {
            const hint: ReviewHint = { slideId: page.id, title: slide.title, ...problem };
            // A photo cut in the wrong place is the app's to move, with no call to the AI (not one being replaced).
            if (problem.crop && look.final && !page.problems.some(p => p.photo) && photoToMove(slide, problem.crop)) {
              crops.set(page.id, problem.crop);
              hints.push({ ...hint, fixed: true });
            } else if (problem.severity !== 'low' && !BLANK.test(problem.what + problem.fix))
              severe.set(page.id, [...(severe.get(page.id) ?? []), hint]);
            else hints.push(hint);
          }
        }
      } catch (error) {
        if (error instanceof AppError && error.code === 'CALL_LIMIT') break;
        state.session.warnings.push(
          '描画したページの画像による見直しを一部行えませんでした。作成した資料はそのまま使えます。',
        );
      }
    }
    // Touching up every page with a high or medium finding took about four in ten of a deck's calls, and one in four
    // touched-up pages came out no better and was put back (Claude, 8 and 12 pages, 2026-11-11, made again from
    // the findings alone); gemma4 made some pages worse and called all of them better. So a page in HTML is made
    // again only on a monthly plan, for a high problem other than its photo (which the app replaces), at most
    // HTML_TOUCH_UPS of them, and from its own HTML and picture; the other findings are shown for the user to fix.
    const route = this.engine.route(state),
      high = (found: ReviewHint[]) => found.some(h => h.severity === 'high' && !photoOnly(h));
    for (const [id, found] of severe)
      if (look.html[id] ? !route.remakesHtmlInLook || !high(found) : !route.remakesInLook) {
        hints.push(...found);
        severe.delete(id);
      }
    // One page per call (several pages in one answer can run past its limit, and then all of them are lost), the
    // pages with a high problem first.
    const at = (id: string) => slides.findIndex(s => s.id === id),
      order = [...severe].sort(([x, a], [y, b]) => Number(high(b)) - Number(high(a)) || at(x) - at(y));
    let inHtml = 0;
    for (const [index, [id, found]] of order.entries()) {
      const seen = look.html[id] ? { html: look.html[id], shot: look.shots[id] } : undefined,
        room = seen ? inHtml++ < HTML_TOUCH_UPS : index < TOUCH_UPS;
      const done =
        room && this.engine.ai.callsLeft(state)
          ? await this.redoPages(
              state,
              outline,
              slides,
              [id],
              found
                .map(
                  h =>
                    `${id}：${h.what}。${h.fix}${newPhotoWords(h) ? `（写真の検索語は「${newPhotoWords(h)}」にします）` : ''}`,
                )
                .join(' '),
              compact,
              true,
              seen,
            )
          : {};
      if (done[id]) replaced[id] = done[id];
      else unresolved.push(id);
    }
    return { checked, hints, severe, replaced, unresolved, photos, crops };
  }
  /** The photos of a page the look said are not to be used: the next placing takes others, whatever the AI writes.
   * A page's one photo is looked for again by the look's own words when it gave them: by the same words, the next
   * picture was of the same wrong kind ("office table documents laptop" found a periodic table, then the same table
   * in another language; a passed-over micrograph came back at another magnification, 2026-11-29). */
  private async passOverPhotos(slide: SlideSpec, problems: { photo?: boolean; q?: string }[]) {
    const rejected = problems.filter(p => p.photo);
    if (!rejected.length) return false;
    const images = this.engine.options.images;
    await images?.passOver(slide);
    const words = rejected.find(p => p.q)?.q,
      photos = photosOf(slide);
    if (images && words && photos.length === 1) photos[0].q = words;
    return true;
  }
  /** Makes the given pages again with the finding from the look at them. seen: the one page's HTML and its picture
   * as the look saw it, for the maker to fix what was seen and keep the rest. Returns the new versions that pass the
   * checks, with their pictures when drawn in a browser; a page missing from the result keeps its earlier version. */
  private async redoPages(
    state: SessionState,
    outline: Outline,
    slides: SlideSpec[],
    ids: string[],
    detail: string,
    compact: boolean,
    again = true,
    seen?: { html?: string; shot?: string },
  ): Promise<Record<string, RemadePage>> {
    const targetSlides = outline.slides.filter(s => ids.includes(s.id)),
      shown = ids.length === 1 && seen?.shot ? seen : undefined,
      previousHtml = shown?.html && this.engine.pages.htmlFor(state) ? shown.html.slice(0, 40_000) : undefined;
    try {
      const response: any = await this.engine.ai.complete(
        state,
        'generate',
        {
          outline,
          targetSlides,
          messages: state.session.messages,
          compactOutput: compact,
          continuedFrom: slides.filter(s => !ids.includes(s.id)).map(continued),
          repair: {
            reason: 'VISUAL_REVIEW',
            instruction: shown
              ? `描画したページを画像で見直して見つかった問題です。添付の画像は、このページを${previousHtml ? 'previousHtmlから' : ''}描いた結果です。画像で問題の場所を確かめ、文章・数値・出典と、うまくいっている構図・配色・写真は保ったまま、指摘された部分の配置と大きさを直してください。`
              : '描画したページを画像で見直して見つかった問題です。文章・数値・出典は保ったまま、指摘されたページの図と配置を直してください。',
            detail: detail.slice(0, 1500),
            ...(previousHtml ? { previousHtml } : {}),
          },
        },
        Math.min(GENERATION_OUTPUT_TOKENS, 3000 + targetSlides.length * 5500),
        undefined,
        shown ? [shown.shot!] : undefined,
      );
      if (!response || response.mode !== outline.mode || !Array.isArray(response.slides)) return {};
      if (this.engine.pages.htmlFor(state))
        await this.engine.pages.layoutPages(state, outline, response.slides.slice(0, targetSlides.length));
      const done: Record<string, RemadePage> = {},
        refused: { id: string; why: string }[] = [];
      targetSlides.forEach((target, i) => {
        try {
          const slide = this.engine.pages.checkPage(state, response.slides[i], target.id),
            marks = draftMarks(slide);
          if (marks.length)
            throw new AppError(
              422,
              `${target.id}：作り手向けのメモか空欄（「${marks[0].sample}」）が残っています。未定の事実は［項目名］の記入欄にし、メモはノートへ移してください。`,
              'INVALID_CONTENT',
            );
          const shot = response.slides[i]?.shot;
          done[target.id] = { slide, ...(typeof shot === 'string' ? { shot } : {}) };
        } catch (error) {
          refused.push({ id: target.id, why: error instanceof Error ? error.message : '検査を通りませんでした' });
        }
      });
      // A remade page refused by the checks is often better than the earlier one in every other way, so
      // it is asked once more with what the checks found.
      if (refused.length && again && this.engine.ai.callsLeft(state))
        Object.assign(
          done,
          await this.redoPages(
            state,
            outline,
            slides,
            refused.map(r => r.id),
            `${detail} / 作り直した案は次の検査で通りませんでした。見直しの指摘を生かしたまま直してください：${refused.map(r => r.why).join(' ')}`,
            compact,
            false,
            seen,
          ),
        );
      return done;
    } catch {
      return {};
    }
  }
  /** A second look at remade pages, as pictures: a remake can bring a new problem (text hidden under a shape
   * that was moved, for example). Given each page's picture from before (drawn the same way), the AI compares the
   * two and says whether the page got better. Returns the findings per page; pages without a picture are not
   * looked at. */
  private async lookAgain(
    state: SessionState,
    pages: { slide: SlideSpec; shot?: string; before?: string; asked?: string[] }[],
    final = false,
  ) {
    const found: Record<
      string,
      {
        better?: boolean;
        problems: ReturnType<typeof validateReview>[number]['problems'];
      }
    > = {};
    const drawn = pages.filter((p): p is typeof p & { shot: string } => !!p.shot),
      compare = drawn.every(p => p.before);
    for (let i = 0; i < drawn.length && this.engine.ai.callsLeft(state); i += REVIEW_BATCH_SIZE) {
      const batch = drawn.slice(i, i + REVIEW_BATCH_SIZE);
      try {
        const reply = validateReview(
          await this.engine.ai.complete(
            state,
            'review',
            {
              pages: batch.map(p => ({
                ...lookedAt(p.slide),
                ...(compare && p.asked ? { asked: p.asked } : {}),
              })),
              ...(compare ? { compare: true } : {}),
              ...(final ? { final: true } : {}),
            },
            REVIEW_OUTPUT_TOKENS,
            undefined,
            batch.flatMap(p => (compare ? [p.before!, p.shot] : [p.shot])),
          ),
          batch.map(p => p.slide.id),
        );
        for (const { id, ...page } of reply) found[id] = page;
      } catch (error) {
        if (error instanceof AppError && error.code === 'CALL_LIMIT') break;
      }
    }
    return found;
  }
  /** A remade page gets the finishing the deck had (saved design, text fit); undefined when it no longer fits. */
  private finishPage(state: SessionState, deck: DeckSpec, slide: SlideSpec): SlideSpec | undefined {
    let single: DeckSpec = { ...deck, slides: [slide] };
    const saved = state.settings.preferredDesignId && state.design;
    if (saved) single = applySavedDesign(single, state.design!, false, this.engine.pages.templateTheme(state)).deck;
    single = improveTextFit(single);
    if (fitProblems(single).length) return undefined;
    if (saved) single = applySavedDesign(single, state.design!, true, this.engine.pages.templateTheme(state)).deck;
    try {
      assertTextFits(single);
    } catch {
      return undefined;
    }
    return single.slides[0];
  }
  /** The look at the drawn pages, after the deck is shown: what it finds becomes hints for the user to fix. Only a
   * local model's page made from a layout is made again (the earlier version is kept to go back to), and a photo
   * the look rejects or finds cut in the wrong place is replaced or moved by the app. */
  async polish(id: string) {
    return this.engine.lock(id, async state => {
      const job = state.polish,
        status = state.session.polish;
      if (!status || status.state !== 'pending') throw new AppError(409, '見直す資料がありません。');
      if (state.showcase) return this.engine.sample.replayPolish(state);
      const variant = job && state.session.variants.find(v => v.id === job.variantId);
      if (!job || !variant) {
        state.session.polish = { state: 'skipped' };
        delete state.polish;
        return state.session;
      }
      const started = Date.now(),
        startCalls = state.session.usage.calls,
        operation = state.repairOperation;
      // Its own operation: the calls of writing the pages do not count against this one's 12.
      state.repairOperation = { remaining: 0, startedCalls: startCalls };
      try {
        // The pages are looked at as the user will see them, drawn in PowerPoint with their photos (as the browser
        // drew them when PowerPoint cannot draw).
        const drawn = await this.drawnPages(variant),
          // What PowerPoint's check of the drawn text found is weighed with what the look finds.
          firstIssues = drawn ? renderIssues(variant) : undefined;
        const result = await this.reviewPages(
          state,
          job.outline,
          variant.deck.slides,
          { shots: drawn ?? job.shots, html: job.html, final: !!drawn },
          job.compact,
          [...job.findings, ...layoutHints(variant.deck.slides, firstIssues)],
        );
        const fixed: string[] = [],
          unresolved = [...result.unresolved],
          versions: NonNullable<PolishState['versions']> = {};
        const remade: { slide: SlideSpec; shot?: string }[] = [];
        for (const [slideId, page] of Object.entries(result.replaced)) {
          const at = variant.deck.slides.findIndex(s => s.id === slideId),
            finished = at >= 0 ? this.finishPage(state, variant.deck, page.slide) : undefined;
          if (!finished) {
            unresolved.push(slideId);
            continue;
          }
          versions[slideId] = {
            before: structuredClone(variant.deck.slides[at]),
            after: structuredClone(finished),
            applied: 'after',
          };
          variant.deck.slides[at] = finished;
          fixed.push(slideId);
          remade.push({ slide: finished, ...(page.shot ? { shot: page.shot } : {}) });
        }
        // The remade pages are drawn the same way again and compared with how they were; one that did not get better
        // or has a high problem of its own is not used (the user can still switch to it), and its other findings
        // join the hints.
        let after: Record<string, string> | undefined, afterBad: Map<string, number> | undefined;
        if (remade.length && drawn) {
          delete variant.render;
          await this.engine.placeImages(state);
          after = await this.drawnPages(variant);
          if (after) afterBad = badText(variant.deck.slides, renderIssues(variant));
        }
        const beforeBad = badText(variant.deck.slides, firstIssues);
        const before = after ? drawn : job.shots,
          second = remade.length
            ? await this.lookAgain(
                state,
                remade.map(p => ({
                  slide: p.slide,
                  shot: after?.[p.slide.id] ?? p.shot,
                  before: before?.[p.slide.id],
                  asked: (result.severe.get(p.slide.id) ?? []).map(h => h.what),
                })),
                !!after,
              )
            : {},
          secondHints: ReviewHint[] = [];
        for (const slideId of [...fixed]) {
          const { better, problems = [] } = second[slideId] ?? {},
            page = variant.deck.slides.find(s => s.id === slideId)!,
            title = page.title;
          await this.passOverPhotos(page, problems);
          const high = problems.filter(p => p.severity === 'high'),
            // A remake that left more text over text (or past its box) than before is not used, whatever the look says.
            worse = !!afterBad && (afterBad.get(slideId) ?? 0) > (beforeBad.get(slideId) ?? 0);
          if (high.length || better === false || worse) {
            const at = variant.deck.slides.findIndex(s => s.id === slideId);
            variant.deck.slides[at] = structuredClone(versions[slideId].before);
            versions[slideId].applied = 'before';
            fixed.splice(fixed.indexOf(slideId), 1);
            unresolved.push(slideId);
            secondHints.push(
              ...high.map(p => ({
                slideId,
                title,
                ...p,
                what: `作り直した版にも重い問題：${p.what}`,
                unresolved: true,
              })),
              ...(worse
                ? [
                    {
                      slideId,
                      title,
                      severity: 'high' as const,
                      what: '作り直した版は文字の重なり・はみ出しが増えたため、使っていません',
                      fix: '「確認のヒント」から作り直した版に切り替えて見比べられます',
                      unresolved: true,
                    },
                  ]
                : []),
            );
          } else secondHints.push(...problems.map(p => ({ slideId, title, ...p })));
        }
        for (const [slideId, side] of result.crops) {
          const photo = photoToMove(
            variant.deck.slides.find(s => s.id === slideId)!,
            side,
          );
          if (photo) photo.focus = side;
        }
        if (Object.keys(versions).length || result.photos || result.crops.size) delete variant.render;
        // Findings of the first look at a page that was remade described its old version; the second look replaces them.
        const hints = [...result.hints.filter(h => !fixed.includes(h.slideId)), ...secondHints];
        for (const slideId of unresolved)
          hints.push(...(result.severe.get(slideId) ?? []).map(h => ({ ...h, unresolved: true })));
        for (const slideId of fixed) hints.push(...result.severe.get(slideId)!.map(h => ({ ...h, fixed: true })));
        const order = (slideId: string) => job.outline.slides.findIndex(s => s.id === slideId),
          rank = { high: 0, medium: 1, low: 2 } as const;
        // What PowerPoint's check found is shown by itself after the deck is drawn again; a hint says only that a
        // remake cleared it.
        state.session.reviewHints = hints
          .filter(h => !h.layout || (h.fixed && !!afterBad && !afterBad.get(h.slideId)))
          .sort((a, b) => order(a.slideId) - order(b.slideId) || rank[a.severity] - rank[b.severity]);
        const calls = state.session.usage.calls - startCalls,
          notes = hints.filter(h => !h.fixed && !h.unresolved).length;
        state.session.reviewReport = { checked: result.checked, fixed, unresolved, calls };
        state.session.polish = {
          state: 'done',
          variantId: job.variantId,
          pages: result.checked,
          seconds: Math.round((Date.now() - started) / 1000),
          ...(Object.keys(versions).length ? { versions } : {}),
        };
        if (result.checked)
          state.session.messages.push({
            role: 'assistant',
            text: `描画した${result.checked}枚を画像で見直しました。${fixed.length ? `${fixed.every(slideId => job.html[slideId]) ? '重い問題が見つかった' : '型で作った'}${fixed.length}枚を${fixed.every(slideId => job.html[slideId]) ? '作り直しました' : 'デザインし直しました'}${fixed.every(slideId => second[slideId]?.better) ? '。直す前と見比べて、良くなったページだけを使っています' : ''}（「確認のヒント」から直す前に戻せます）。` : ''}${unresolved.length ? `${unresolved.length}枚は自動で直せなかったため、確認のヒントに載せています。` : ''}${notes ? `気づいた点${notes}件は「確認のヒント」にあります。自動では直していないので、直すページを選んで指示するか「見直す」を押してください。` : fixed.length || unresolved.length ? '' : '直したほうがよい問題は見つかりませんでした。'}この見直しのAI呼び出しは${calls}回です。`,
          });
      } catch {
        state.session.polish = { state: 'failed' };
        state.session.warnings.push(
          '描画したページの画像による見直しを行えませんでした。作成した資料はそのまま使えます。',
        );
      } finally {
        state.repairOperation = operation;
        delete state.polish;
      }
      return state.session;
    });
  }
  /** Samples of one offered direction before the user picks: its cover and its most telling page, made
   * as real pages. When that direction is picked, these pages are used in the deck as they are. */
  async previewProposal(id: string, index: unknown) {
    return this.engine.lock(
      id,
      async state => {
        const set = state.session.proposals,
          proposal = typeof index === 'number' && Number.isInteger(index) ? set?.items[index] : undefined;
        if (!set || !proposal) throw new AppError(400, '見本を作る構成案を選んでください。');
        if (proposal.preview || proposal.previewError || state.session.variants.length) return state.session;
        if (
          state.settings.proposalPreviews === false ||
          !this.engine.pages.freeDesign(state) ||
          !this.engine.route(state).cloud
        )
          throw new AppError(409, '見本は、月額版の自動作成でAIがデザインするときに作れます。');
        const outline = proposal.outline,
          ids = [...new Set(['slide-1', proposal.previewSlide].filter((v): v is string => !!v))];
        const targetSlides = outline.slides.filter(s => ids.includes(s.id));
        // Its own operation; notes about these pages (sources, palette) do not stay with the session.
        const operation = state.repairOperation,
          warnings = [...state.session.warnings];
        state.repairOperation = { remaining: 0, startedCalls: state.session.usage.calls };
        try {
          const response: any = await this.engine.ai.complete(
            state,
            'generate',
            { outline, targetSlides, messages: state.session.messages, compactOutput: true, continuedFrom: [] },
            Math.min(GENERATION_OUTPUT_TOKENS, 3000 + targetSlides.length * 5500),
          );
          if (!response || response.mode !== outline.mode || !Array.isArray(response.slides))
            throw new AppError(422, '見本のページが返されませんでした。', 'INVALID_CONTENT');
          if (this.engine.pages.htmlFor(state))
            await this.engine.pages.layoutPages(state, outline, response.slides.slice(0, targetSlides.length));
          const slides: SlideSpec[] = [],
            shots: Record<string, string> = {},
            html: Record<string, string> = {};
          targetSlides.forEach((target, i) => {
            try {
              const raw = response.slides[i];
              slides.push(this.engine.pages.checkPage(state, raw, target.id));
              if (typeof raw.shot === 'string') {
                shots[target.id] = raw.shot;
                html[target.id] = raw.shotHtml;
              }
            } catch {
              /* this page is not shown */
            }
          });
          if (!slides.length) throw new AppError(422, '見本のページが検査を通りませんでした。', 'INVALID_CONTENT');
          const deck: DeckSpec = {
            id: randomUUID(),
            title: outline.title,
            mode: outline.mode,
            themeId: this.engine.preferredTheme,
            slides: structuredClone(slides),
          };
          this.engine.pages.styleDeck(state, deck, outline);
          proposal.preview = improveTextFit(deck);
          (state.previewSeeds ??= []).push({ outline: plainOutline(outline), slides, shots, html });
        } catch (error) {
          proposal.previewError =
            error instanceof AppError && error.code !== 'CALL_LIMIT'
              ? '見本を作れませんでした。構成案の文章から選んでください。'
              : '見本を作れませんでした（AIの呼び出しの上限）。';
        } finally {
          state.repairOperation = operation;
          state.session.warnings = warnings;
        }
        return state.session;
      },
      false,
    );
  }
  /** The user asks for one page to be looked at as a picture and made again with what is seen. Every
   * finding counts here (the user chose the page); the earlier version is kept to go back to. */
  async refinePage(id: string, variantId: unknown, slideId: unknown) {
    return this.engine.lock(id, async state => {
      if (state.session.phase !== 'ready' || !state.session.outline)
        throw new AppError(409, 'スライドを作成してから見直してください。');
      const variant = this.engine.variant(state, variantId),
        at = typeof slideId === 'string' ? variant.deck.slides.findIndex(s => s.id === slideId) : -1;
      if (at < 0) throw new AppError(404, '見直すページが見つかりません。');
      if (!this.engine.pages.canLook(state))
        throw new AppError(
          409,
          'ページの見直しは、月額版か画像を読めるローカルLLMで、AIがデザインした資料に使えます（伏せ字を使うプロジェクトを除く）。',
          'LOOK_UNAVAILABLE',
        );
      const slide = variant.deck.slides[at],
        outline = state.session.outline,
        image = await this.pageImage(variant, at);
      const operation = state.repairOperation,
        startCalls = state.session.usage.calls;
      state.repairOperation = { remaining: 0, startedCalls: startCalls };
      try {
        const reply = validateReview(
          await this.engine.ai.complete(
            state,
            'review',
            { pages: [lookedAt(slide)], focus: true, final: true },
            REVIEW_OUTPUT_TOKENS,
            undefined,
            [image],
          ),
          [slide.id],
        );
        const problems = reply[0]?.problems ?? [];
        await this.passOverPhotos(slide, problems);
        const others = (state.session.reviewHints ?? []).filter(h => h.slideId !== slide.id),
          findings = problems.map(p => ({ slideId: slide.id, title: slide.title, ...p }));
        if (!problems.length) {
          state.session.messages.push({
            role: 'assistant',
            text: `${at + 1}枚目を画像で見直しましたが、直すべき点は見つかりませんでした。`,
          });
          return state.session;
        }
        const page = (
          await this.redoPages(
            state,
            outline,
            variant.deck.slides,
            [slide.id],
            problems.map(p => `${slide.id}：${p.what}。${p.fix}`).join(' '),
            false,
            true,
            { shot: image },
          )
        )[slide.id];
        const finished = page && this.finishPage(state, variant.deck, page.slide);
        const second = finished
            ? ((await this.lookAgain(state, [{ slide: finished, shot: page.shot }]))[slide.id]?.problems ?? [])
            : [],
          high = second.filter(p => p.severity === 'high'),
          calls = state.session.usage.calls - startCalls;
        if (finished && high.length) {
          // The remake has a high problem of its own: the page stays as it was; the remake can still be chosen.
          const versions = ((state.session.polish ??= { state: 'done', variantId: variant.id }).versions ??= {});
          versions[slide.id] = { before: structuredClone(slide), after: structuredClone(finished), applied: 'before' };
          if (state.session.polish.variantId !== variant.id) state.session.polish.variantId = variant.id;
          state.session.reviewHints = [
            ...others,
            ...findings.map(h => ({ ...h, unresolved: true })),
            ...high.map(p => ({
              slideId: slide.id,
              title: slide.title,
              ...p,
              what: `作り直した版にも重い問題：${p.what}`,
              unresolved: true,
            })),
          ];
          state.session.messages.push({
            role: 'assistant',
            text: `${at + 1}枚目を作り直しましたが、作り直した版にも重い問題（${high[0].what}）があったため、元のページのままにしています。「確認のヒント」から作り直した版に切り替えられます。AI呼び出し${calls}回。`,
          });
        } else if (finished) {
          const versions = ((state.session.polish ??= { state: 'done', variantId: variant.id }).versions ??= {});
          versions[slide.id] = { before: structuredClone(slide), after: structuredClone(finished), applied: 'after' };
          if (state.session.polish.variantId !== variant.id) state.session.polish.variantId = variant.id;
          variant.deck.slides[at] = finished;
          delete variant.render;
          state.session.reviewHints = [
            ...others,
            ...findings.map(h => ({ ...h, fixed: true })),
            ...second.map(p => ({ slideId: slide.id, title: slide.title, ...p })),
          ];
          state.session.messages.push({
            role: 'assistant',
            text: `${at + 1}枚目を画像で見直し、${problems.length}点を直して作り直しました（「確認のヒント」から直す前に戻せます）。AI呼び出し${calls}回。`,
          });
        } else {
          state.session.reviewHints = [...others, ...findings.map(h => ({ ...h, unresolved: true }))];
          state.session.messages.push({
            role: 'assistant',
            text: `${at + 1}枚目を画像で見直しましたが、作り直したページが検査を通らなかったため、元のページのままです。気づいた点は「確認のヒント」にあります。AI呼び出し${calls}回。`,
          });
        }
        return state.session;
      } finally {
        state.repairOperation = operation;
      }
    });
  }
  /** The pages drawn in PowerPoint by slide id, or undefined when PowerPoint cannot draw them. */
  private async drawnPages(variant: DeckVariant) {
    try {
      const images = await this.pageImages(variant);
      return Object.fromEntries(variant.deck.slides.map((s, i) => [s.id, images[i]]));
    } catch {
      return undefined;
    }
  }
  /** One page as the user sees it. */
  private async pageImage(variant: DeckVariant, index: number) {
    return (await this.pageImages(variant))[index];
  }
  /** The pages as the user sees them: the PowerPoint thumbnails of the deck (drawn now if they are not yet). */
  private async pageImages(variant: DeckVariant) {
    try {
      if (!variant.render) variant.render = await this.engine.options.render(variant.deck, variant.id);
      const { artifactId, thumbnails } = variant.render,
        root = this.engine.options.artifactRoot;
      if (!root || thumbnails.length !== variant.deck.slides.length) throw new Error('no thumbnails');
      return await Promise.all(
        thumbnails.map(async file =>
          (await storage.readFile(path.join(root, artifactId, path.basename(file)))).toString('base64'),
        ),
      );
    } catch {
      throw new AppError(
        503,
        'ページの画像を作れませんでした。PowerPointで描画できるか確認してください。',
        'PAGE_IMAGE_UNAVAILABLE',
      );
    }
  }
  /** Switches a page remade by the look at it back to its earlier version, or to the remade one again. */
  async reviewVersion(id: string, slideId: unknown, version: unknown) {
    return this.engine.lock(id, async state => {
      const versions = state.session.polish?.versions,
        entry = typeof slideId === 'string' ? versions?.[slideId] : undefined;
      if (!entry || (version !== 'before' && version !== 'after'))
        throw new AppError(400, '戻すページと版を選んでください。');
      const variant =
          state.session.variants.find(v => v.id === state.session.polish?.variantId) ?? state.session.variants[0],
        at = variant?.deck.slides.findIndex(s => s.id === slideId) ?? -1;
      if (!variant || at < 0) throw new AppError(404, 'ページが見つかりません。');
      if (JSON.stringify(variant.deck.slides[at]) !== JSON.stringify(entry[entry.applied]))
        throw new AppError(409, 'このページは見直しの後に変更されたため、切り替えられません。');
      variant.deck.slides[at] = structuredClone(entry[version]);
      entry.applied = version;
      delete variant.render;
      return state.session;
    });
  }
}
