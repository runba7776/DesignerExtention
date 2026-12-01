import { randomUUID } from 'node:crypto';
import { storage } from '../storage.js';
import path from 'node:path';
import type { RestoredPresentation, Session, SourceReport } from '../shared/contracts.js';
import { documentSummary } from '../document-model.js';
import { AppError } from '../errors.js';
import { emptyUsage } from '../providers.js';
import { AI_THEME_ID } from '../shared/ai-theme.js';
import { assertTextFits } from '../text-fit.js';
import { listLayouts } from '../shared/layouts.js';
import { auditSlide } from '../shared/source-audit.js';
import type { SessionEngine } from '../engine.js';
import type { SessionState } from './session-state.js';
import { routeOf } from '../shared/route.js';

/** Projects, history and rendering of saved work. */
export class LibraryService {
  constructor(private readonly engine: SessionEngine) {}

  listProjects() {
    return this.engine.projects.list();
  }
  createProject(input: unknown) {
    return this.engine.projects.create(input);
  }
  updateProject(id: string, input: unknown) {
    return this.engine.projects.update(id, input);
  }
  listHistory(projectId?: string) {
    if (projectId) this.engine.projects.get(projectId);
    return this.engine.history.list(projectId);
  }
  async historyVersions(id: string) {
    return { versions: await this.engine.history.versions(id) };
  }
  async removeHistory(id: string) {
    const affected = [...this.engine.states.values()].filter(s => s.session.historyId === id);
    if (affected.some(s => s.busy)) throw new AppError(409, 'この資料は処理中です。完了してから削除してください。');
    affected.forEach(s => (s.busy = true));
    try {
      await this.engine.history.remove(id);
      for (const state of affected) {
        delete state.session.historyId;
        delete state.session.savedAt;
        state.historyRevision = 0;
      }
    } finally {
      affected.forEach(s => (s.busy = false));
    }
    return { ok: true };
  }
  async restoreHistory(id: string, duplicate = false, revision?: number) {
    const record =
      revision === undefined ? await this.engine.history.load(id) : await this.engine.history.loadVersion(id, revision);
    this.engine.reserveSession();
    if (revision !== undefined) duplicate = true;
    const project = this.engine.projects.get(record.session.projectId);
    await this.engine.options.settings.update({ activeProjectId: project.id });
    const settings = this.engine.options.settings.get(),
      deck = record.session.variants[0].deck;
    settings.mode = deck.mode;
    settings.slideCount = deck.slides.length;
    // The AI's palette is not a setting: it came from おまかせ, which takes it again from the outline.
    settings.themeId = deck.themeId === AI_THEME_ID ? 'auto' : deck.themeId;
    settings.typographyId = deck.typographyId ?? 'auto';
    const session: Session = {
      ...record.session,
      id: randomUUID(),
      provider: settings.provider,
      usage: emptyUsage(),
      cloudConsentRequired: routeOf(settings.provider).cloud,
      ...(duplicate ? {} : { historyId: record.id, savedAt: record.updatedAt }),
    };
    if (routeOf(settings.provider).cloud) session.subscriptionService = settings.subscriptionService ?? 'chatgpt';
    else delete session.subscriptionService;
    delete session.chatHandoff;
    const state: SessionState = {
      session,
      documents: record.documents,
      settings,
      project,
      createdAt: Date.now(),
      busy: false,
      subscriptionBinding: routeOf(settings.provider).cloud
        ? this.engine.options.subscriptionBinding?.(settings.subscriptionService ?? 'chatgpt')
        : undefined,
      historyRevision: duplicate ? 0 : record.revision,
    };
    for (const variant of session.variants) {
      this.engine.pages.verifySources(state, variant.deck.slides, true);
      assertTextFits(variant.deck);
    }
    if (duplicate) await this.engine.persist(state, true);
    this.engine.states.set(session.id, state);
    return { session, documents: state.documents.map(documentSummary), mode: settings.mode };
  }
  async saveHistory(id: string) {
    return this.engine.lock(
      id,
      async state => {
        if (state.session.phase !== 'ready') throw new AppError(409, 'スライドを作成してから保存してください。');
        await this.engine.persist(state, true);
        return state.session;
      },
      false,
    );
  }
  async cloudConsent(id: string) {
    return this.engine.lock(
      id,
      async state => {
        if (this.engine.route(state).cloud) this.engine.ai.checkSubscriptionBinding(state);
        state.session.cloudConsentRequired = false;
        return state.session;
      },
      false,
    );
  }
  async loadPreferences() {
    try {
      const rows = (await storage.readFile(path.join(this.engine.options.dataDir, 'layout-history.jsonl'), 'utf8'))
        .split('\n')
        .filter(Boolean)
        .slice(-64);
      this.engine.recentLayouts = rows
        .flatMap(row => {
          const ids = JSON.parse(row).layouts;
          return Array.isArray(ids)
            ? ids.filter((id: unknown) => typeof id === 'string' && listLayouts().some(l => l.id === id))
            : [];
        })
        .slice(-128);
    } catch {
      /* No layout history yet. */
    }
  }
  get(id: string): Session {
    return this.engine.state(id).session;
  }
  resume(id: string): RestoredPresentation {
    const state = this.engine.state(id);
    return { session: state.session, documents: state.documents.map(documentSummary), mode: state.settings.mode };
  }
  delete(id: string) {
    this.engine.states.delete(id);
  }

  /** Citations with the extracted original text and an exact number check. */
  sourceReport(id: string, variantId?: unknown): SourceReport {
    const state = this.engine.state(id),
      variant = this.engine.variant(state, variantId);
    const documents = state.documents.map(document => ({
      id: document.id,
      name: document.name,
      sources: document.sources,
    }));
    return {
      variantId: variant.id,
      documents: documents.length,
      slides: variant.deck.slides.map(slide => auditSlide(slide, documents)),
    };
  }
  /** Adds or removes the appended "出典一覧" pages of every variant. */
  async setReferencesSlide(id: string, input: { enabled?: unknown }) {
    return this.engine.lock(id, async state => {
      if (state.session.phase !== 'ready') throw new AppError(409, 'スライドを作成してから設定してください。');
      for (const variant of state.session.variants) {
        if (input.enabled === true) variant.deck.referencesSlide = true;
        else delete variant.deck.referencesSlide;
        delete variant.render;
      }
      return state.session;
    });
  }
  setProjectTemplate(id: string, template: unknown) {
    return this.engine.projects.setTemplate(id, template);
  }

  async render(id: string, variantId: unknown) {
    return this.engine.lock(id, async state => {
      const variant = this.engine.variant(state, variantId);
      if (variant.render && this.engine.options.artifactRoot) {
        const rendered = variant.render;
        const files = [rendered.pptxUrl, ...rendered.thumbnails];
        const available = await Promise.all(
          files.map(file =>
            storage.access(path.join(this.engine.options.artifactRoot!, rendered.artifactId, path.basename(file))).then(
              () => true,
              () => false,
            ),
          ),
        );
        if (available.some(ok => !ok)) delete variant.render;
      }
      if (!variant.render) variant.render = await this.engine.options.render(variant.deck, variant.id);
      return variant.render;
    });
  }
  async open(id: string, variantId: unknown) {
    const rendered = await this.render(id, variantId);
    if (!this.engine.options.open)
      throw new AppError(501, 'PowerPointを開く機能はこの環境では利用できません。ファイルをダウンロードしてください。');
    await this.engine.options.open(rendered.artifactId);
    return { ok: true };
  }
}
