import { Types, type QueryFilter } from 'mongoose';
import { ActionItemModel, ClientModel, MeetingModel, MeetingReportModel, TranscriptModel, isId, type MeetingStatus } from '../../models/business.model';
import type { AudioStore } from './audio.store';
import { sniffAudio } from './audio.store';
import type { Report } from './analysis';

/** A problem to show to the user as it is (HTTP 400, 404 or 409). */
export class BusinessError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 = 400,
  ) {
    super(message);
  }
}
const notFound = (what: string) => new BusinessError(`That ${what} no longer exists.`, 404);
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const MAX_PART_BYTES = 2_000_000;
export const MAX_MEETING_BYTES = 200_000_000;
const MAX_PARTS = 20_000;
const MAX_SEGMENTS = 50;

const oid = (id: string) => new Types.ObjectId(id);
type Row = Record<string, unknown> & { _id: unknown };
const out = <T extends Row>({ _id, ...rest }: T) => ({ id: String(_id), ...rest });

export interface ClientInput {
  name: string;
  company?: string;
  email?: string;
  phone?: string;
  notes?: string;
}

export class BusinessService {
  constructor(private readonly audio: AudioStore) {}

  // ---- clients ----
  async listClients(q = '') {
    const re = q.trim() ? new RegExp(escapeRe(q.trim()), 'i') : undefined;
    const rows = await ClientModel.find(re ? { $or: [{ name: re }, { company: re }] } : {}).sort({ name: 1 }).limit(500).lean();
    const ids = rows.map((r) => r._id);
    const [meetings, open] = await Promise.all([
      MeetingModel.aggregate<{ _id: unknown; n: number; last: Date }>([{ $match: { clientId: { $in: ids } } }, { $group: { _id: '$clientId', n: { $sum: 1 }, last: { $max: '$date' } } }]),
      ActionItemModel.aggregate<{ _id: unknown; n: number }>([{ $match: { clientId: { $in: ids }, status: { $ne: 'done' } } }, { $group: { _id: '$clientId', n: { $sum: 1 } } }]),
    ]);
    const m = new Map(meetings.map((x) => [String(x._id), x]));
    const a = new Map(open.map((x) => [String(x._id), x.n]));
    return rows.map((r) => ({ ...out(r), meetings: m.get(String(r._id))?.n ?? 0, lastMeeting: m.get(String(r._id))?.last ?? null, openActions: a.get(String(r._id)) ?? 0 }));
  }
  async createClient(c: ClientInput) {
    return out((await ClientModel.create(c)).toObject());
  }
  async getClient(id: string) {
    const c = isId(id) ? await ClientModel.findById(id).lean() : null;
    if (!c) throw notFound('client');
    return out(c);
  }
  async updateClient(id: string, c: Partial<ClientInput>) {
    const r = isId(id) ? await ClientModel.findByIdAndUpdate(id, { $set: c }, { returnDocument: 'after' }).lean() : null;
    if (!r) throw notFound('client');
    return out(r);
  }
  /** Deletes the client with every meeting, recording, transcript, report and action item. */
  async deleteClient(id: string) {
    await this.getClient(id);
    for (const m of await MeetingModel.find({ clientId: id }).select('_id').lean()) await this.deleteMeeting(String(m._id));
    await ActionItemModel.deleteMany({ clientId: id });
    await ClientModel.deleteOne({ _id: id });
  }

  // ---- meetings ----
  async createMeeting(m: { requestId: string; clientId: string; title: string; date: Date; source: 'recording' | 'upload'; language: 'auto' | 'en' | 'ta' }) {
    await this.getClient(m.clientId);
    const r = await MeetingModel.findOneAndUpdate(
      { requestId: m.requestId },
      { $setOnInsert: { ...m, clientId: oid(m.clientId), consentAt: new Date(), status: m.source === 'recording' ? 'recording' : 'uploading', segments: [] } },
      { upsert: true, returnDocument: 'after' },
    ).lean();
    return this.meetingView(r!);
  }

