import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Router, json, raw, type Request, type Response } from 'express';
import { z } from 'zod';
import { ACTION_STATUSES, isId } from '../models/business.model';
import { BusinessError, MAX_PART_BYTES, type BusinessService } from '../modules/business/business.service';
import { reportPatchSchema } from '../modules/business/analysis';
import { logger } from '../utils/logger';

export interface BusinessRouteDeps {
  token: string;
  service: BusinessService;
  /** Wakes the processor after something was queued. */
  kick: () => void;
  transcriber?: { healthy(): Promise<boolean> };
  /** Secret of the transcription service, which fetches recordings from /internal. */
  workerSecret?: string;
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

const str = (max: number) => z.string().trim().max(max);
const clientSchema = z.object({
  name: str(120).min(1),
  company: str(120).default(''),
  email: z.union([z.literal(''), z.string().trim().email().max(200)]).default(''),
  phone: str(40).default(''),
  notes: str(5000).default(''),
});
const date = z.coerce.date();

/** Clients, meetings, recordings, reports and action items. Everything needs the same access token as the rest of the app. */
export function businessRouter({ token, service, kick, transcriber, workerSecret }: BusinessRouteDeps): Router {
  const r = Router();
  const body = json({ limit: '1mb' });

  const handle = (fn: (req: Request, res: Response) => Promise<unknown>) => async (req: Request, res: Response) => {
    try {
      const v = await fn(req, res);
      if (!res.headersSent) res.json(v ?? { ok: true });
    } catch (err) {
      if (res.headersSent) return void res.destroy();
      if (err instanceof z.ZodError) return void res.status(400).json({ error: `Please check: ${err.issues.map((i) => i.path.join('.') || i.message).join(', ')}`.slice(0, 250) });
      if (err instanceof BusinessError) return void res.status(err.status).json({ error: err.message });
      logger.error({ route: req.route?.path as string, err: { message: (err as Error).message } }, 'Business request failed');
      res.status(500).json({ error: 'internal_error' });
    }
  };
  const id = (req: Request) => String(req.params.id);

  // The transcription service reads recordings here. It has its own secret and can reach nothing else.
  if (workerSecret) {
    r.get(
      '/internal/meeting-audio/:id/:segment',
      handle(async (req, res) => {
        if (!safeEqual(req.header('x-worker-secret') ?? '', workerSecret)) return void res.status(401).json({ error: 'unauthorized' });
        const a = await service.openAudio(id(req), Number(req.params.segment));
        res.setHeader('Content-Type', a.mime);
        res.setHeader('Content-Length', a.bytes);
        await pipeline(a.stream, res);
      }),
    );
  }

  r.use('/api/business', (req, res, next) => {
    const m = /^Bearer (.+)$/.exec(req.header('authorization') ?? '');
    if (!m || !safeEqual(m[1]!, token)) return void res.status(401).json({ error: 'unauthorized' });
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  const p = '/api/business';

  r.get(`${p}/status`, handle(async () => ({ transcriber: !transcriber ? 'not_configured' : (await transcriber.healthy()) ? 'ready' : 'unreachable' })));

  // ---- clients ----
  r.get(`${p}/clients`, handle(async (req) => ({ clients: await service.listClients(String(req.query.q ?? '').slice(0, 100)) })));
  r.post(`${p}/clients`, body, handle(async (req, res) => void res.status(201).json(await service.createClient(clientSchema.parse(req.body)))));
  r.get(`${p}/clients/:id`, handle(async (req) => {
    const client = await service.getClient(id(req));
    const [meetings, actions] = await Promise.all([service.listMeetings({ clientId: client.id }), service.listActions({ clientId: client.id })]);
    return { client, meetings, actions };
  }));
  r.patch(`${p}/clients/:id`, body, handle(async (req) => {
    // no defaults here: a field that was not sent must stay as it is
    const sent = Object.keys((req.body ?? {}) as object);
    const all = clientSchema.partial().parse(req.body);
    return service.updateClient(id(req), Object.fromEntries(Object.entries(all).filter(([k]) => sent.includes(k))));
  }));
  r.delete(`${p}/clients/:id`, handle(async (req) => service.deleteClient(id(req))));

  // ---- meetings ----
  r.get(`${p}/meetings`, handle(async (req) => {
    const q = z.object({ client: z.string().optional(), q: str(100).optional(), from: date.optional(), to: date.optional() }).parse(req.query);
    return { meetings: await service.listMeetings({ clientId: q.client, q: q.q, from: q.from, to: q.to }) };
  }));
  r.post(`${p}/meetings`, body, handle(async (req, res) => {
    const m = z
      .object({
        requestId: z.string().uuid(),
        clientId: z.string().refine(isId, 'client'),
        title: str(160).min(1),
        date,
        source: z.enum(['recording', 'upload']),
        language: z.enum(['auto', 'en', 'ta']).default('auto'),
        consent: z.literal(true),
      })
      .parse(req.body);
    const { consent: _c, ...rest } = m;
    res.status(201).json(await service.createMeeting(rest));
  }));
  r.get(`${p}/meetings/:id`, handle(async (req) => service.getMeeting(id(req))));
  r.patch(`${p}/meetings/:id`, body, handle(async (req) => service.updateMeeting(id(req), z.object({ title: str(160).min(1), date }).partial().strict().parse(req.body))));
  r.delete(`${p}/meetings/:id`, handle(async (req) => service.deleteMeeting(id(req))));
  r.put(`${p}/meetings/:id/audio/:segment/:part`, raw({ type: () => true, limit: MAX_PART_BYTES }), handle(async (req) => {
    if (!Buffer.isBuffer(req.body)) throw new BusinessError('Audio is missing.');
    await service.putPart(id(req), Number(req.params.segment), Number(req.params.part), req.body);
  }));
  r.post(`${p}/meetings/:id/finish`, body, handle(async (req) => {
    const b = z.object({ segments: z.array(z.object({ index: z.number().int().min(0).max(49), parts: z.number().int().min(1).max(20_000) })).min(1).max(50) }).parse(req.body);
    const out = await service.finishAudio(id(req), b.segments);
    if (out.queued) kick();
    return out;
  }));
  r.get(`${p}/meetings/:id/audio/:segment`, handle(async (req, res) => {
    const a = await service.openAudio(id(req), Number(req.params.segment));
    res.setHeader('Content-Type', a.mime);
    res.setHeader('Content-Length', a.bytes);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    await pipeline(a.stream, res);
  }));
  const queue = (fn: (id: string) => Promise<unknown>) => handle(async (req) => {
    const out = await fn(id(req));
    kick();
    return out;
  });
  r.post(`${p}/meetings/:id/retry`, queue((x) => service.retry(x)));
  r.post(`${p}/meetings/:id/reanalyse`, queue((x) => service.reanalyse(x)));
  r.patch(`${p}/meetings/:id/speakers`, body, handle(async (req) =>
    service.correctSpeakers(
      id(req),
      z.object({ rename: z.record(z.string().max(20), str(60).min(1)), add: str(60).min(1), lines: z.array(z.object({ index: z.number().int().min(0), speaker: z.string().max(20) })).max(5000) }).partial().strict().parse(req.body),
    )));
  r.patch(`${p}/meetings/:id/report`, body, handle(async (req) => service.editReport(id(req), reportPatchSchema.parse(req.body))));

  // ---- action items ----
  const action = z.object({ task: str(1000).min(1), owner: str(120), due: str(120), status: z.enum(ACTION_STATUSES) });
  r.get(`${p}/actions`, handle(async (req) => ({ actions: await service.listActions({ clientId: req.query.client ? String(req.query.client) : undefined, open: req.query.open === '1' }) })));
  r.post(`${p}/actions`, body, handle(async (req, res) => {
    const a = action.omit({ status: true }).partial({ owner: true, due: true }).extend({ clientId: z.string().refine(isId), meetingId: z.string().refine(isId).optional() }).parse(req.body);
    res.status(201).json(await service.createAction(a));
  }));
  r.patch(`${p}/actions/:id`, body, handle(async (req) => service.updateAction(id(req), action.partial().strict().parse(req.body))));
  r.delete(`${p}/actions/:id`, handle(async (req) => service.deleteAction(id(req))));
  return r;
}
