import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { z } from 'zod';
import { createApp } from '../src/app';
import { webChatRouter } from '../src/routes/web.routes';
import { businessRouter } from '../src/routes/business.routes';
import { Agent } from '../src/core/orchestrator/assistant';
import { KnowledgeBase } from '../src/core/modes/knowledge';
import { businessPrompt } from '../src/core/modes/business-prompt';
import { ToolRegistry } from '../src/core/tool-registry';
import type { MessageStore } from '../src/core/memory/message.store';
import type { Mode } from '../src/core/modes/mode';
import type { ChatMessage } from '../src/core/ai-engine/groq.service';
import { analyseMeeting, splitTranscript } from '../src/modules/business/analysis';
import { matchSpeakers } from '../src/modules/business/speakers';
import { sniffAudio } from '../src/modules/business/audio.store';
import { unsupportedFigures } from '../src/modules/business/video.tools';
import type { BusinessService } from '../src/modules/business/business.service';

const TOKEN = 'web-token-1234567890';
const auth = { Authorization: `Bearer ${TOKEN}` };
const memStore = (): MessageStore => {
  const log: Array<{ direction: 'in' | 'out'; text: string }> = [];
  return {
    claimInbound: async (_i, _f, text) => (log.push({ direction: 'in', text }), true),
    saveOutbound: async (_i, _t, text) => void log.push({ direction: 'out', text }),
    recent: async () => log,
  };
};

describe('reply formatting', () => {
  const ask = (content: string, markdown: boolean) =>
    new Agent({ ai: { chat: async () => ({ content, toolCalls: [] }) as never }, store: memStore(), registry: new ToolRegistry(), timezone: 'Asia/Kolkata', markdown }).respond('plan', { channel: 'telegram', chatId: '1' });
  it('keeps Markdown in business chats and plain text everywhere else', async () => {
    expect(await ask('### Monday\n- **Calls:** two', true)).toBe('Here it is, Sir.\n\n### Monday\n- **Calls:** two');
    expect(await ask('Your plan:\n\n### Monday', true)).toBe('Sir, your plan:\n\n### Monday');
    expect(await ask('### Monday\n- **Calls:** two', false)).not.toMatch(/[#*]/);
  });
});

describe('GrowaLabs knowledge', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'mj-know-'));
    await writeFile(path.join(dir, 'brief.md'), '---\nname: x\n---\n# Brief\nWe build websites.');
  });
  afterAll(() => rm(dir, { recursive: true }));

  it('reads nested files and picks up new ones without a restart', async () => {
    let t = 0;
    const k = new KnowledgeBase(dir, () => t);
    expect(await k.contextFor('hi')).toBe('[brief.md]\n# Brief\nWe build websites.');
    await mkdir(path.join(dir, 'sales/india'), { recursive: true });
    await writeFile(path.join(dir, 'sales/india/pricing.md'), '# Pricing\nQuotes need approval.');
    t = 11_000;
    expect(await k.contextFor('hi')).toContain('[sales/india/pricing.md]\n# Pricing');
  });
  it('sends only the matching sections when there is a lot of knowledge', async () => {
    await writeFile(path.join(dir, 'big.md'), `# Big\n${'filler text here. '.repeat(500)}\n## Refunds\nRefund requests go to the founder.`);
    const c = await new KnowledgeBase(dir).contextFor('what is our refund process, refunds?', 1500);
    expect(c).toContain('Refund requests go to the founder.');
    expect(c.length).toBeLessThan(1700);
  });
  it('keeps workflows out of the general context and survives a missing folder', async () => {
    await mkdir(path.join(dir, 'workflows'), { recursive: true });
    await writeFile(path.join(dir, 'workflows/idea-finder.md'), '# Secret job');
    const k = new KnowledgeBase(dir);
    expect(await k.contextFor('job', 50_000)).not.toContain('Secret job');
    expect((await k.get('workflows/idea-finder.md'))?.text).toBe('# Secret job');
    expect(await new KnowledgeBase(path.join(dir, 'nope')).contextFor('x')).toBe('');
  });
  it('ships the real GrowaLabs files', async () => {
    const files = (await new KnowledgeBase(path.resolve(__dirname, '../knowledge/groww-labs')).all()).map((d) => d.path);
    expect(files).toEqual(expect.arrayContaining(['content-brief.md', 'workflows/idea-finder.md', 'workflows/script-checker.md', 'workflows/script-writer.md']));
  });
});