  private meetingView(m: Row & Record<string, unknown>) {
    const { lockToken: _a, lockedUntil: _b, runAfter: _c, requestId: _d, attempts: _e, ...rest } = m;
    return { ...out(rest as Row), clientId: String(m.clientId), status: m.status as MeetingStatus };
  }

  async listMeetings(f: { clientId?: string; q?: string; from?: Date; to?: Date; limit?: number }) {
    const where: QueryFilter<unknown> & Record<string, unknown> = {};
    if (f.clientId) {
      if (!isId(f.clientId)) throw notFound('client');
      where.clientId = oid(f.clientId);
    }
    if (f.q?.trim()) where.title = new RegExp(escapeRe(f.q.trim()), 'i');
    if (f.from || f.to) where.date = { ...(f.from ? { $gte: f.from } : {}), ...(f.to ? { $lt: f.to } : {}) };
    const rows = await MeetingModel.find(where).sort({ date: -1 }).limit(f.limit ?? 200).lean();
    const [clients, reports] = await Promise.all([
      ClientModel.find({ _id: { $in: rows.map((r) => r.clientId) } }).select('name company').lean(),
      MeetingReportModel.find({ meetingId: { $in: rows.map((r) => r._id) } }).select('meetingId data.summary').lean(),
    ]);
    const names = new Map(clients.map((c) => [String(c._id), c.name]));
    const sums = new Map(reports.map((r) => [String(r.meetingId), (r.data as Report).summary]));
    return rows.map((r) => ({ ...this.meetingView(r), clientName: names.get(String(r.clientId)) ?? '', summary: sums.get(String(r._id)) ?? '' }));
  }

  private async meeting(id: string) {
    const m = isId(id) ? await MeetingModel.findById(id).lean() : null;
    if (!m) throw notFound('meeting');
    return m;
  }

  async getMeeting(id: string) {
    const m = await this.meeting(id);
    const [client, t, r, actions] = await Promise.all([
      this.getClient(String(m.clientId)),
      TranscriptModel.findOne({ meetingId: id }).lean(),
      MeetingReportModel.findOne({ meetingId: id }).lean(),
      ActionItemModel.find({ meetingId: id }).sort({ createdAt: 1 }).lean(),
    ]);
    return {
      meeting: this.meetingView(m),
      client: { id: client.id, name: client.name, company: client.company },
      transcript: t && {
        engine: t.engine,
        language: t.language,
        complete: t.complete,
        speakers: t.speakers.map((s) => ({ id: s.id!, name: s.name! })),
        lines: t.lines.map((l) => ({ start: l.start!, end: l.end!, text: l.text!, speaker: l.speaker!, detected: l.detected! })),
        /** Seconds of audio already transcribed. */
        doneSec: Math.round((t.progress?.base ?? 0) + (t.progress?.offset ?? 0)),
      },
      report: r && { data: r.data as Report, editedAt: r.editedAt ?? null },
      actions: actions.map((a) => this.actionView(a)),
    };
  }

  async updateMeeting(id: string, c: { title?: string; date?: Date }) {
    const r = isId(id) ? await MeetingModel.findByIdAndUpdate(id, { $set: c }, { returnDocument: 'after' }).lean() : null;
    if (!r) throw notFound('meeting');
    return this.meetingView(r);
  }

  /** Removes the meeting first, so that a running job stops, then everything that belongs to it. */
  async deleteMeeting(id: string) {
    const m = isId(id) ? await MeetingModel.findByIdAndDelete(id).lean() : null;
    if (!m) throw notFound('meeting');
    await this.audio.remove(id);
    await Promise.all([TranscriptModel.deleteMany({ meetingId: id }), MeetingReportModel.deleteMany({ meetingId: id }), ActionItemModel.deleteMany({ meetingId: id })]);
  }

