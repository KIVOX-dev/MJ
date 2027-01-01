import { z } from 'zod';
import type { ToolRegistry } from './index';

/** A short form under a reply: Sir taps options (or types his own) and submits them together. */
export interface AskForm {
  questions: Array<{ question: string; options: string[]; multiple?: boolean }>;
}

/** How the app starts the message that carries the submitted answers. */
export const ANSWERS_PREFIX = 'My answers:';

const cut = (s: string, n: number) => s.replace(/\s+/g, ' ').replace(/[*`#]/g, '').trim().slice(0, n);

export function registerAskTool(registry: ToolRegistry): void {
  registry.register({
    name: 'ask_user',
    description:
      'Shows Sir a short form with options to tap and a Submit button. Use it whenever the answer depends on his choice or details are missing (a plan, document, proposal, script, email, design, strategy...), ' +
      'instead of writing questions in your reply. Ask 1 to 4 questions, each with 2 to 6 short, concrete options made for this request, the best one first. He can also type his own answer, so never add an "Other" option.',
    schema: z.object({
      intro: z.string().min(1).describe('One short, friendly sentence above the form, addressing him as Sir'),
      questions: z
        .array(
          z.object({
            question: z.string().min(1),
            options: z.array(z.string().min(1)).min(2).max(8).describe('Short answers, 1 to 6 words each'),
            multiple: z.boolean().optional().describe('true if he may pick more than one'),
          }),
        )
        .min(1)
        .max(6),
    }),
    async run(args, ctx) {
      if (!ctx.onForm) return { shown: false, next: 'A form cannot be shown now. If he already answered, do the task with sensible assumptions. Otherwise ask one short question in plain words.' };
      const questions = args.questions.slice(0, 4).map((q) => {
        const options = [...new Set(q.options.map((o) => cut(o, 80)))].filter((o) => o && !/^(others?|something else)\b/i.test(o)).slice(0, 6);
        return { question: cut(q.question, 160), options, ...(q.multiple ? { multiple: true } : {}) };
      });
      ctx.onForm({ questions });
      return { final_reply: /\bsir\b/i.test(args.intro) ? args.intro.trim() : `Sir, ${args.intro.trim()}` };
    },
  });
}