describe('mode separation', () => {
  const sessionModes: Record<string, Mode> = { 'p-1': 'personal', 'b-1': 'business' };
  function setup() {
    let mode: Mode = 'personal';
    const personal = vi.fn().mockResolvedValue('personal reply');
    const business = vi.fn().mockResolvedValue('business reply');
    const list = vi.fn().mockResolvedValue([]);
    const create = vi.fn().mockResolvedValue({ id: 'n' });
    const stores: Record<string, MessageStore> = { main: memStore(), business: memStore(), 'p-1': memStore(), 'b-1': memStore() };
    const app = createApp({
      isDbConnected: () => true,
      extraRouters: [
        webChatRouter({
          token: TOKEN, respond: personal, store: stores.main!, ownerChatId: '5',
          sessions: { list, create, exists: async (id) => id in sessionModes, modeOf: async (id) => sessionModes[id], rename: vi.fn(), autoTitle: vi.fn(), touch: vi.fn(), remove: vi.fn() },
          storeFor: (id) => stores[id]!,
          respondFor: () => personal,
          business: { mode: { get: async () => mode, set: async (m) => void (mode = m) }, store: stores.business!, respond: business, respondFor: () => business },
        }),
      ],
    });
    return { app, personal, business, list, create };
  }

  it('remembers the selected mode', async () => {
    const { app } = setup();
    expect((await request(app).get('/api/mode').set(auth)).body).toEqual({ mode: 'personal' });
    expect((await request(app).put('/api/mode').set(auth).send({ mode: 'business' })).status).toBe(200);
    expect((await request(app).get('/api/mode').set(auth)).body).toEqual({ mode: 'business' });
    expect((await request(app).put('/api/mode').set(auth).send({ mode: 'x' })).status).toBe(400);
    expect((await request(app).get('/api/mode')).status).toBe(401);
  });
  it('answers each chat with the assistant of its own mode and never shares history', async () => {
    const { app, personal, business } = setup();
    const ask = (session_id?: string) => request(app).post('/api/chat').set(auth).send({ query: `hello ${session_id}`, session_id });
    expect((await ask()).body.reply).toBe('personal reply');
    expect((await ask('p-1')).body.reply).toBe('personal reply');
    expect(business).not.toHaveBeenCalled();
    expect((await ask('business')).body.reply).toBe('business reply');
    expect((await ask('b-1')).body.reply).toBe('business reply');
    expect(personal).toHaveBeenCalledTimes(2);
    const h = async (id: string) => JSON.stringify((await request(app).get(`/api/history?session_id=${id}`).set(auth)).body);
    expect(await h('main')).not.toContain('business');
    expect(await h('business')).not.toContain('personal');
  });
  it('lists and creates chats for one mode only', async () => {
    const { app, list, create } = setup();
    await request(app).get('/api/sessions?mode=business').set(auth);
    await request(app).get('/api/sessions').set(auth);
    await request(app).post('/api/sessions?mode=business').set(auth);
    expect(list.mock.calls).toEqual([['business'], ['personal']]);
    expect(create).toHaveBeenCalledWith('business');
  });
  it('gives the AI different instructions in each mode', async () => {
    const seen: string[] = [];
    const ai = { chat: async (m: ChatMessage[]) => (seen.push(String(m[0]!.content)), { content: 'ok', toolCalls: [] }) };
    const base = { ai, store: memStore(), registry: new ToolRegistry(), timezone: 'Asia/Kolkata' };
    await new Agent({ ...base, extraInstructions: 'PERSONAL-NOTE' }).reply('hi', { channel: 'telegram', chatId: '1' });
    await new Agent({ ...base, buildPrompt: businessPrompt({ contextFor: async () => 'ORG-POLICY' }, 'Owner') }).reply('hi', { channel: 'telegram', chatId: '1' });
    expect(seen[0]).toContain('PERSONAL-NOTE');
    expect(seen[0]).not.toContain('GrowaLabs');
    expect(seen[1]).toContain('ORG-POLICY');
    expect(seen[1]).not.toContain('PERSONAL-NOTE');
  });
});

