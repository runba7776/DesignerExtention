import { storage } from './storage.js';
import path from 'node:path';
import type { ProviderKind, Settings, AiTarget } from './shared/contracts.js';
import { AppError } from './errors.js';
import { MAX_SLIDES } from './shared/contracts.js';
import { themes, TEMPLATE_THEME_ID } from './shared/themes.js';
import { typographyProfiles } from './shared/typography.js';
import { DEFAULT_PROJECT_ID } from './projects.js';

export function validateLocalEndpoint(endpoint: string): string {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new AppError(400, 'ローカルLLMの接続先URLを確認してください。');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const octets = host.split('.').map(Number);
  const ipv4 = octets.length === 4 && octets.every(n => Number.isInteger(n) && n >= 0 && n < 256);
  const privateIp =
    ipv4 &&
    (octets[0] === 127 ||
      octets[0] === 10 ||
      (octets[0] === 192 && octets[1] === 168) ||
      (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31));
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    !(privateIp || host === 'localhost' || host === '::1') ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new AppError(
      400,
      '接続先はlocalhost、127.0.0.1、または社内のプライベートIPv4アドレスを指定してください。公開URL・認証情報入りURLは使用できません。',
    );
  }
  return url.toString().replace(/\/$/, '');
}

/** The way of making slides, and switches of earlier experiments. */
const RETIRED_CHOICES = [
  'designMode',
  'autoRepair',
  'editorialGuide',
  'visualReview',
  'outlineProposals',
  'proposalPreviews',
  'chatProjects',
  'chatOpenIn',
] as const;

