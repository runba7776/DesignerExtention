// Records one creation for the portfolio and the sample experience, made the way the app makes it, in steps
// with a stop between them so a person picks the direction and reads the pages before the follow-ups:
//   npx tsx scripts/make-showcase.ts login
//     signs in to Claude again in the browser the official CLI opens, when the app's connection has expired
//   npx tsx scripts/make-showcase.ts propose --out <dir> --prompt <file> [--attach <file>]... [--slides 12] [--ai claude]
//     the three directions and their samples, drawn in PowerPoint (<dir>/proposals.md, <dir>/proposal-N/)
//   npx tsx scripts/make-showcase.ts make --out <dir> --choose <1-3> [--facts <file>]
//     the deck of the picked direction and the look at its drawn pages (<dir>/made.md, <dir>/deck-0/)
//   npx tsx scripts/make-showcase.ts revise --out <dir> --file <file>
//     follow-up instructions, [{ "slide": 3, "instruction": "..." }], run after one another (<dir>/deck-N/)
//   npx tsx scripts/make-showcase.ts export --out <dir> [--to web/public/showcase/showcase.json]
//     the recording the sample experience replays (core/showcase.ts)
// The steps share <dir>: its own data folder (the user's settings and history are not touched), the session as it
// stood after the last step (state.json) and what was recorded (record.json). The app's own connection to the
// monthly plan (runtime/) is used, as in eval-local.ts.
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  DeckSpec,
  ProposalSet,
  ReviewHint,
  ReviewReport,
  SlideSpec,
  SubscriptionService,
} from '../core/shared/contracts.js';
import type { SessionState } from '../core/engine/session-state.js';
import type { Showcase } from '../core/showcase.js';
import { SessionEngine } from '../core/engine.js';
import { SettingsStore } from '../core/settings.js';
import { parseDocument } from '../core/documents.js';
import { layoutHtmlSlides } from '../server/html-layout.js';
import { createRenderBridge } from '../server/render-bridge.js';
import { SubscriptionManager } from '../server/subscription.js';
import { createImageStore } from '../server/images.js';

interface Recording {
  prompt: string;
  ai: SubscriptionService;
  documents: string[];
  sessionId: string;
  /** Questions the AI asked before the outline, and the answer given. */
  asked?: { question: string; answer: string };
  /** The directions with their samples, as offered (before the pick). */
  proposals?: ProposalSet;
  proposeSeconds?: number;
  chosen?: number;
  /** The deck as written, before the look at its pages. */
  deck?: DeckSpec;
  seconds?: number;
  /** Times the writing stopped and was resumed, as a user presses 作成 again. */
  stops?: number;
  polish?: { replaced: { [id: string]: SlideSpec }; hints: ReviewHint[]; report: ReviewReport; seconds?: number };
  followUps?: { asked: string[]; slides: { [id: string]: SlideSpec } };
  /** AI calls after each step. */
  calls: { [step: string]: number };
}

const [step = ''] = process.argv.slice(2);
const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? undefined : (process.argv[i + 1] ?? '');
};
const args = (name: string) =>
  process.argv.flatMap((v, i, all) => (v === `--${name}` && all[i + 1] ? [all[i + 1]] : []));
const root = path.resolve(import.meta.dirname, '..'),
  out = path.resolve(arg('out') ?? path.join(root, 'runtime', 'showcase-run')),
  dataDir = path.join(out, 'data'),
  recordFile = path.join(out, 'record.json'),
  stateFile = path.join(out, 'state.json');
const ANSWER = 'おまかせします。合理的な仮定を置いて構成案を作ってください。';

async function setup(ai: SubscriptionService) {
  await mkdir(dataDir, { recursive: true });
  const settings = await new SettingsStore(dataDir).load();
  const subscriptions = await new SubscriptionManager(path.join(root, 'runtime')).load();
  console.log(ai, (await subscriptions.refresh(ai)).state);
  const bridge = createRenderBridge(root);
  const engine = new SessionEngine({
    settings,
    dataDir,
    htmlLayout: layoutHtmlSlides,
    images: createImageStore(path.join(root, 'runtime', 'images')),
    render: bridge.render,
    artifactRoot: path.join(root, 'runtime', 'artifacts'),
    providerFactory: current => subscriptions.createProvider(current),
    subscriptionBinding: service => subscriptions.binding(service),
  });
  await engine.loadPreferences();
  return { engine, settings, subscriptions, bridge };
}

