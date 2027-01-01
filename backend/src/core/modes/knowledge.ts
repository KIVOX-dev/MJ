import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { logger } from '../../utils/logger';

export interface KnowledgeDoc {
  /** Path inside the knowledge folder, with forward slashes, e.g. "sales/pricing.md". */
  path: string;
  title: string;
  text: string;
}

const MAX_FILE_CHARS = 200_000;
const CACHE_MS = 10_000;
const STOP = new Set(['the', 'and', 'for', 'you', 'are', 'was', 'what', 'who', 'how', 'when', 'with', 'this', 'that', 'have', 'from', 'about', 'our', 'can', 'not', 'sir', 'please']);
const words = (s: string) => (s.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter((w) => !STOP.has(w));

const stripFrontMatter = (s: string) => s.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n/, '');

/** Splits a document at its headings so that only the relevant parts of a long file are sent to the AI. */
function sections(doc: KnowledgeDoc): Array<{ path: string; text: string }> {
  return doc.text
    .split(/\n(?=#{1,4}\s)/)
    .map((t) => t.trim())
    .filter(Boolean)
    .map((text) => ({ path: doc.path, text }));
}

/** The organisation's Markdown files. New files are picked up by themselves; nothing is hard-coded. */
export class KnowledgeBase {
  private cache?: { at: number; docs: KnowledgeDoc[] };

  constructor(
    private readonly dir: string,
    private readonly now: () => number = Date.now,
  ) {}

  async all(): Promise<KnowledgeDoc[]> {
    if (this.cache && this.now() - this.cache.at < CACHE_MS) return this.cache.docs;
    const docs: KnowledgeDoc[] = [];
    try {
      const entries = await readdir(this.dir, { recursive: true, withFileTypes: true });
      for (const e of entries) {
        if (!e.isFile() || !/\.md$/i.test(e.name)) continue;
        const full = path.join(e.parentPath, e.name);
        const text = stripFrontMatter(await readFile(full, 'utf8')).trim().slice(0, MAX_FILE_CHARS);
        if (!text) continue;
        const rel = path.relative(this.dir, full).split(path.sep).join('/');
        docs.push({ path: rel, title: /^#\s+(.+)$/m.exec(text)?.[1]?.trim() ?? rel, text });
      }
    } catch (err) {
      logger.warn({ err: { message: (err as Error).message } }, 'Business knowledge folder could not be read');
    }
    docs.sort((a, b) => a.path.localeCompare(b.path));
    this.cache = { at: this.now(), docs };
    return docs;
  }

  /** General knowledge: everything except the step-by-step jobs in workflows/. */
  async general(): Promise<KnowledgeDoc[]> {
    return (await this.all()).filter((d) => !d.path.startsWith('workflows/'));
  }

  async get(relPath: string): Promise<KnowledgeDoc | undefined> {
    return (await this.all()).find((d) => d.path === relPath);
  }

  /** Knowledge for one message: all of it when it is small, otherwise the sections that best match the words of the message. */
  async contextFor(query: string, budget = 6000): Promise<string> {
    const docs = await this.general();
    if (!docs.length) return '';
    const block = (p: string, t: string) => `[${p}]\n${t}`;
    if (docs.reduce((n, d) => n + d.text.length, 0) <= budget) return docs.map((d) => block(d.path, d.text)).join('\n\n');
    const q = new Set(words(query));
    const ranked = docs
      .flatMap(sections)
      .map((s, i) => ({ ...s, i, score: [...new Set(words(s.text))].filter((w) => q.has(w)).length }))
      .sort((a, b) => b.score - a.score || a.i - b.i);
    const index = `Files available (read one in full with read_knowledge): ${docs.map((d) => d.path).join(', ')}`.slice(0, 1200);
    let left = budget - index.length;
    const out: string[] = [];
    for (const s of ranked) {
      if (left < 200) break;
      const t = s.text.slice(0, left);
      out.push(block(s.path, t));
      left -= t.length;
    }
    return [index, ...out].join('\n\n');
  }
}