describe('meeting analysis', () => {
  const lines = [
    { start: 0, speaker: 'Client', text: 'My budget is fifty thousand rupees.' },
    { start: 65, speaker: 'Me', text: 'I will send the design by Friday.' },
  ];
  const ai = (o: unknown) => ({ complete: vi.fn().mockResolvedValue('```json\n' + JSON.stringify(o) + '\n```') });

  it('keeps facts that were said and drops invented ones', async () => {
    const { report, actions } = await analyseMeeting(
      ai({
        summary: 'A budget was discussed.',
        budget: [{ text: 'INR 50,000', quote: 'fifty thousand rupees' }, { text: 'INR 90,000', quote: 'ninety thousand' }],
        timeline: [{ text: 'Launch in May', quote: '' }],
        decisions: null,
        topics: 'Budget',
        action_items: [
          { task: 'Send the design', owner: 'Me', due: 'by Friday', related: 'Design' },
          { task: 'Buy domain', owner: 'Ravi', due: 'next Monday', related: null },
        ],
      }),
      lines,
    );
    expect(report.budget.map((b) => b.text)).toEqual(['INR 50,000']);
    expect(report.timeline).toEqual([]);
    expect(report.decisions).toEqual([]);
    expect(report.topics).toEqual(['Budget']);
    expect(actions[0]).toMatchObject({ owner: 'Me', due: 'by Friday' });
    expect(actions[1]).toMatchObject({ owner: '', due: '' });
  });
  it('fails instead of returning an empty or unreadable report', async () => {
    await expect(analyseMeeting({ complete: async () => 'sorry' }, lines)).rejects.toThrow(/could not be read/);
    await expect(analyseMeeting(ai({}), lines)).rejects.toThrow(/empty report/);
    await expect(analyseMeeting(ai({}), [])).rejects.toThrow(/no speech/);
    await expect(analyseMeeting({ complete: async () => { throw new Error('All Groq keys/models failed'); } }, lines)).rejects.toThrow(/All Groq/);
  });
  it('splits long transcripts without losing a line', () => {
    const all = Array.from({ length: 300 }, (_, i) => `line ${i} ${'x'.repeat(80)}`);
    const parts = splitTranscript(all, 5000);
    expect(parts.length).toBeGreaterThan(4);
    expect(parts.join('\n').split('\n')).toEqual(all);
  });
});

describe('speakers and audio', () => {
  it('recognises the same voice in the next stretch, even under another label', () => {
    const a = matchSpeakers([], [{ label: '0', embedding: [1, 0, 0] }, { label: '1', embedding: [0, 1, 0] }]);
    expect(a.speakers.map((s) => s.name)).toEqual(['Speaker 1', 'Speaker 2']);
    const b = matchSpeakers(a.speakers, [{ label: '0', embedding: [0.1, 0.9, 0] }, { label: '1', embedding: [0, 0, 1] }, { label: '2', embedding: null }]);
    expect([...b.map]).toEqual(expect.arrayContaining([['0', 'S2'], ['1', 'S3'], ['2', 'unknown']]));
  });
  it('detects audio by content', () => {
    expect(sniffAudio(Buffer.from('1a45dfa3000000000000000000', 'hex'))).toBe('audio/webm');
    expect(sniffAudio(Buffer.from('RIFF0000WAVEfmt '))).toBe('audio/wav');
    expect(sniffAudio(Buffer.from('<html><body>no</body>'))).toBeUndefined();
  });
});

describe('business API protection', () => {
  const SECRET = 'worker-secret-worker-secret';
  const service = { listClients: vi.fn().mockResolvedValue([]), openAudio: vi.fn(), createMeeting: vi.fn() } as unknown as BusinessService;
  const app = createApp({ isDbConnected: () => true, extraRouters: [businessRouter({ token: TOKEN, service, kick: () => undefined, workerSecret: SECRET })] });
  it('needs the token, and the recording route needs the worker secret', async () => {
    expect((await request(app).get('/api/business/clients')).status).toBe(401);
    expect((await request(app).get('/api/business/clients').set(auth)).status).toBe(200);
    expect((await request(app).get(`/internal/meeting-audio/${'a'.repeat(24)}/0`).set(auth)).status).toBe(401);
    expect(service.openAudio).not.toHaveBeenCalled();
  });
  it('refuses to start a meeting without consent', async () => {
    const body = { requestId: crypto.randomUUID(), clientId: 'a'.repeat(24), title: 'T', date: new Date().toISOString(), source: 'recording' };
    expect((await request(app).post('/api/business/meetings').set(auth).send(body)).status).toBe(400);
    expect(service.createMeeting).not.toHaveBeenCalled();
  });
});

describe('video workflow', () => {
  it('spots figures that are in no source', () => {
    expect(unsupportedFigures('30% more clicks, a ₹50 fee and 18 % GST', 'GST is 18% here')).toEqual(['30%', '₹50']);
  });
  it('lets a tool give the final reply, so the model cannot retell its text', async () => {
    const registry = new ToolRegistry().register({ name: 't', description: 'd', schema: z.object({}), run: async () => ({ final_reply: 'Sir, done.' }) });
    const chat = vi.fn().mockResolvedValue({ content: null, toolCalls: [{ id: '1', type: 'function', function: { name: 't', arguments: '{}' } }] });
    expect(await new Agent({ ai: { chat }, store: memStore(), registry, timezone: 'Asia/Kolkata' }).reply('go', { channel: 'telegram', chatId: '1' })).toBe('Sir, done.');
    expect(chat).toHaveBeenCalledTimes(1);
  });
});
