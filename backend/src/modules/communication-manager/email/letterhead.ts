import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { marked, type Token, type Tokens } from 'marked';
import { PDFDocument as PdfLib } from 'pdf-lib';
import PDFDocument from 'pdfkit';

export interface LetterDoc {
  title: string;
  /** Markdown: headings, **bold**, lists and tables. */
  content: string;
}

const INK = '#0A1411';
const DEEP = '#0F3D31';
const BRAND = '#1F8A70';
const BODY = '#2A2622';
const MUTED = '#6B655C';
const LINE = '#E9E3D9';
const TINT = '#E6F0EC';
const PAGE: [number, number] = [594.96, 841.92];
// The free area of the letterhead: below the logo and the leaves, above the address.
const LEFT = 44;
const RIGHT = 42;
const TOP = 142;
const END = 722;
const WIDTH = PAGE[0] - LEFT - RIGHT;

const HEAD: Record<number, { size: number; color: string; gap: number }> = {
  1: { size: 15, color: DEEP, gap: 14 },
  2: { size: 13.5, color: DEEP, gap: 13 },
  3: { size: 12, color: DEEP, gap: 11 },
};

/** A chat reply as a document: without the opening line to Sir and the closing question. */
export function replyToDocument(reply: string): string {
  const parts = reply.trim().split(/\n{2,}/);
  const chatty = (p: string) => !p.includes('\n') && !/^[#|>\-*\d]/.test(p) && (/\bsir\b/i.test(p) || /\?\s*$/.test(p));
  while (parts.length > 1 && chatty(parts[0]!)) parts.shift();
  while (parts.length > 1 && chatty(parts.at(-1)!)) parts.pop();
  return parts.join('\n\n').replace(/^Sir,\s*(\w)/, (_m, c: string) => c.toUpperCase());
}

/** True when `copy` has the same headings as `full` but stops earlier: the model retyped a reply and gave up half way. */
export function isPartialCopy(copy: string, full: string): boolean {
  const heads = (s: string) => (s.match(/^#{1,6} .+$/gm) ?? []).map((h) => h.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ''));
  const a = heads(copy);
  const b = heads(full);
  return a.length >= 1 && a.length < b.length && a.every((h, i) => h === b[i]);
}

/** Plain "•" and "–" items become real lists, and a short line that ends with ":" becomes a heading. */
export function toMarkdown(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/^[ \t]*[•●▪][ \t]*/gm, '- ')
    .replace(/^([ \t]*)[–—][ \t]+/gm, '$1- ')
    .replace(/^(?![-*#>|\d])([^\n|]{2,60}):[ \t]*$(?=\n+(?:[-*] |\d+[.)] ))/gm, '\n### $1\n')
    .trim();
}

export interface Run {
  text: string;
  bold: boolean;
}

/** Flattens inline Markdown to pieces of normal and bold text. */
export function runs(tokens: Token[] | undefined, bold = false): Run[] {
  const out: Run[] = [];
  for (const t of tokens ?? []) {
    if (t.type === 'br') out.push({ text: '\n', bold });
    else if (t.type === 'strong') out.push(...runs((t as Tokens.Strong).tokens, true));
    else if (t.type === 'link') {
      const l = t as Tokens.Link;
      out.push({ text: l.text === l.href || l.href.startsWith('mailto:') ? l.text : `${l.text} (${l.href})`, bold });
    } else if (t.type === 'image') continue;
    else if ('tokens' in t && t.tokens) out.push(...runs(t.tokens, bold));
    else out.push({ text: unescape(('text' in t ? (t.text as string) : t.raw) ?? ''), bold });
  }
  return out.filter((r) => r.text);
}
const unescape = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

/** "GrowaLabs - <title>", safe as a file name. */
export function fileTitle(title: string): string {
  const safe = title.normalize('NFKD').replace(/[^\p{L}\p{M}\p{N} _-]+/gu, '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return `GrowaLabs - ${safe || 'Document'}`;
}

const assets = (...p: string[]) => path.join(process.cwd(), 'assets', ...p);

type Options = { date?: Date; timezone?: string };

/** Draws the text pages without the artwork. `k` shrinks the type a little so a few left-over lines do not need their own page. */
async function layout(d: LetterDoc, o: Options, k: number): Promise<{ text: Buffer; pages: number; lastY: number; title: string }> {
  const tamil = /[\u0B80-\u0BFF]/.test(d.title + d.content);
  const clean = (s: string) =>
    (tamil ? s.replace(/→/g, '-') : s.replace(/₹\s*/g, 'Rs. '))
      .replace(/[✓✔✅]\uFE0F?/gu, '')
      .replace(/[\p{Extended_Pictographic}\uFE0F]/gu, '')
      .replace(/\u202F|\u2009|\u00A0/g, ' ')
      .replace(/\u2011/g, '-');
  const title = clean(d.title).replace(/[*#`]/g, '').replace(/\s+/g, ' ').trim();

  const pdf = new PDFDocument({ size: PAGE, margins: { top: TOP, left: LEFT, right: RIGHT, bottom: PAGE[1] - END }, bufferPages: true, info: { Title: title, Author: 'GrowaLabs' } });
  const parts: Buffer[] = [];
  pdf.on('data', (b: Buffer) => parts.push(b));
  const finished = new Promise<Buffer>((resolve, reject) => {
    pdf.on('end', () => resolve(Buffer.concat(parts)));
    pdf.on('error', reject);
  });
  pdf.registerFont('r', assets('fonts', tamil ? 'NotoSansTamil_400Regular.ttf' : 'HankenGrotesk_400Regular.ttf'));
  pdf.registerFont('b', assets('fonts', tamil ? 'NotoSansTamil_700Bold.ttf' : 'HankenGrotesk_700Bold.ttf'));

  const room = (h: number) => {
    if (pdf.y + h > END) pdf.addPage();
  };
  const write = (rs: Run[], x: number, width: number, style: { size?: number; color?: string; bold?: boolean; gap?: number } = {}): void => {
    const br = rs.findIndex((r) => r.text === '\n');
    if (br >= 0) {
      write(rs.slice(0, br), x, width, style);
      return write(rs.slice(br + 1), x, width, style);
    }
    const list = rs.map((r) => ({ ...r, text: clean(r.text) })).filter((r) => r.text);
    if (!list.length) return;
    pdf.fontSize((style.size ?? 10.5) * k).fillColor(style.color ?? BODY);
    list.forEach((r, i) => {
      const bold = r.bold || !!style.bold;
      pdf.font(bold ? 'b' : 'r').fillColor(style.color ?? (bold ? INK : BODY));
      const opt = { width, lineGap: (style.gap ?? 3.2) * k, continued: i < list.length - 1 };
      if (i === 0) pdf.text(r.text, x, pdf.y, opt);
      else pdf.text(r.text, opt);
    });
    pdf.x = LEFT;
  };
  const plain = (rs: Run[]) => rs.map((r) => clean(r.text)).join('');

  const list = (l: Tokens.List, x: number) => {
    l.items.forEach((item, i) => {
      const indent = l.ordered ? 20 : 14;
      room(18);
      const y = pdf.y;
      if (l.ordered) pdf.font('b').fontSize(10.5 * k).fillColor(BRAND).text(`${Number(l.start || 1) + i}.`, x, y, { width: indent, lineBreak: false });
      else pdf.circle(x + 4, y + (tamil ? 8.4 : 7), 1.9).fill(BRAND);
      pdf.y = y;
      for (const t of item.tokens) {
        if (t.type === 'list') {
          pdf.y += 3 * k;
          list(t as Tokens.List, x + indent);
        } else if ('tokens' in t && t.tokens) write(runs(t.tokens), x + indent, LEFT + WIDTH - x - indent);
      }
      pdf.y += 3.5 * k;
    });
  };

  const table = (t: Tokens.Table) => {
    const rows = [t.header, ...t.rows].map((r) => r.map((c) => runs(c.tokens)));
    const weight = t.header.map((_, c) => Math.min(Math.max(...rows.map((r) => plain(r[c] ?? []).length), 6), 42));
    const sum = weight.reduce((a, b) => a + b, 0);
    const widths = weight.map((w) => (w / sum) * WIDTH);
    const draw = (row: Run[][], head: boolean) => {
      pdf.fontSize(9.5 * k);
      const h = Math.max(...row.map((c, i) => pdf.font('b').heightOfString(plain(c) || ' ', { width: widths[i]! - 14, lineGap: 2 }))) + 12 * k;
      if (pdf.y + h > END) {
        pdf.addPage();
        if (!head) draw(rows[0]!, true);
      }
      const y = pdf.y;
      let x = LEFT;
      if (head) pdf.rect(LEFT, y, WIDTH, h).fill(TINT);
      row.forEach((c, i) => {
        pdf.y = y + 6 * k;
        write(c, x + 7, widths[i]! - 14, { size: 9.5, bold: head, color: head ? DEEP : undefined, gap: 2 });
        x += widths[i]!;
      });
      pdf.moveTo(LEFT, y + h).lineTo(LEFT + WIDTH, y + h).lineWidth(0.7).stroke(LINE);
      pdf.y = y + h;
    };
    pdf.y += 2;
    rows.forEach((r, i) => draw(r, i === 0));
    pdf.y += 10 * k;
  };

  const block = (t: Token) => {
    if (t.type === 'heading') {
      const h = t as Tokens.Heading;
      const s = HEAD[Math.min(h.depth, 3)]!;
      pdf.y += pdf.y > TOP + 1 ? s.gap * k : 0;
      room(s.size + 34); // never leave a heading alone at the bottom
      write(runs(h.tokens), LEFT, WIDTH, { size: s.size, color: s.color, bold: true });
      pdf.y += 3 * k;
    } else if (t.type === 'paragraph' || t.type === 'text') {
      room(16);
      write(runs((t as Tokens.Paragraph).tokens ?? [t]), LEFT, WIDTH);
      pdf.y += 7 * k;
    } else if (t.type === 'list') {
      list(t as Tokens.List, LEFT);
      pdf.y += 5 * k;
    } else if (t.type === 'table') table(t as Tokens.Table);
    else if (t.type === 'blockquote') {
      for (const x of (t as Tokens.Blockquote).tokens) write(runs('tokens' in x ? x.tokens : [x]), LEFT + 14, WIDTH - 14, { color: MUTED });
      pdf.y += 7 * k;
    } else if (t.type === 'hr') {
      room(16);
      pdf.moveTo(LEFT, pdf.y + 4).lineTo(LEFT + WIDTH, pdf.y + 4).lineWidth(0.7).stroke(LINE);
      pdf.y += 13;
    } else if (t.type === 'code') {
      write([{ text: (t as Tokens.Code).text, bold: false }], LEFT, WIDTH);
      pdf.y += 7 * k;
    }
  };

  const date = (o.date ?? new Date()).toLocaleDateString('en-IN', { timeZone: o.timezone ?? 'Asia/Kolkata', day: 'numeric', month: 'long', year: 'numeric' });
  write([{ text: date, bold: false }], LEFT, WIDTH, { size: 9.5, color: MUTED });
  pdf.y += 8 * k;
  write([{ text: title, bold: true }], LEFT, WIDTH, { size: 19, color: INK, gap: 1 });
  pdf.rect(LEFT, pdf.y + 5, 46, 2.6).fill(BRAND);
  pdf.y += 20 * k;
  const tokens = marked.lexer(toMarkdown(d.content), { gfm: true, breaks: true });
  // the model often repeats the title as the first heading
  const first = tokens.find((t) => t.type !== 'space');
  if (first?.type === 'heading' && plain(runs((first as Tokens.Heading).tokens)).trim().toLowerCase() === title.toLowerCase()) tokens.splice(tokens.indexOf(first), 1);
  tokens.forEach(block);

  const pages = pdf.bufferedPageRange().count;
  const lastY = pdf.y;
  if (pages > 1)
    for (let i = 0; i < pages; i++) {
      pdf.switchToPage(i);
      pdf.page.margins.bottom = 0;
      pdf.font('r').fontSize(8.5).fillColor(MUTED).text(`Page ${i + 1} of ${pages}`, LEFT, 752, { width: WIDTH, align: 'right', lineBreak: false });
    }
  pdf.end();
  return { text: await finished, pages, lastY, title };
}

/** Writes a document on the GrowaLabs letterhead (A4). Every page gets the original letterhead artwork underneath. */
export async function renderLetterheadPdf(d: LetterDoc, o: Options = {}): Promise<{ name: string; data: Buffer }> {
  let doc = await layout(d, o, 1);
  if (doc.pages > 1 && doc.lastY < TOP + 110) {
    for (const k of [0.94, 0.88]) {
      const tighter = await layout(d, o, k);
      if (tighter.pages < doc.pages) {
        doc = tighter;
        break;
      }
    }
  }
  const { title, pages } = doc;

  const out = await PdfLib.create();
  const [paper] = await out.embedPdf(await readFile(assets('letterhead', 'growalabs.pdf')).catch(() => {
    throw new Error('The GrowaLabs letterhead file is missing on the server.');
  }));
  for (const page of await out.embedPdf(doc.text, Array.from({ length: pages }, (_, i) => i))) {
    const p = out.addPage(PAGE);
    p.drawPage(paper!, { x: 0, y: 0, width: PAGE[0], height: PAGE[1] });
    p.drawPage(page, { x: 0, y: 0, width: PAGE[0], height: PAGE[1] });
  }
  out.setTitle(title);
  out.setAuthor('GrowaLabs');
  return { name: `${fileTitle(title)}.pdf`, data: Buffer.from(await out.save()) };
}
