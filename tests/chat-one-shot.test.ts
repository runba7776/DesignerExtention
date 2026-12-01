import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Session } from '../core/shared/contracts.js';
import { SettingsStore } from '../core/settings.js';
import { SessionEngine } from '../core/engine.js';
import { demoDeck, demoOutline } from '../core/demo.js';

const render = async () => ({
  artifactId: 'fixture',
  pptxUrl: '/fixture.pptx',
  thumbnails: [],
  warnings: [],
  native: false,
});
const packet = (session: Session) => JSON.parse(session.chatHandoff!.instruction.split('\n\n').at(-2)!);
async function fixture(count = 4) {
  const dir = await mkdtemp(path.join(tmpdir(), 'de-one-shot-')),
    settings = await new SettingsStore(dir).load();
  await settings.update({
    provider: 'chat',
    chatService: 'claude',
    mode: 'presentation',
    slideCount: count,
    designMode: 'template',
  });
  const engine = new SessionEngine({
    settings,
    dataDir: dir,
    render,
    providerFactory: () => {
      throw new Error('no provider call in manual chat');
    },
  });
  const outline = demoOutline('一度に作る確認', 'presentation', [], count),
    deck = demoDeck(outline);
  const response = (session: Session, value: unknown) =>
    engine.chatResponse(session.id, { requestId: session.chatHandoff!.requestId, response: JSON.stringify(value) });
  return { dir, settings, engine, outline, deck, response, dispose: () => rm(dir, { recursive: true, force: true }) };
}

test('one-shot creation accepts outline and all slides from a single reply, with the usual validation', async () => {
  const f = await fixture(5);
  try {
    const session = await f.engine.create({ prompt: '一度に作る', oneShot: true }, []);
    assert.equal(packet(session).request.oneShot, true);
    assert.match(session.chatHandoff!.instruction, /"kind":"deck"/);
    await f.response(session, {
      kind: 'deck',
      outline: f.outline,
      deck: { ...f.deck, slides: f.deck.slides.slice(0, 4) },
    });
    assert.match(session.chatHandoff!.validationIssues!.join(' '), /枚数/);
    assert.equal(session.phase, 'clarifying');
    await f.response(session, { kind: 'deck', outline: f.outline, deck: f.deck });
    assert.equal(session.phase, 'ready');
    assert.equal(session.chatHandoff, undefined);
    assert.equal(session.variants[0].deck.slides.length, 5);
    assert.equal(session.usage.calls, 0);
    const normal = await f.engine.create({ prompt: '通常' }, []);
    assert.equal(packet(normal).request.oneShot, undefined);
    await f.response(normal, { kind: 'deck', outline: f.outline, deck: f.deck });
    assert.match(normal.chatHandoff!.validationIssues!.join(' '), /構成の確認/);
  } finally {
    await f.dispose();
  }
});
