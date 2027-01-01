import { marked } from 'marked';
import DOMPurify from 'dompurify';

/** Where the backend lives ("" = this site's own /api). Generated pictures are loaded from there. */
let imageBase = '';
export function setImageBase(url: string): void {
  imageBase = url.replace(/\/+$/, '');
}

const GENERATED = /^\/api\/images\/[a-f0-9]{32}$/;

// Replies come from an LLM that can be steered by web pages it read, so Markdown output is always sanitised.
// Links open safely, and the ONLY images allowed are MJ's own generated pictures (never a remote image that could track you).
DOMPurify.addHook('afterSanitizeAttributes', (n) => {
  if (n.tagName === 'A') {
    n.setAttribute('target', '_blank');
    n.setAttribute('rel', 'noopener noreferrer nofollow');
  }
  if (n.tagName === 'IMG') {
    const src = n.getAttribute('src') ?? '';
    if (!GENERATED.test(src)) {
      n.remove();
      return;
    }
    n.setAttribute('src', imageBase + src);
    n.setAttribute('loading', 'lazy');
    n.setAttribute('decoding', 'async');
    n.setAttribute('class', 'gen-img');
  }
});

const BULLET = /^\s*[•●▪]\s*(.+)$/;
const DASH = /^\s*[–—]\s+(.+)$/;

/**
 * Plain-text replies mark items with "•" and "–", which Markdown does not know, so everything ran together.
 * This turns them into real lists, and a "•" line that has "–" lines under it into a heading.
 */
export function tidyLists(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  let code = false;
  let list = false;
  lines.forEach((line, i) => {
    if (/^\s*```/.test(line)) code = !code;
    const bullet = code ? null : BULLET.exec(line);
    const dash = code ? null : DASH.exec(line);
    if (bullet || dash) {
      const next = lines.slice(i + 1).find((l) => l.trim()) ?? '';
      const last = out.at(-1);
      if (bullet && DASH.test(next)) {
        if (last?.trim()) out.push('');
        out.push(`### ${bullet[1]!.replace(/:\s*$/, '')}`, '');
        list = false;
        return;
      }
      // items stay together in one list, without empty lines between them
      while (list && out.at(-1) === '') out.pop();
      if (!list && last?.trim()) out.push('');
      out.push(`- ${(bullet ?? dash)![1]}`);
      list = true;
      return;
    }
    if (line.trim()) {
      if (list && out.at(-1)?.startsWith('- ')) out.push(''); // text after a list is a new paragraph
      list = false;
    }
    out.push(line);
  });
  return out.join('\n');
}

/** Narrow and non-breaking spaces are missing in the app's font, so "6 Jan" looked like "6Jan". */
const plainSpaces = (s: string) => s.replace(/[\u00A0\u2007\u2009\u200A\u202F]/g, ' ').replace(/\u2011/g, '-');

export function renderMarkdown(text: string): string {
  const html = marked.parse(tidyLists(plainSpaces(text)), { async: false, breaks: true }) as string;
  return DOMPurify.sanitize(html, { FORBID_TAGS: ['style', 'script', 'iframe', 'object', 'embed', 'form', 'input'], FORBID_ATTR: ['style', 'srcset'] });
}

export interface DraftData {
  id: string;
  to: string;
  subject: string;
  body: string;
  /** A PDF on the GrowaLabs letterhead goes with this email. */
  letterhead?: { title: string; formats?: Array<'pdf' | 'word'> };
}

/** Questions from the assistant, answered by tapping options. */
export interface FormData {
  questions: Array<{ question: string; options: string[]; multiple?: boolean }>;
}

const FORM = /```mj-form\n([\s\S]*?)\n```/g;
const FENCE = /```mj-email\n([\s\S]*?)\n```/g;

/** Splits a reply into its text and any email draft cards the assistant attached to it. */
export function splitDrafts(text: string): { text: string; drafts: DraftData[]; form?: FormData } {
  const drafts: DraftData[] = [];
  let form: FormData | undefined;
  const noForm = text.replace(FORM, (_m, json: string) => {
    try {
      const f = JSON.parse(json) as FormData;
      if (f.questions.length && f.questions.every((q) => typeof q.question === 'string' && Array.isArray(q.options) && q.options.every((o) => typeof o === 'string'))) form = f;
    } catch {
      /* a damaged form is simply not shown */
    }
    return '';
  });
  const rest = noForm.replace(FENCE, (_m, json: string) => {
    try {
      const d = JSON.parse(json) as Partial<DraftData>;
      if (typeof d.id === 'string' && typeof d.to === 'string' && typeof d.subject === 'string' && typeof d.body === 'string') drafts.push(d as DraftData);
    } catch {
      /* a damaged card is simply not shown */
    }
    return '';
  });
  return { text: rest.trim(), drafts, form };
}