const readRecord = async () => JSON.parse(await readFile(recordFile, 'utf8')) as Recording;
const writeRecord = (record: Recording) => writeFile(recordFile, JSON.stringify(record, null, 1), 'utf8');

/** The session as it stands, to go on from in the next step (the lock and a masker are not kept). */
async function saveState(engine: SessionEngine, id: string) {
  const { busy: _busy, masker, ...state } = engine.state(id);
  if (masker) throw new Error('A session that masks names and numbers cannot be kept between steps.');
  await writeFile(stateFile, JSON.stringify(state), 'utf8');
}
/** The session of the last step, bound to the same signed-in account (the binding also counts sign-ins in a run). */
async function loadState(engine: SessionEngine, subscriptions: SubscriptionManager, ai: SubscriptionService) {
  const state = JSON.parse(await readFile(stateFile, 'utf8')) as SessionState;
  const binding = subscriptions.binding(ai),
    account = (value?: string) => value?.split(':').slice(2).join(':');
  if (!binding || account(binding) !== account(state.subscriptionBinding))
    throw new Error(`Sign in to ${ai} with the account the directions were made with.`);
  Object.assign(state, {
    busy: false,
    createdAt: Date.now(),
    subscriptionBinding: binding,
    bindings: { ...state.bindings, [ai]: binding },
  });
  engine.states.set(state.session.id, state);
  return state;
}

/** Draws a deck in PowerPoint and keeps its pages and file in <dir>/<name>/. */
async function draw(drawn: Promise<{ artifactId: string }>, name: string) {
  const { artifactId } = await drawn,
    from = path.join(root, 'runtime', 'artifacts', artifactId),
    to = path.join(out, name);
  await rm(to, { recursive: true, force: true });
  await mkdir(to, { recursive: true });
  await cp(from, to, { recursive: true });
  await rm(from, { recursive: true, force: true });
  console.log('drawn:', path.relative(out, to));
}

const seconds = (since: number) => Math.round((Date.now() - since) / 1000);
const hintLine = (deck: DeckSpec, hint: ReviewHint) =>
  `- ${deck.slides.findIndex(s => s.id === hint.slideId) + 1}枚目 ${hint.severity}${hint.fixed ? '（直した）' : hint.unresolved ? '（直せなかった）' : ''}: ${hint.what}`;

/** The app's connection to Claude signed in again, as 接続 in the settings does (the person signs in). */
async function login() {
  const subscriptions = await new SubscriptionManager(path.join(root, 'runtime')).load();
  console.log((await subscriptions.connect('claude')).message);
  let status = await subscriptions.refresh('claude');
  for (let waited = 0; status.state === 'pending' && waited < 300; waited += 5) {
    await new Promise(resolve => setTimeout(resolve, 5000));
    status = await subscriptions.refresh('claude');
  }
  console.log(status.state, status.message);
  subscriptions.dispose();
}

