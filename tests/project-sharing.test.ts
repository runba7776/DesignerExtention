import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ProjectStore } from '../core/projects.js';
import { SettingsStore } from '../core/settings.js';
import { SessionEngine } from '../core/engine.js';

test('projects keep guidance local and keep their histories apart', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'designer-project-sharing-'));
  try {
    const projects = await new ProjectStore(directory).load(),
      settings = await new SettingsStore(directory).load();
    const source = await projects.create({
      name: 'Quarterly Review',
      audience: 'SENSITIVE_AUDIENCE',
      guidance: 'SENSITIVE_PROJECT_GUIDANCE',
    });
    await settings.update({ activeProjectId: source.id });
    const target = await projects.create({ name: 'Seminar', audience: '別の読者', guidance: '別の方針' });
    assert.equal((await new SettingsStore(directory).load()).get().activeProjectId, source.id);
    const profile = JSON.parse(await readFile(path.join(directory, 'projects.json'), 'utf8'));
    assert.equal(profile.projects.find((p: any) => p.id === source.id).guidance, 'SENSITIVE_PROJECT_GUIDANCE');

    await settings.update({ provider: 'demo', activeProjectId: source.id, slideCount: 3 });
    const engine = new SessionEngine({
      settings,
      projects,
      dataDir: directory,
      providerFactory: () => {
        throw new Error('Project tests must not call an AI provider');
      },
      render: async () => ({
        artifactId: 'project-test',
        pptxUrl: '/api/artifacts/project-test/presentation.pptx',
        thumbnails: [],
        native: false,
        warnings: [],
      }),
    });
    async function makePresentation() {
      const session = await engine.create({ prompt: 'プロジェクト分離を確認' }, []);
      await engine.message(session.id, 'おまかせ');
      await engine.generate(session.id);
      return session;
    }
    const sourcePresentation = await makePresentation();
    assert.equal(sourcePresentation.projectId, source.id);
    await settings.update({ activeProjectId: target.id });
    const targetPresentation = await makePresentation();
    assert.equal(targetPresentation.projectId, target.id);
    assert.equal((await engine.listHistory(source.id)).entries.length, 1);
    assert.equal((await engine.listHistory(target.id)).entries.length, 1);
    await settings.update({ provider: 'chat' });
    const chatSession = await engine.create({ prompt: '方針の継承を確認' }, []);
    assert.match(chatSession.chatHandoff!.instruction, /別の読者/);
    assert.match(chatSession.chatHandoff!.instruction, /別の方針/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
