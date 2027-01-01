import { existsSync } from 'node:fs';
import { PDFDocument } from 'pdf-lib';
import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import { Agent, describesDraft, endCleanly, joinReply, lastDocument, weekDates } from '../src/core/orchestrator/assistant';
import { GroqService } from '../src/core/ai-engine/groq.service';
import { ToolRegistry } from '../src/core/tool-registry';
import { registerEmailTools } from '../src/modules/communication-manager/email/email.tools';
import { isPartialCopy, renderLetterheadPdf, replyToDocument, toMarkdown } from '../src/modules/communication-manager/email/letterhead';
import { renderEmailHtml } from '../src/modules/communication-manager/email/template';
import { extractWordText } from '../src/utils/pdf';
import { webChatRouter } from '../src/routes/web.routes';

// The letterhead artwork is kept out of the public repository, so a fresh clone does not have it.
const withPaper = describe.skipIf(!existsSync('assets/letterhead/growalabs.pdf'));
const pages = async (b: Buffer) => (await PDFDocument.load(b)).getPages();
const letter = { title: 'Meeting Summary', content: '## Budget\n- **Total:** ₹50,000\n\nRegards,\n[Your Name]' };

function setup() {
  const send = vi.fn().mockResolvedValue({ messageId: 'm1' });
  const registry = new ToolRegistry();
  const mail = registerEmailTools(registry, { send } as never, 'owner@example.com', { ownerName: 'Kavi' });
  const cards: Array<{ id: string; letterhead?: { title: string } }> = [];
  const ctx = { channel: 'telegram' as const, chatId: '1', timezone: 'Asia/Kolkata', now: () => new Date(), turnId: 't', onDraft: (d: (typeof cards)[number]) => void cards.push(d) };
  const run = (name: string, args: object) => registry.execute(name, JSON.stringify(args), ctx);
  return { send, mail, cards, run };
}

withPaper('letterhead PDF', () => {
  it('makes an A4 page, and more pages for long text', async () => {
    const one = await renderLetterheadPdf(letter);
    expect(one.name).toBe('GrowaLabs - Meeting Summary.pdf');
    const [p] = await pages(one.data);
    expect(Math.round(p!.getWidth())).toBe(595);
    const long = await renderLetterheadPdf({ title: 'Long', content: Array.from({ length: 90 }, (_, i) => `Paragraph ${i}`).join('\n\n') });
    expect((await pages(long.data)).length).toBeGreaterThan(1);
  });

  it('pulls a few left-over lines back to the first page', async () => {
    const lines = (n: number) => renderLetterheadPdf({ title: 'T', content: Array.from({ length: n }, (_, i) => `- Item ${i}`).join('\n') });
    let n = 20;
    while ((await pages((await lines(n)).data)).length === 1) n++;
    expect(n).toBeGreaterThan(27); // about 25 lines fit at the normal size
  });

  it('is attached to a draft only when Sir taps Send, and can be looked at first', async () => {
    const { send, mail, cards, run } = setup();
    await run('draft_email', { to: 'a@example.com', subject: 'Summary', body: 'Attached.', letterhead_pdf: letter });
    expect(cards[0]!.letterhead).toEqual({ title: 'Meeting Summary', formats: ['pdf'] });
    expect(send).not.toHaveBeenCalled();

    const app = express().use(webChatRouter({ token: 'x'.repeat(32), ownerChatId: '1', emailDrafts: mail } as never));
    const url = `/api/email/${cards[0]!.id}/letterhead.pdf`;
    expect((await request(app).get(url)).status).toBe(401);
    const seen = await request(app).get(url).set('Authorization', `Bearer ${'x'.repeat(32)}`);
    expect([seen.status, seen.headers['content-type']]).toEqual([200, 'application/pdf']);

    await mail.send(cards[0]!.id);
    const files = send.mock.calls[0]![3] as Array<{ name: string; data: Buffer }>;
    expect(files.map((f) => f.name)).toEqual(['GrowaLabs - Meeting Summary.pdf']);
    expect(files[0]!.data.subarray(0, 5).toString()).toBe('%PDF-');
    await expect(mail.letterhead(cards[0]!.id)).rejects.toThrow(/expired/);
  });

  it('is a real Word file when asked for, and MJ can read Word files back', async () => {
    const { send, run } = setup();
    await run('email_me', { subject: 's', body: 'b', letterhead_pdf: { ...letter, formats: ['pdf', 'word'] } });
    const files = send.mock.calls[0]![3] as Array<{ name: string; data: Buffer }>;
    expect(files.map((f) => f.name)).toEqual(['GrowaLabs - Meeting Summary.pdf', 'GrowaLabs - Meeting Summary.docx']);
    const { text } = await extractWordText(files[1]!.data);
    expect(text).toContain('Budget');
    expect(text).toContain('₹50,000');
    expect(text).not.toContain('**');
    await expect(extractWordText(Buffer.from('not a word file'))).rejects.toThrow(/could not read/);
  });

  it('goes with an email to Sir himself, and never appears when not asked for', async () => {
    const { send, run } = setup();
    await run('email_me', { subject: 's', body: 'b', letterhead_pdf: letter });
    await run('email_me', { subject: 's', body: 'b' });
    expect(send.mock.calls.map((c) => (c[3] as unknown[]).length)).toEqual([1, 0]);
  });
});

