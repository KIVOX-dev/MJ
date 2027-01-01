import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  AlignmentType, BorderStyle, Document, Footer, Header, HeadingLevel, HorizontalPositionRelativeFrom, ImageRun, LevelFormat, Packer, PageNumber,
  Paragraph, ShadingType, Table, TableCell, TableRow, TextRun, VerticalPositionRelativeFrom, WidthType,
} from 'docx';
import { marked, type Token, type Tokens } from 'marked';
import { fileTitle, runs, toMarkdown, type LetterDoc, type Run } from './letterhead';

const DEEP = '0F3D31';
const MUTED = '6B655C';
const TWIPS = 20; // per point
const WIDTH = 509 * TWIPS;
const LEVELS = [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3];

const clean = (s: string) => s.replace(/[\u00A0\u2009\u202F]/g, ' ').replace(/\u2011/g, '-').replace(/[\p{Extended_Pictographic}\uFE0F]/gu, '');
const texts = (rs: Run[], o: { bold?: boolean; color?: string; size?: number } = {}) =>
  rs.map((r) => (r.text === '\n' ? new TextRun({ text: '', break: 1 }) : new TextRun({ text: clean(r.text), bold: r.bold || o.bold, color: o.color, size: o.size })));

/** The same document as an editable Word file. The letterhead artwork lies behind the text on every page. */
export async function renderLetterheadWord(d: LetterDoc, o: { date?: Date; timezone?: string } = {}): Promise<{ name: string; data: Buffer }> {
  const art = await readFile(path.join(process.cwd(), 'assets', 'letterhead', 'growalabs.png')).catch(() => {
    throw new Error('The GrowaLabs letterhead file is missing on the server.');
  });
  const title = clean(d.title).replace(/[*#`]/g, '').replace(/\s+/g, ' ').trim();
  const out: Array<Paragraph | Table> = [];
  let lists = 0;

  const list = (l: Tokens.List, level: number, instance: number) => {
    for (const item of l.items)
      for (const t of item.tokens) {
        if (t.type === 'list') list(t as Tokens.List, Math.min(level + 1, 2), ++lists);
        else if ('tokens' in t && t.tokens)
          out.push(new Paragraph({ children: texts(runs(t.tokens)), spacing: { after: 70 }, numbering: { reference: l.ordered ? 'numbers' : 'bullets', level, instance } }));
      }
  };
  const table = (t: Tokens.Table) => {
    const rows = [t.header, ...t.rows].map((r) => r.map((c) => runs(c.tokens)));
    const weight = t.header.map((_, c) => Math.min(Math.max(...rows.map((r) => (r[c] ?? []).map((x) => x.text).join('').length), 6), 42));
    const sum = weight.reduce((a, b) => a + b, 0);
    const widths = weight.map((w) => Math.floor((w / sum) * WIDTH));
    const none = { style: BorderStyle.NONE, size: 0, color: 'auto' };
    const line = { style: BorderStyle.SINGLE, size: 6, color: 'E9E3D9' };
    out.push(
      new Table({
        width: { size: WIDTH, type: WidthType.DXA },
        columnWidths: widths,
        borders: { top: none, left: none, right: none, insideVertical: none, bottom: line, insideHorizontal: line },
        rows: rows.map(
          (r, i) =>
            new TableRow({
              tableHeader: i === 0,
              cantSplit: true,
              children: widths.map(
                (w, c) =>
                  new TableCell({
                    width: { size: w, type: WidthType.DXA },
                    margins: { top: 90, bottom: 90, left: 140, right: 100 },
                    ...(i === 0 ? { shading: { type: ShadingType.CLEAR, fill: 'E6F0EC', color: 'auto' } } : {}),
                    children: [new Paragraph({ children: texts(r[c] ?? [], { size: 19, ...(i === 0 ? { bold: true, color: DEEP } : {}) }) })],
                  }),
              ),
            }),
        ),
      }),
      new Paragraph({ spacing: { after: 80 }, children: [] }),
    );
  };

  const tokens = marked.lexer(toMarkdown(d.content), { gfm: true, breaks: true });
  const first = tokens.find((t) => t.type !== 'space');
  if (first?.type === 'heading' && (first as Tokens.Heading).text.replace(/[*#`]/g, '').trim().toLowerCase() === title.toLowerCase()) tokens.splice(tokens.indexOf(first), 1);
  for (const t of tokens as Token[]) {
    if (t.type === 'heading') {
      const h = t as Tokens.Heading;
      out.push(new Paragraph({ heading: LEVELS[Math.min(h.depth, 3) - 1], keepNext: true, children: texts(runs(h.tokens)) }));
    } else if (t.type === 'list') list(t as Tokens.List, 0, ++lists);
    else if (t.type === 'table') table(t as Tokens.Table);
    else if (t.type === 'blockquote') for (const x of (t as Tokens.Blockquote).tokens) out.push(new Paragraph({ indent: { left: 280 }, spacing: { after: 140 }, children: texts(runs('tokens' in x ? x.tokens : [x]), { color: MUTED }) }));
    else if (t.type === 'paragraph' || t.type === 'text' || t.type === 'code') out.push(new Paragraph({ spacing: { after: 140 }, children: texts(runs('tokens' in t && t.tokens ? t.tokens : [{ type: 'text', raw: t.raw, text: 'text' in t ? t.text : t.raw } as Token])) }));
  }

  const date = (o.date ?? new Date()).toLocaleDateString('en-IN', { timeZone: o.timezone ?? 'Asia/Kolkata', day: 'numeric', month: 'long', year: 'numeric' });
  const font = { ascii: 'Calibri', hAnsi: 'Calibri', cs: 'Nirmala UI', eastAsia: 'Calibri' };
  const head = (size: number, before: number) => ({ run: { font, size, bold: true, color: DEEP }, paragraph: { spacing: { before, after: 90 } } });
  const bullet = (level: number) => ({ level, format: LevelFormat.BULLET, text: '•', alignment: AlignmentType.LEFT, style: { run: { color: '1F8A70' }, paragraph: { indent: { left: 300 * (level + 1), hanging: 240 } } } });
  const number = (level: number) => ({ level, format: LevelFormat.DECIMAL, text: `%${level + 1}.`, alignment: AlignmentType.LEFT, style: { run: { bold: true, color: '1F8A70' }, paragraph: { indent: { left: 400 * (level + 1), hanging: 400 } } } });
  const doc = new Document({
    title,
    creator: 'GrowaLabs',
    styles: { default: { document: { run: { font, size: 22, color: '2A2622' }, paragraph: { spacing: { line: 276 } } }, heading1: head(30, 260), heading2: head(27, 240), heading3: head(24, 200) } },
    numbering: { config: [{ reference: 'bullets', levels: [0, 1, 2].map(bullet) }, { reference: 'numbers', levels: [0, 1, 2].map(number) }] },
    sections: [
      {
        properties: { page: { size: { width: 11906, height: 16838 }, margin: { top: 142 * TWIPS, bottom: 120 * TWIPS, left: 44 * TWIPS, right: 42 * TWIPS, header: 0, footer: 76 * TWIPS } } },
        headers: {
          default: new Header({
            children: [
              new Paragraph({
                children: [
                  new ImageRun({
                    type: 'png',
                    data: art,
                    transformation: { width: 794, height: 1123 },
                    altText: { name: 'GrowaLabs letterhead', title: 'GrowaLabs letterhead', description: 'GrowaLabs letterhead' },
                    floating: { horizontalPosition: { relative: HorizontalPositionRelativeFrom.PAGE, offset: 0 }, verticalPosition: { relative: VerticalPositionRelativeFrom.PAGE, offset: 0 }, behindDocument: true, allowOverlap: true },
                  }),
                ],
              }),
            ],
          }),
        },
        footers: { default: new Footer({ children: [new Paragraph({ alignment: AlignmentType.RIGHT, children: [new TextRun({ size: 17, color: MUTED, children: ['Page ', PageNumber.CURRENT, ' of ', PageNumber.TOTAL_PAGES] })] })] }) },
        children: [
          new Paragraph({ spacing: { after: 140 }, children: [new TextRun({ text: date, size: 19, color: MUTED })] }),
          new Paragraph({ spacing: { after: 280 }, border: { bottom: { style: BorderStyle.SINGLE, size: 12, color: '1F8A70', space: 6 } }, children: [new TextRun({ text: title, bold: true, size: 38, color: '0A1411' })] }),
          ...out,
        ],
      },
    ],
  });
  return { name: `${fileTitle(title)}.docx`, data: await Packer.toBuffer(doc) };
}