  // ---- audio ----
  async putPart(id: string, segment: number, part: number, data: Buffer) {
    if (!Number.isInteger(segment) || segment < 0 || segment >= MAX_SEGMENTS || !Number.isInteger(part) || part < 0 || part >= MAX_PARTS) throw new BusinessError('That audio part is not valid.');
    if (!data.length || data.length > MAX_PART_BYTES) throw new BusinessError('That audio part is empty or too large.');
    const m = await this.meeting(id);
    if (m.status !== 'recording' && m.status !== 'uploading') throw new BusinessError('This meeting already has its recording.', 409);
    if (part === 0 && !sniffAudio(data)) throw new BusinessError('That file is not a supported audio recording (MP3, M4A, WAV, WebM, OGG or FLAC).');
    if ((await this.audio.totalBytes(id)) + data.length > MAX_MEETING_BYTES) throw new BusinessError(`A meeting can hold up to ${MAX_MEETING_BYTES / 1_000_000} MB of audio.`);
    await this.audio.put(id, segment, part, data);
  }

  /** Called when everything was sent. Answers which parts are missing, or queues the meeting. Calling it twice is safe. */
  async finishAudio(id: string, segments: Array<{ index: number; parts: number }>): Promise<{ queued: boolean; missing: Array<{ segment: number; part: number }> }> {
    const m = await this.meeting(id);
    if (m.status !== 'recording' && m.status !== 'uploading') return { queued: true, missing: [] };
    const missing: Array<{ segment: number; part: number }> = [];
    const info = [];
    for (const s of [...segments].sort((a, b) => a.index - b.index)) {
      const have = await this.audio.parts(id, s.index);
      let bytes = 0;
      for (let p = 0; p < s.parts; p++) {
        if (have.has(p)) bytes += have.get(p)!;
        else missing.push({ segment: s.index, part: p });
      }
      const first = have.has(0) ? await this.firstBytes(id, s.index) : undefined;
      info.push({ index: s.index, parts: s.parts, bytes, mime: (first && sniffAudio(first)) ?? 'audio/webm' });
    }
    if (missing.length) {
      await MeetingModel.updateOne({ _id: id, status: 'recording' }, { $set: { status: 'uploading' } });
      return { queued: false, missing: missing.slice(0, 500) };
    }
    await MeetingModel.updateOne({ _id: id, status: { $in: ['recording', 'uploading'] } }, { $set: { status: 'queued', segments: info, attempts: 0 }, $unset: { error: 1, failedStage: 1, runAfter: 1 } });
    return { queued: true, missing: [] };
  }
  private async firstBytes(id: string, segment: number): Promise<Buffer | undefined> {
    for await (const c of this.audio.read(id, segment, 1)) return c as Buffer;
    return undefined;
  }
  async openAudio(id: string, segment: number) {
    const m = await this.meeting(id);
    const s = m.segments.find((x) => x.index === segment);
    if (!s) throw notFound('recording');
    return { mime: s.mime!, bytes: s.bytes!, stream: this.audio.read(id, segment, s.parts!) };
  }

  /** Starts a failed meeting again from the point it had reached. Same meeting, no duplicates. */
  async retry(id: string) {
    await this.meeting(id);
    const t = await TranscriptModel.findOne({ meetingId: id }).select('complete').lean();
    const r = await MeetingModel.findOneAndUpdate(
      { _id: id, status: 'failed' },
      { $set: { status: t?.complete ? 'analysing' : 'queued', attempts: 0 }, $unset: { error: 1, failedStage: 1, runAfter: 1, lockedUntil: 1, lockToken: 1 } },
      { returnDocument: 'after' },
    ).lean();
    if (!r) throw new BusinessError('Only a failed meeting can be tried again.', 409);
    return this.meetingView(r);
  }
  /** Writes the report again, for example after the speakers were corrected. */
  async reanalyse(id: string) {
    const t = isId(id) ? await TranscriptModel.findOne({ meetingId: id }).select('complete').lean() : null;
    if (!t?.complete) throw new BusinessError('The transcript is not ready yet.', 409);
    const r = await MeetingModel.findOneAndUpdate({ _id: id, status: 'completed' }, { $set: { status: 'analysing', attempts: 0 }, $unset: { runAfter: 1, lockedUntil: 1 } }, { returnDocument: 'after' }).lean();
    if (!r) throw new BusinessError('This meeting is still being processed.', 409);
    return this.meetingView(r);
  }