async function propose() {
  const ai = (arg('ai') ?? 'claude') as SubscriptionService,
    promptFile = arg('prompt');
  if (!promptFile) throw new Error('--prompt <file> is needed.');
  // A new recording in its own folder: an earlier one is not overwritten by mistake.
  if (
    await readFile(recordFile).then(
      () => true,
      () => false,
    )
  )
    throw new Error(`${out} already holds a recording; give another --out.`);
  const { engine, settings, subscriptions, bridge } = await setup(ai);
  await settings.update({
    provider: 'subscription',
    subscriptionService: ai,
    slideCount: Number(arg('slides') ?? 12),
    mode: 'presentation',
  });
  const prompt = (await readFile(promptFile, 'utf8')).trim(),
    files = args('attach'),
    documents = await Promise.all(files.map(async file => parseDocument(path.basename(file), await readFile(file))));
  const started = Date.now();
  let session = await engine.create({ prompt, cloudConsent: true }, documents);
  const record: Recording = { prompt, ai, documents: documents.map(d => d.name), sessionId: session.id, calls: {} };
  // Questions before the outline are answered once, as a user leaving it to the AI would.
  if (session.phase === 'clarifying' && !session.proposals) {
    const question = session.messages.at(-1)?.text ?? '',
      answer = arg('answer') ?? ANSWER;
    console.log('asked:', question);
    record.asked = { question, answer };
    session = await engine.message(session.id, answer);
  }
  if (!session.proposals) throw new Error(`No directions were offered: ${session.messages.at(-1)?.text}`);
  // The samples, one after another, as the screen makes them.
  for (const index of session.proposals.items.keys()) session = await engine.previewProposal(session.id, index);
  record.proposeSeconds = seconds(started);
  record.proposals = structuredClone(session.proposals!);
  record.calls.propose = session.usage.calls;
  await saveState(engine, session.id);
  await writeRecord(record);
  const set = record.proposals!,
    lines = [`# 3つの方向（${record.proposeSeconds}秒、AI呼び出し${session.usage.calls}回）`, ''];
  if (record.asked) lines.push(`先に聞かれたこと: ${record.asked.question}`, '');
  if (set.reason) lines.push(`おすすめ: ${(set.recommended ?? 0) + 1}（${set.reason}）`, '');
  for (const [i, item] of set.items.entries()) {
    lines.push(
      `## ${i + 1}. ${item.direction}（典型度 ${item.typicality}）`,
      '',
      `- 違い: ${item.difference}`,
      ...(item.suitedFor ? [`- 向く場面: ${item.suitedFor}`] : []),
      ...(item.previewError ? [`- 見本: ${item.previewError}`] : []),
      '',
      ...item.outline.slides.map((s, n) => `${n + 1}. ${s.title}`),
      '',
    );
    if (item.preview) await draw(bridge.render(item.preview, `proposal-${i + 1}`), `proposal-${i + 1}`);
  }
  await writeFile(path.join(out, 'proposals.md'), lines.join('\n'), 'utf8');
  console.log(lines.join('\n'));
  subscriptions.dispose();
}

async function make() {
  const record = await readRecord(),
    choice = Number(arg('choose')) - 1;
  if (!record.proposals?.items[choice]) throw new Error('--choose <number of the direction> is needed.');
  const { engine, subscriptions } = await setup(record.ai),
    id = (await loadState(engine, subscriptions, record.ai)).session.id;
  let session = await engine.chooseProposal(id, choice);
  const facts = arg('facts') ? JSON.parse(await readFile(arg('facts')!, 'utf8')) : undefined;
  if (session.outline?.openFacts?.length)
    console.log('open facts:', session.outline.openFacts.map(f => `${f.label}=${f.value ?? '［　］'}`).join(', '));
  const started = Date.now();
  let stops = 0;
  // A stopped deck is made again, as a user would press 作成 again (twice at most).
  for (let attempt = 0; attempt < 3 && session.phase !== 'ready'; attempt++) {
    if (attempt) stops++;
    session = await engine.generate(id, undefined, false, facts).catch((error: Error) => {
      console.log('stopped:', error.message);
      return engine.state(id).session;
    });
  }
  if (session.phase !== 'ready') throw new Error(`The deck was not made: ${session.recovery?.message}`);
  const variant = session.variants[0],
    deck = structuredClone(variant.deck);
  Object.assign(record, { chosen: choice, deck, seconds: seconds(started), stops });
  // The look at the drawn pages the screen starts after showing the deck.
  if (session.polish?.state === 'pending') {
    const polishStarted = Date.now();
    session = await engine.polish(id);
    const after = session.variants[0].deck,
      replaced: { [id: string]: SlideSpec } = {};
    for (const slide of after.slides) {
      const was = deck.slides.find(s => s.id === slide.id);
      if (was && JSON.stringify(was) !== JSON.stringify(slide)) replaced[slide.id] = structuredClone(slide);
    }
    if (session.reviewReport)
      record.polish = {
        replaced,
        hints: structuredClone(session.reviewHints ?? []),
        report: structuredClone(session.reviewReport),
        seconds: seconds(polishStarted),
      };
  }
  record.calls.make = session.usage.calls;
  await saveState(engine, id);
  await writeRecord(record);
  await draw(engine.render(id, variant.id), 'deck-0');
  const final = session.variants[0].deck,
    lines = [
      `# ${final.title}`,
      '',
      `作成${record.seconds}秒（停止${stops}回）、見直し${record.polish?.seconds ?? 0}秒、AI呼び出しは累計${session.usage.calls}回`,
      `見直しで作り直したページ: ${Object.keys(record.polish?.replaced ?? {})
        .map(id => final.slides.findIndex(s => s.id === id) + 1)
        .join('、')}`,
      '',
      ...final.slides.map((s, n) => `${n + 1}. ${s.title}`),
      '',
      '## 確認のヒント',
      ...(session.reviewHints ?? []).map(hint => hintLine(final, hint)),
      '',
      '## 注意',
      ...session.warnings.map(w => `- ${w}`),
    ];
  await writeFile(path.join(out, 'made.md'), lines.join('\n'), 'utf8');
  console.log(lines.join('\n'));
  subscriptions.dispose();
}

