import { randomUUID } from 'node:crypto';
import type { ChartType, ChatService, DeckSpec, DeckVariant, SlideSpec } from '../shared/contracts.js';
import { AppError } from '../errors.js';
import { validateDeck, validateSlide, validateTheme, validateTypography } from '../validation.js';
import { themes, TEMPLATE_THEME_ID } from '../shared/themes.js';
import { fitProblems, assertTextFits } from '../text-fit.js';
import { diversifyDeck, fittingLayouts } from '../shared/layout-selection.js';
import { compatibleChartTypes } from '../shared/charts.js';
import { AI_THEME_ID } from '../shared/ai-theme.js';
import type { SessionEngine } from '../engine.js';
import { MAX_VARIANTS } from './session-state.js';
import { chatServiceName } from './helpers.js';

/** Other drafts of the same outline: other looks, other AIs, combining pages, and changing theme, layout or chart. */
export class DraftService {
  constructor(private readonly engine: SessionEngine) {}

  async variants(id: string) {
    return this.engine.lock(id, async state => {
      if (state.session.phase !== 'ready' || !state.session.variants.length)
        throw new AppError(409, '先にスライドを作成してください。');
      if (state.session.variants.length >= MAX_VARIANTS)
        throw new AppError(409, `比較できる案は${MAX_VARIANTS}つまでです。不要な案を削除してから作成してください。`);
      let deck = structuredClone(state.session.variants[0].deck);
      deck.id = randomUUID();
      const candidates = Object.keys(themes).filter(id => id !== deck.themeId);
      deck.themeId = candidates.includes(this.engine.preferredTheme)
        ? this.engine.preferredTheme
        : candidates[(candidates.indexOf('midnight') + candidates.length) % candidates.length];
      delete deck.customTheme;
      deck = diversifyDeck(deck, randomUUID(), [...this.engine.recentLayouts, ...deck.slides.map(s => s.layoutId)]);
      assertTextFits(deck);
      state.session.variants.push({
        id: randomUUID(),
        label: 'テーマ違い',
        deck,
        origin: { kind: 'restyle', parents: [state.session.variants[0].id] },
      });
      state.session.messages.push({
        role: 'assistant',
        text: '同じ内容でテーマと構図の比較案を作成しました。文字が収まる候補から選び、追加のAI呼び出しはありません。',
      });
      return state.session;
    });
  }

  async removeVariant(id: string, variantId: string) {
    return this.engine.lock(id, async state => {
      if (state.session.variants.length < 2) throw new AppError(409, '最後の案は削除できません。');
      const index = state.session.variants.findIndex(v => v.id === variantId);
      if (index < 0) throw new AppError(404, 'スライド案が見つかりません。');
      state.session.variants.splice(index, 1);
      return state.session;
    });
  }
  async changeTheme(id: string, input: { variantId?: unknown; themeId?: unknown; typographyId?: unknown }) {
    return this.engine.lock(id, async state => {
      const variant = this.engine.variant(state, input.variantId);
      let deck: DeckSpec;
      if (input.themeId === TEMPLATE_THEME_ID) {
        const template = this.engine.pages.templateTheme(state);
        if (!template)
          throw new AppError(
            409,
            'このプロジェクトに会社テンプレートが登録されていません。プロジェクト設定から読み込んでください。',
            'TEMPLATE_REQUIRED',
          );
        deck = { ...variant.deck, themeId: TEMPLATE_THEME_ID, customTheme: template };
      } else if (input.themeId === AI_THEME_ID) {
        if (!variant.deck.aiTheme) throw new AppError(409, 'この案にはAIが決めた配色がありません。');
        deck = { ...variant.deck, themeId: AI_THEME_ID };
        delete deck.customTheme;
      } else {
        deck = { ...variant.deck, themeId: validateTheme(input.themeId) };
        delete deck.customTheme;
      }
      if (input.typographyId !== undefined) {
        if (input.typographyId === 'auto') delete deck.typographyId;
        else deck.typographyId = validateTypography(input.typographyId);
      }
      assertTextFits(deck);
      variant.deck = deck;
      delete variant.render;
      return state.session;
    });
  }

  async changeLayout(id: string, input: { variantId?: unknown; slideId?: unknown; layoutId?: unknown }) {
    return this.engine.lock(id, async state => {
      const variant = this.engine.variant(state, input.variantId),
        slide = variant.deck.slides.find(s => s.id === input.slideId);
      if (!slide) throw new AppError(404, '変更するスライドが見つかりません。');
      if (!fittingLayouts(variant.deck, slide).some(l => l.id === input.layoutId))
        throw new AppError(422, 'この構図では内容の関係や文字量を保持できません。表示された候補から選んでください。');
      const deck = {
        ...variant.deck,
        slides: variant.deck.slides.map(s => (s.id === slide.id ? { ...s, layoutId: String(input.layoutId) } : s)),
      };
      assertTextFits(deck);
      variant.deck = deck;
      delete variant.render;
      return state.session;
    });
  }

  async changeChart(id: string, input: { variantId?: unknown; slideId?: unknown; type?: unknown }) {
    return this.engine.lock(id, async state => {
      const variant = this.engine.variant(state, input.variantId),
        slide = variant.deck.slides.find(s => s.id === input.slideId);
      if (!slide?.chart) throw new AppError(404, '変更するグラフが見つかりません。');
      if (!compatibleChartTypes(slide.chart).includes(input.type as ChartType))
        throw new AppError(422, 'このグラフ形式に必要なデータ条件を満たしていません。');
      const updated = validateSlide({ ...slide, chart: { ...slide.chart, type: input.type } });
      const deck = { ...variant.deck, slides: variant.deck.slides.map(s => (s.id === slide.id ? updated : s)) };
      assertTextFits(deck);
      variant.deck = deck;
      delete variant.render;
      return state.session;
    });
  }
}