export class SettingsStore {
  private value: Settings = {
    provider: 'chat',
    model: 'chat-session',
    chatService: 'chatgpt',
    mode: 'presentation',
    endpoint: 'http://127.0.0.1:11434/v1',
    themeId: 'auto',
    slideCount: 'auto',
    autoRepair: true,
    activeProjectId: DEFAULT_PROJECT_ID,
  };
  /** Paid API credentials are deliberately never read or kept. */
  constructor(private directory: string) {}
  async load() {
    try {
      const value = JSON.parse(await storage.readFile(path.join(this.directory, 'settings.json'), 'utf8'));
      // Choices that are no longer on the screen go back to their defaults (the tests still set them).
      for (const key of RETIRED_CHOICES) delete value[key];
      // Old cloud settings are migrated without importing their credentials.
      const migrated =
        value.provider === 'claude'
          ? { ...value, provider: 'chat', model: 'chat-session', chatService: 'claude' }
          : value;
      this.value = this.validate({ ...this.value, ...migrated });
    } catch {
      /* First launch or invalid config: use safe defaults, never import stored credentials. */
    }
    return this;
  }
  get(): Settings {
    return { ...this.value };
  }
  async update(input: unknown) {
    if (!input || typeof input !== 'object' || Array.isArray(input))
      throw new AppError(400, '設定の形式が正しくありません。');
    const candidate = input as Record<string, unknown>;
    const provider = candidate.provider ?? this.value.provider;
    const subscriptionServiceChanged =
      provider === 'subscription' &&
      candidate.subscriptionService !== undefined &&
      candidate.subscriptionService !== this.value.subscriptionService;
    const modelDefault =
      provider !== this.value.provider || subscriptionServiceChanged
        ? provider === 'subscription'
          ? 'auto'
          : provider === 'local'
            ? 'local-model'
            : provider === 'demo'
              ? 'demo'
              : 'chat-session'
        : this.value.model;
    const next = this.validate({ ...this.value, ...candidate, model: candidate.model ?? modelDefault });
    this.value = next;
    await storage.mkdir(this.directory, { recursive: true });
    await storage.writeFile(path.join(this.directory, 'settings.json'), JSON.stringify(next, null, 2), { mode: 0o600 });
    return this.get();
  }
  private validate(value: Record<string, unknown>): Settings {
    if (value.provider === 'claude')
      throw new AppError(
        400,
        '有料APIはこの版では使用しません。月額版との連携、またはローカルLLMを選んでください。',
        'PAID_API_DISABLED',
      );
    if (!['subscription', 'chat', 'local', 'demo'].includes(String(value.provider)))
      throw new AppError(400, '処理先が正しくありません。');
    if (!['presentation', 'reading'].includes(String(value.mode)))
      throw new AppError(400, '表示モードが正しくありません。');
    if (typeof value.model !== 'string' || !/^[\w.\-/:]{1,140}$/.test(value.model))
      throw new AppError(400, 'モデル名を入力してください（英数字・-・_・.・/・:）。');
    const endpoint = validateLocalEndpoint(
      typeof value.endpoint === 'string' ? value.endpoint : 'http://127.0.0.1:11434/v1',
    );
    const themeId = value.themeId ?? 'auto',
      slideCount = value.slideCount ?? 'auto';
    if (
      themeId !== 'auto' &&
      themeId !== TEMPLATE_THEME_ID &&
      (typeof themeId !== 'string' || !Object.hasOwn(themes, themeId))
    )
      throw new AppError(400, 'テーマを一覧から選んでください。');
    if (
      slideCount !== 'auto' &&
      (typeof slideCount !== 'number' || !Number.isInteger(slideCount) || slideCount < 2 || slideCount > MAX_SLIDES)
    )
      throw new AppError(400, `枚数は表紙込みで2〜${MAX_SLIDES}枚、またはAIにおまかせを選んでください。`);
    const typographyId = value.typographyId ?? 'auto';
    if (
      typographyId !== 'auto' &&
      (typeof typographyId !== 'string' || !Object.hasOwn(typographyProfiles, typographyId))
    )
      throw new AppError(400, '書体を一覧から選んでください。');
    if (value.autoRepair !== undefined && typeof value.autoRepair !== 'boolean')
      throw new AppError(400, '自動対処はオン・オフで指定してください。');
    if (value.editorialGuide !== undefined && typeof value.editorialGuide !== 'boolean')
      throw new AppError(400, '常設指示はオン・オフで指定してください。');
    if (value.outlineProposals !== undefined && typeof value.outlineProposals !== 'boolean')
      throw new AppError(400, '構成案を3つ出すかどうかは、オン・オフで指定してください。');
    if (value.visualReview !== undefined && typeof value.visualReview !== 'boolean')
      throw new AppError(400, '画像での点検は、オン・オフで指定してください。');
    if (value.imageSearch !== undefined && typeof value.imageSearch !== 'boolean')
      throw new AppError(400, '写真を探すかどうかは、オン・オフで指定してください。');
    if (value.proposalPreviews !== undefined && typeof value.proposalPreviews !== 'boolean')
      throw new AppError(400, '構成案の見本を作るかどうかは、オン・オフで指定してください。');
    const chatService = value.chatService ?? 'chatgpt';
    if (!['chatgpt', 'claude', 'gemini', 'copilot', 'other'].includes(String(chatService)))
      throw new AppError(400, '連携するAIを一覧から選んでください。');
    const subscriptionService = value.subscriptionService ?? 'chatgpt';
    if (!['chatgpt', 'claude'].includes(String(subscriptionService)))
      throw new AppError(400, '接続する月額サービスを一覧から選んでください。');
    if (
      value.designMode !== undefined &&
      value.designMode !== 'free' &&
      value.designMode !== 'template' &&
      value.designMode !== 'html'
    )
      throw new AppError(400, 'スライドの作り方を一覧から選んでください。');
    if (
      value.preferredDesignId !== undefined &&
      (typeof value.preferredDesignId !== 'string' ||
        (value.preferredDesignId !== '' &&
          !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value.preferredDesignId)))
    )
      throw new AppError(400, '保存したデザインの識別子が正しくありません。');
    // The local model is kept apart from the current provider's model, so the local LLM can be
    // chosen at creation next to a monthly service.
    const localModel = value.localModel ?? (value.provider === 'local' ? value.model : undefined);
    if (localModel !== undefined && (typeof localModel !== 'string' || !/^[\w.\-/:]{1,140}$/.test(localModel)))
      throw new AppError(400, 'ローカルLLMのモデル名を入力してください（英数字・-・_・.・/・:）。');
    const targets =
      value.targets === undefined
        ? undefined
        : Array.isArray(value.targets) &&
            value.targets.length <= 3 &&
            value.targets.every(t => t === 'claude' || t === 'chatgpt' || t === 'local') &&
            new Set(value.targets).size === value.targets.length
          ? (value.targets as AiTarget[])
          : (() => {
              throw new AppError(400, '作成するAIを一覧から3つまで選んでください。');
            })();
    const activeProjectId = value.activeProjectId ?? DEFAULT_PROJECT_ID;
    if (
      typeof activeProjectId !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(activeProjectId)
    )
      throw new AppError(400, '現在のプロジェクトを選び直してください。');
    return {
      ...(localModel ? { localModel } : {}),
      ...(targets ? { targets } : {}),
      provider: value.provider as ProviderKind,
      model: value.model,
      mode: value.mode as Settings['mode'],
      endpoint,
      themeId: themeId as string,
      typographyId: typographyId as string,
      slideCount: value.slideCount as Settings['slideCount'],
      autoRepair: value.autoRepair !== false,
      editorialGuide: value.editorialGuide !== false,
      outlineProposals: value.outlineProposals !== false,
      visualReview: value.visualReview !== false,
      imageSearch: value.imageSearch !== false,
      proposalPreviews: value.proposalPreviews !== false,
      chatService: chatService as Settings['chatService'],
      subscriptionService: subscriptionService as Settings['subscriptionService'],
      activeProjectId,
      ...(value.preferredDesignId ? { preferredDesignId: String(value.preferredDesignId) } : {}),
      ...(value.designMode ? { designMode: value.designMode as Settings['designMode'] } : {}),
    };
  }
}