async function revise() {
  const record = await readRecord(),
    file = arg('file');
  if (!file || !record.deck) throw new Error('Make the deck first, and give --file <instructions>.');
  const asks = JSON.parse(await readFile(file, 'utf8')) as { slide: number; instruction: string }[];
  const { engine, subscriptions } = await setup(record.ai),
    id = (await loadState(engine, subscriptions, record.ai)).session.id;
  const followUps = (record.followUps ??= { asked: [], slides: {} });
  for (const ask of asks) {
    const slide = engine.state(id).session.variants[0].deck.slides[ask.slide - 1];
    if (!slide) throw new Error(`No page ${ask.slide}.`);
    let session = await engine.revise(id, { slideId: slide.id, instruction: ask.instruction }).catch((error: Error) => {
      console.log(`page ${ask.slide} stopped:`, error.message);
      return engine.state(id).session;
    });
    if (session.recovery?.task === 'revise' && session.recovery.retryAvailable)
      session = await engine.retryRevision(id);
    if (session.recovery?.task === 'revise') {
      console.log(`page ${ask.slide} was not changed: ${session.recovery.message}`);
      continue;
    }
    // What the screen shows as the user's message (revision.ts).
    followUps.asked.push(`「${slide.title}」の修正: ${ask.instruction}`);
    followUps.slides[slide.id] = structuredClone(session.variants[0].deck.slides[ask.slide - 1]);
    console.log(`page ${ask.slide}: ${session.variants[0].deck.slides[ask.slide - 1].title}`);
  }
  const session = engine.state(id).session,
    round = Object.keys(record.calls).filter(k => k.startsWith('revise')).length + 1;
  record.calls[`revise-${round}`] = session.usage.calls;
  await saveState(engine, id);
  await writeRecord(record);
  await draw(engine.render(id, session.variants[0].id), `deck-${round}`);
  console.log(`AI calls so far: ${session.usage.calls}`);
  for (const hint of session.reviewHints ?? []) console.log(hintLine(session.variants[0].deck, hint));
  subscriptions.dispose();
}

async function exportShowcase() {
  const record = await readRecord(),
    chosen = record.chosen;
  if (chosen === undefined || !record.proposals || !record.deck) throw new Error('Make the deck first.');
  const { chosen: _picked, ...proposals } = record.proposals;
  const showcase: Showcase = {
    version: 1,
    prompt: record.prompt,
    mode: 'presentation',
    ai: record.ai === 'claude' ? 'Claude' : 'ChatGPT',
    // The directions not made are offered with their samples only.
    proposals: {
      ...proposals,
      items: proposals.items.map((item, i) => (i === chosen ? item : { ...item, sampleOnly: true })),
    },
    decks: proposals.items.map((_, i) =>
      i === chosen
        ? {
            deck: record.deck!,
            seconds: record.seconds,
            ...(record.polish && { polish: record.polish }),
            ...(record.followUps?.asked.length && { followUps: record.followUps }),
          }
        : null,
    ),
  };
  const to = path.resolve(arg('to') ?? path.join(out, 'showcase.json'));
  await writeFile(to, JSON.stringify(showcase), 'utf8');
  console.log('saved to', to);
}

const steps: { [name: string]: () => Promise<void> } = { login, propose, make, revise, export: exportShowcase };
if (!steps[step]) throw new Error('Steps: login, propose, make, revise, export.');
await steps[step]();