  // ---- corrections ----
  async correctSpeakers(id: string, c: { rename?: Record<string, string>; add?: string; lines?: Array<{ index: number; speaker: string }> }) {
    await this.meeting(id);
    const t = await TranscriptModel.findOne({ meetingId: id });
    if (!t?.complete) throw new BusinessError('The transcript is not ready yet.', 409);
    for (const [sid, name] of Object.entries(c.rename ?? {})) {
      const s = t.speakers.find((x) => x.id === sid);
      if (!s) throw new BusinessError('That speaker is not in this meeting.');
      // action items given to "Speaker 1" follow the new name, unless they were changed by hand
      await ActionItemModel.updateMany({ meetingId: id, owner: s.name, touched: false }, { $set: { owner: name } });
      s.name = name;
    }
    if (c.add) {
      const n = Math.max(0, ...t.speakers.map((s) => Number(/^S(\d+)$/.exec(s.id ?? '')?.[1] ?? 0))) + 1;
      t.speakers.push({ id: `S${n}`, name: c.add, samples: 0 });
    }
    for (const l of c.lines ?? []) {
      const line = t.lines[l.index];
      if (!line || !t.speakers.some((s) => s.id === l.speaker)) throw new BusinessError('That line or speaker is not in this meeting.');
      line.speaker = l.speaker;
    }
    await t.save();
    return (await this.getMeeting(id)).transcript;
  }
  async editReport(id: string, patch: Partial<Report>) {
    await this.meeting(id);
    const set = Object.fromEntries(Object.entries(patch).map(([k, v]) => [`data.${k}`, v]));
    const r = await MeetingReportModel.findOneAndUpdate({ meetingId: id }, { $set: { ...set, editedAt: new Date() } }, { returnDocument: 'after' }).lean();
    if (!r) throw new BusinessError('There is no report to edit yet.', 409);
    return { data: r.data as Report, editedAt: r.editedAt };
  }

  // ---- action items ----
  private actionView(a: Row & { clientId: unknown; meetingId?: unknown }) {
    return { ...out(a), clientId: String(a.clientId), meetingId: a.meetingId ? String(a.meetingId) : null };
  }
  async listActions(f: { clientId?: string; open?: boolean }) {
    if (f.clientId && !isId(f.clientId)) throw notFound('client');
    const rows = await ActionItemModel.find({ ...(f.clientId ? { clientId: f.clientId } : {}), ...(f.open ? { status: { $ne: 'done' as const } } : {}) }).sort({ createdAt: -1 }).limit(500).lean();
    const names = new Map((await ClientModel.find({ _id: { $in: rows.map((r) => r.clientId) } }).select('name').lean()).map((c) => [String(c._id), c.name]));
    return rows.map((r) => ({ ...this.actionView(r), clientName: names.get(String(r.clientId)) ?? '' }));
  }
  async createAction(a: { clientId: string; meetingId?: string; task: string; owner?: string; due?: string }) {
    await this.getClient(a.clientId);
    if (a.meetingId && String((await this.meeting(a.meetingId)).clientId) !== a.clientId) throw new BusinessError('That meeting belongs to another client.');
    return this.actionView((await ActionItemModel.create({ ...a, source: 'manual', touched: true })).toObject());
  }
  async updateAction(id: string, c: { task?: string; owner?: string; due?: string; status?: 'open' | 'in_progress' | 'done' }) {
    const r = isId(id) ? await ActionItemModel.findByIdAndUpdate(id, { $set: { ...c, touched: true } }, { returnDocument: 'after' }).lean() : null;
    if (!r) throw notFound('action item');
    return this.actionView(r);
  }
  async deleteAction(id: string) {
    if (!isId(id) || !(await ActionItemModel.findByIdAndDelete(id))) throw notFound('action item');
  }
}