describe('formatting helpers', () => {
  it('turns plain bullets and "Title:" lines into real lists and headings', () => {
    expect(toMarkdown('Next steps:\n• One\n• Two')).toBe('### Next steps\n\n- One\n- Two');
  });
  it('shows headings in emails', () => {
    expect(renderEmailHtml('s', '## Plan\nText')).toMatch(/<h2[^>]*>Plan<\/h2>/);
  });
  it('gives the right weekday for each date', () => {
    const w = weekDates(new Date('2027-01-02T06:00:00Z'), 'Asia/Kolkata');
    expect(w).toMatch(/Saturday,? 2 Jan 2027/);
    expect(w).toMatch(/Wednesday,? 6 Jan 2027/);
  });
});

describe('long replies', () => {
  const store = { recent: async () => [] } as never;
  const agent = (chat: unknown) => new Agent({ ai: { chat } as never, store, registry: new ToolRegistry(), timezone: 'Asia/Kolkata', markdown: true });
  const ctx = { channel: 'telegram' as const, chatId: '1' };

  it('finishes a reply that hit the token limit', async () => {
    const chat = vi.fn().mockResolvedValueOnce({ content: 'Sir, the plan:\n- Call 2 (30', toolCalls: [], cut: true }).mockResolvedValueOnce({ content: 'Call 2 (30 min) with the client.', toolCalls: [] });
    expect(await agent(chat).reply('plan', ctx)).toBe('Sir, the plan:\n- Call 2 (30 min) with the client.');
  });
  it('ends at a complete line when the rest cannot be fetched', async () => {
    const chat = vi.fn().mockResolvedValueOnce({ content: 'Sir, the plan:\n- First item is complete\n- Call 2 (30', toolCalls: [], cut: true }).mockRejectedValue(new Error('429'));
    const out = await agent(chat).reply('plan', ctx);
    expect(out).toContain('First item is complete');
    expect(out).not.toContain('Call 2 (30');
    expect(out).toContain('Say "continue"');
  });
  it('joins pieces without losing or doubling text', () => {
    expect(joinReply('one two', 'three')).toBe('one two three');
    expect(joinReply('- one', '- two')).toBe('- one\n- two');
    expect(endCleanly('A full line here.\nhalf')).toMatch(/^A full line here\.\n\nThere is more/);
  });
  it('reports a cut reply, asks for less room when the request is too big, and uses normal spaces', async () => {
    const create = vi.fn().mockRejectedValueOnce(Object.assign(new Error('too large'), { status: 413 })).mockResolvedValueOnce({ choices: [{ finish_reason: 'length', message: { content: 'Wednesday\u202F6\u202FJan' } }] });
    const r = await new GroqService([{ chat: { completions: { create } } }] as never, ['m']).chat([], { maxTokens: 2500 });
    expect(create.mock.calls.map((c) => c[0].max_tokens)).toEqual([2500, 1024]);
    expect(r).toEqual({ content: 'Wednesday 6 Jan', toolCalls: [], cut: true });
  });
});

