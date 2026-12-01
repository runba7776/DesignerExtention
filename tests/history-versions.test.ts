import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SettingsStore } from '../core/settings.js';
import { SessionEngine } from '../core/engine.js';
import { HistoryStore } from '../core/history.js';

async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), 'designer-history-versions-')),
    settings = await new SettingsStore(dir).load();
  await settings.update({ provider: 'demo', slideCount: 6 });
  let factories = 0;
  const engine = new SessionEngine({
    settings,
    dataDir: dir,
    providerFactory: () => {
      factories++;
      throw new Error('AI client must not be called');
    },
    render: async deck => ({
      artifactId: 'history-preview',
      pptxUrl: '/api/artifacts/history-preview/presentation.pptx',
      thumbnails: deck.slides.map((_, i) => `/api/artifacts/history-preview/slide-${i + 1}.png`),
      native: true,
      warnings: [],
    }),
  });
  return {
    dir,
    settings,
    engine,
    factories: () => factories,
    dispose: () => rm(dir, { recursive: true, force: true }),
  };
}
async function demoReady(f: Awaited<ReturnType<typeof fixture>>) {
  await f.settings.update({ provider: 'demo' });
  const session = await f.engine.create({ prompt: '履歴の版の動作確認' }, []);
  await f.engine.message(session.id, 'おまかせ');
  await f.engine.generate(session.id);
  assert.equal(session.phase, 'ready');
  return session;
}

test('restoring any numbered history version creates a separate editable presentation and preserves current content', async () => {
  const f = await fixture();
  try {
    const session = await demoReady(f),
      id = session.historyId!,
      before = await new HistoryStore(f.dir).load(id);
    await f.engine.changeTheme(session.id, { themeId: 'midnight' });
    const current = await new HistoryStore(f.dir).load(id);
    const list = await f.engine.historyVersions(id);
    assert.ok(list.versions.some(item => item.revision === before.revision));
    const old = await f.engine.restoreHistory(id, false, before.revision);
    assert.notEqual(old.session.historyId, id);
    assert.equal(old.session.variants[0].deck.themeId, before.session.variants[0].deck.themeId);
    await f.engine.changeTheme(old.session.id, { themeId: 'warm' });
    assert.equal((await new HistoryStore(f.dir).load(id)).revision, current.revision);
    assert.equal((await new HistoryStore(f.dir).load(id)).session.variants[0].deck.themeId, 'midnight');
    const numberedCurrent = await f.engine.restoreHistory(id, false, current.revision);
    assert.notEqual(numberedCurrent.session.historyId, id);
    assert.notEqual(numberedCurrent.session.historyId, old.session.historyId);
    assert.equal((await f.engine.listHistory()).entries.length, 3);
    assert.equal(old.session.usage.calls, 0);
    assert.equal(f.factories(), 0);
  } finally {
    await f.dispose();
  }
});
