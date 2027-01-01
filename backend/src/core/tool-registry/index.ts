import { z } from 'zod';
import type { ToolSpec } from '../ai-engine/groq.service';
import type { Channel } from '../memory/message.store';
import type { AskForm } from './ask.tool';

/** Who is talking to MJ, so tools can act for (and reply to) the right chat. */
export interface ToolContext {
  channel: Channel;
  chatId: string;
  timezone: string;
  now: () => Date;
  /** Unique per assistant turn (one user message). Lets a tool tell "same message" from "a later message". */
  turnId?: string;
  /** The assistant's latest long reply, so a tool can use it word for word (for example as the text of a PDF). */
  lastReply?: string;
  /** Sir asked for an attachment, PDF or letterhead in his last few messages. */
  wantsAttachment?: boolean;
  /** Hands a generated picture (by id) to the chat layer, which shows it to the user. Absent on chats that cannot show pictures. */
  onImage?: (imageId: string) => void;
  /** Shows an email draft to the user with Send and Discard buttons. Absent on chats without buttons. */
  onDraft?: (draft: { id: string; to: string; subject: string; body: string; attachNewspaper?: boolean; letterhead?: { title: string; formats: Array<'pdf' | 'word'> } }) => void;
  /** Shows a file (for example today's newspaper PDF) under the reply. Absent on chats that cannot show files. */
  onFile?: (file: { name: string; path: string }) => void;
  /** Shows finished text under the reply exactly as written. Absent on chats that cannot show it. */
  onBlock?: (markdown: string) => void;
  /** Shows a form with options and a Submit button under the reply. Absent on chats that cannot show one. */
  onForm?: (form: AskForm) => void;
  /** True in voice mode: Sir is talking out loud and the reply will be spoken. */
  voice?: boolean;
}

export interface ToolDef<S extends z.ZodObject = z.ZodObject> {
  name: string;
  description: string;
  schema: S;
  /** Consequential tools (sending email, deleting events) must be gated by user approval. */
  requiresApproval?: boolean;
  run(args: z.infer<S>, ctx: ToolContext): Promise<Record<string, unknown>>;
}

export type ToolResult = { ok: true; [k: string]: unknown } | { ok: false; error: string };

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDef>();

  register<S extends z.ZodObject>(tool: ToolDef<S>): this {
    if (this.tools.has(tool.name)) throw new Error(`Tool already registered: ${tool.name}`);
    this.tools.set(tool.name, tool as unknown as ToolDef);
    return this;
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  /** Makes some of this registry's tools available in another one (each mode has its own set of tools). Names that are not registered are skipped. */
  shareWith(other: ToolRegistry, names: string[]): void {
    for (const n of names) {
      const t = this.tools.get(n);
      if (t) other.register(t);
    }
  }

  specs(): ToolSpec[] {
    return [...this.tools.values()].map((t) => {
      const { $schema: _ignored, ...parameters } = z.toJSONSchema(t.schema) as Record<string, unknown>;
      return { type: 'function' as const, function: { name: t.name, description: t.description, parameters } };
    });
  }

  /** Validates arguments, runs the tool and always returns a structured result (never throws). */
  async execute(name: string, rawArgs: string, ctx: ToolContext): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool) return { ok: false, error: `Unknown tool: ${name}` };
    let parsedJson: unknown;
    try {
      parsedJson = rawArgs ? JSON.parse(rawArgs) : {};
    } catch {
      return { ok: false, error: 'Arguments were not valid JSON' };
    }
    const args = tool.schema.safeParse(parsedJson);
    if (!args.success) {
      return { ok: false, error: `Invalid arguments: ${args.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}` };
    }
    if (tool.requiresApproval) {
      // The approval workflow arrives with the first consequential tools (email/calendar deletion).
      return { ok: false, error: 'This action requires approval, which is not available yet' };
    }
    try {
      return { ok: true, ...(await tool.run(args.data, ctx)) };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }
}