describe('a draft that was only described', () => {
  it('makes the model use the tool instead of pretending', async () => {
    const { registry, cards } = (() => {
      const registry = new ToolRegistry();
      registerEmailTools(registry, { send: vi.fn() } as never, 'owner@example.com');
      return { registry, cards: [] as unknown[] };
    })();
    const chat = vi
      .fn()
      .mockResolvedValueOnce({ content: 'Sir, here is the draft.\n**To:** a@example.com\n**Subject:** Plan\nShall I send it?', toolCalls: [] })
      .mockResolvedValueOnce({ content: null, toolCalls: [{ id: '1', type: 'function', function: { name: 'draft_email', arguments: JSON.stringify({ to: 'a@example.com', subject: 'Plan', body: 'Attached.', letterhead_pdf: { title: 'Plan', content: 'Text' } }) } }] })
      .mockResolvedValueOnce({ content: 'The draft is ready, Sir.', toolCalls: [] });
    const agent = new Agent({ ai: { chat } as never, store: { recent: async () => [] } as never, registry, timezone: 'Asia/Kolkata', markdown: true });
    expect(await agent.reply('send this as a mail attachment', { channel: 'telegram', chatId: '1', onDraft: (d) => void cards.push(d) })).toBe('The draft is ready, Sir.');
    expect(cards).toHaveLength(1);
  });
});

describe('a PDF of the previous reply', () => {
  const reply = `Sir, here is the plan.\n\n### Monday\n- **10:00** stand-up\n\n### Tuesday\n- **11:00** client call\n\n${'Details of the week. '.repeat(10)}\n\nShall I email it?`;
  it('drops the chat lines and keeps the rest word for word', () => {
    const doc = replyToDocument(reply);
    expect(doc.startsWith('### Monday')).toBe(true);
    expect(doc).toContain('### Tuesday');
    expect(doc).not.toMatch(/Sir|Shall I/);
  });
  it('notices when the model retyped only half of it', () => {
    expect(isPartialCopy('## Monday\n- x', reply)).toBe(true);
    expect(isPartialCopy('## Monday\n- x\n## Tuesday\n- y', reply)).toBe(false);
    expect(isPartialCopy('## Overview\nshort summary', reply)).toBe(false);
  });
});

describe('attachment asked for over several messages', () => {
  const plan = `Sir, here is the plan.\n\n### Monday\n- **10:00** stand-up\n- **11:00** call\n- **12:00** review\n\n### Tuesday\n- **11:00** client call\n\n${'Details of the week. '.repeat(8)}`;
  const question = `Sir, I can draft the email. However, I don't have a file to attach. Could you please provide the summary file you'd like attached, or confirm that sending the summary only in the email body is acceptable? ${'Please tell me. '.repeat(6)}`;
  it('means the plan, not the question MJ asked after it', () => {
    expect(lastDocument([plan, question])).toContain('### Monday');
    expect(lastDocument([question])).toBeUndefined();
    const clarify = `Sir, I can create a summary document for you. However, I need to know:\n\n1. **What should it cover?** ${'x'.repeat(200)}\n2. **Which format?**\n3. **Letterhead?** If yes, please upload the letterhead file.`;
    expect(lastDocument([plan, clarify])).toContain('### Monday');
  });
  it('notices "I have no file", but leaves normal answers alone', () => {
    expect(describesDraft('Add the attachement and send email to a@example.com', question)).toBe(true);
    expect(describesDraft('Use the letter head', "Sir, I don't have a GrowaLabs letterhead file to attach.")).toBe(true);
    expect(describesDraft('What is ERP?', 'ERP is software, Sir. I do not have a file.')).toBe(false);
    expect(describesDraft('mail it', 'The draft is ready, Sir.')).toBe(false);
  });
  it('does not send a mail without the attachment that was asked for', async () => {
    const send = vi.fn().mockResolvedValue({ messageId: 'm' });
    const registry = new ToolRegistry();
    registerEmailTools(registry, { send } as never, 'owner@example.com');
    const ctx = { channel: 'telegram' as const, chatId: '1', timezone: 'Asia/Kolkata', now: () => new Date(), turnId: 't9', wantsAttachment: true, lastReply: plan };
    const r = await registry.execute('email_me', JSON.stringify({ subject: 's', body: 'b' }), ctx);
    expect(r.ok).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
});
