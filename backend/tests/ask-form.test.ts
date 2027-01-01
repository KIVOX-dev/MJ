import { describe, expect, it, vi } from 'vitest';
import { Agent, asksDetails } from '../src/core/orchestrator/assistant';
import { ToolRegistry } from '../src/core/tool-registry';
import { registerAskTool, type AskForm } from '../src/core/tool-registry/ask.tool';

const call = (args: object) => ({ content: null, toolCalls: [{ id: '1', type: 'function', function: { name: 'ask_user', arguments: JSON.stringify(args) } }] });
const form = { intro: 'a few choices first.', questions: [{ question: 'Which format?', options: ['PDF', 'Word', 'PDF', 'Other'] }] };
const setup = (chat: unknown) => {
  const registry = new ToolRegistry();
  registerAskTool(registry);
  const shown: AskForm[] = [];
  const agent = new Agent({ ai: { chat } as never, store: { recent: async () => [] } as never, registry, timezone: 'Asia/Kolkata', markdown: true });
  return { shown, ask: (text: string, voice = false) => agent.reply(text, { channel: 'telegram', chatId: '1', voice, onForm: (f) => void shown.push(f) }) };
};

describe('questions as a form', () => {
  it('shows the options once each, without "Other", and ends the turn', async () => {
    const chat = vi.fn().mockResolvedValue(call(form));
    const { shown, ask } = setup(chat);
    expect(await ask('Create a document')).toBe('Sir, a few choices first.');
    expect(shown).toEqual([{ questions: [{ question: 'Which format?', options: ['PDF', 'Word'] }] }]);
    expect(chat).toHaveBeenCalledTimes(1);
  });
  it('turns questions written as text into a form', async () => {
    const text = 'Sir, I need to know:\n1. What should it cover?\n2. What format do you prefer?';
    expect(asksDetails(text)).toBe(true);
    expect(asksDetails('Sir, ERP is business software. Shall I explain more?')).toBe(false);
    const { shown, ask } = setup(vi.fn().mockResolvedValueOnce({ content: text, toolCalls: [] }).mockResolvedValueOnce(call(form)));
    await ask('Create a document');
    expect(shown).toHaveLength(1);
  });
  it('never asks again after the answers, and shows no form in voice mode', async () => {
    for (const [text, voice] of [['My answers:\nWhich format? PDF', false], ['Create a document', true]] as const) {
      const { shown, ask } = setup(vi.fn().mockResolvedValueOnce(call(form)).mockResolvedValueOnce({ content: 'Done, Sir.', toolCalls: [] }));
      expect(await ask(text, voice)).toBe('Done, Sir.');
      expect(shown).toHaveLength(0);
    }
  });
});
