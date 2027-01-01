import crypto from 'node:crypto';
import { ActionItemModel, MeetingModel, MeetingReportModel, TranscriptModel } from '../../models/business.model';
import { logger } from '../../utils/logger';
import { analyseMeeting, type Analyser } from './analysis';
import { UNKNOWN_SPEAKER, matchSpeakers, type KnownSpeaker } from './speakers';
import type { Transcriber } from './transcriber.client';

const LEASE_MS = 3 * 60_000;
const MAX_ATTEMPTS = 4;
/** Wait before the 2nd, 3rd and 4th attempt: long enough for a rate limit or a restart to pass. */
const BACKOFF_MS = [30_000, 2 * 60_000, 5 * 60_000];

/** The meeting was deleted, or another worker took it over: stop quietly. */
class Lost extends Error {}

type Meeting = { _id: unknown; clientId: unknown; status: string; language?: string | null; attempts?: number | null; segments: Array<{ index?: number | null }> };

/**
 * Takes waiting meetings through transcription and analysis, one at a time. Progress is saved after every stretch of audio, so after a restart
 * (Catalyst stops idle apps) the work continues where it was. A lease in MongoDB keeps two instances from doing the same meeting.
 */
export class MeetingProcessor {
  constructor(private readonly deps: { ai: Analyser; transcriber?: Transcriber; now?: () => number }) {}

  private now = () => (this.deps.now ?? Date.now)();

  /** Processes at most one meeting. Returns true if there was something to do. */
  async runOnce(): Promise<boolean> {
    const t = new Date(this.now());
    const token = crypto.randomUUID();
    const m = (await MeetingModel.findOneAndUpdate(
      {
        // without a transcription service, recordings wait safely in the queue
        status: { $in: this.deps.transcriber ? ['queued', 'transcribing', 'analysing'] : ['analysing'] },
        $and: [{ $or: [{ runAfter: null }, { runAfter: { $lte: t } }] }, { $or: [{ lockedUntil: null }, { lockedUntil: { $lte: t } }] }],
      },
      { $set: { lockToken: token, lockedUntil: new Date(t.getTime() + LEASE_MS) } },
      { sort: { updatedAt: 1 }, returnDocument: 'after' },
    ).lean()) as Meeting | null;
    if (!m) return false;
    const id = String(m._id);
    let stage: 'transcribing' | 'analysing' = m.status === 'analysing' ? 'analysing' : 'transcribing';
    const mine = { _id: m._id, lockToken: token };
    const hold = async (set: Record<string, unknown> = {}) => {
      const r = await MeetingModel.updateOne(mine, { $set: { ...set, lockedUntil: new Date(this.now() + LEASE_MS) } });
      if (!r.matchedCount) throw new Lost();
    };
    try {
      if (stage === 'transcribing') {
        await hold({ status: 'transcribing' });
        await this.transcribe(id, m, hold);
        stage = 'analysing';
        await hold({ status: 'analysing', attempts: 0 });
      }
      await this.analyse(id, m, hold);
      await MeetingModel.updateOne(mine, { $set: { status: 'completed', attempts: 0 }, $unset: { lockToken: 1, lockedUntil: 1, error: 1, failedStage: 1, runAfter: 1 } });
      logger.info({ meeting: id }, 'Meeting processed');
    } catch (err) {
      if (err instanceof Lost) return true;
      const message = (err as Error).message.slice(0, 300);
      const attempts = ((await MeetingModel.findById(id).select('attempts').lean())?.attempts ?? 0) + 1;
      // Only ids and the technical message are logged, never names or what was said.
      logger.warn({ meeting: id, stage, attempts, err: { message } }, 'Meeting processing failed');
      const giveUp = attempts >= MAX_ATTEMPTS || /no speech|could not be decoded/i.test(message);
      await MeetingModel.updateOne(mine, {
        $set: { attempts, error: message, ...(giveUp ? { status: 'failed', failedStage: stage } : { runAfter: new Date(this.now() + BACKOFF_MS[attempts - 1]!) }) },
        $unset: { lockToken: 1, lockedUntil: 1 },
      });
    }
    return true;
  }

  private async transcribe(id: string, m: Meeting, hold: (set?: Record<string, unknown>) => Promise<void>): Promise<void> {
    await TranscriptModel.updateOne({ meetingId: id }, { $setOnInsert: { speakers: [], lines: [], complete: false, progress: { segment: 0, offset: 0, base: 0 } } }, { upsert: true });
    for (;;) {
      const t = await TranscriptModel.findOne({ meetingId: id }).lean();
      if (!t) throw new Lost();
      const pos = { segment: t.progress?.segment ?? 0, offset: t.progress?.offset ?? 0, base: t.progress?.base ?? 0 };
      const seg = m.segments[pos.segment];
      if (!seg || t.complete) {
        if (!t.lines.length) throw new Error('There is no speech in this recording');
        await TranscriptModel.updateOne({ meetingId: id }, { $set: { complete: true } });
        await hold({ durationSec: Math.round(pos.base) });
        return;
      }
      const r = await this.deps.transcriber!.transcribe({ meetingId: id, segment: seg.index ?? pos.segment, offset: pos.offset, language: m.language ?? 'auto' }, () => hold());
      if (!r.done && r.nextOffset <= pos.offset) throw new Error('The transcription service made no progress');
      const { map, speakers } = matchSpeakers(t.speakers as KnownSpeaker[], r.speakers);
      const lines = r.lines
        .filter((l) => l.text.trim())
        .map((l) => {
          const speaker = (l.speaker && map.get(l.speaker)) || UNKNOWN_SPEAKER.id;
          return { start: pos.base + l.start, end: pos.base + l.end, text: l.text.trim(), speaker, detected: speaker };
        });
      if (lines.some((l) => l.speaker === UNKNOWN_SPEAKER.id) && !speakers.some((s) => s.id === UNKNOWN_SPEAKER.id)) speakers.push({ ...UNKNOWN_SPEAKER });
      await hold();
      // Lines and position are saved in one atomic write, and only if the position has not moved: a stretch is never stored twice.
      const next = r.done ? { segment: pos.segment + 1, offset: 0, base: pos.base + r.duration } : { ...pos, offset: r.nextOffset };
      const w = await TranscriptModel.updateOne(
        { meetingId: id, 'progress.segment': pos.segment, 'progress.offset': pos.offset },
        { $push: { lines: { $each: lines } }, $set: { speakers, engine: r.engine, ...(r.language && lines.length ? { language: r.language } : {}), progress: next } },
      );
      if (!w.matchedCount) throw new Lost();
      await hold({ attempts: 0, error: '' }); // progress was made: earlier interruptions no longer count
    }
  }

  private async analyse(id: string, m: Meeting, hold: (set?: Record<string, unknown>) => Promise<void>): Promise<void> {
    const t = await TranscriptModel.findOne({ meetingId: id }).lean();
    if (!t) throw new Lost();
    const names = new Map(t.speakers.map((s) => [s.id, s.name ?? 'Speaker']));
    const keepAlive = setInterval(() => void hold().catch(() => undefined), 60_000);
    try {
      const { report, actions } = await analyseMeeting(this.deps.ai, t.lines.map((l) => ({ start: l.start ?? 0, speaker: names.get(l.speaker) ?? 'Speaker', text: l.text ?? '' })), () => hold());
      await hold();
      await MeetingReportModel.updateOne({ meetingId: id }, { $set: { clientId: m.clientId, data: report, original: report }, $unset: { editedAt: 1 } }, { upsert: true });
      // Items that were changed or ticked off by hand stay; untouched ones from an earlier analysis are replaced.
      await ActionItemModel.deleteMany({ meetingId: id, source: 'ai', touched: false });
      const kept = new Set((await ActionItemModel.find({ meetingId: id }).select('task').lean()).map((a) => a.task.toLowerCase()));
      await ActionItemModel.insertMany(actions.filter((a) => !kept.has(a.task.toLowerCase())).map((a) => ({ ...a, clientId: m.clientId, meetingId: id, source: 'ai' })));
    } finally {
      clearInterval(keepAlive);
    }
  }
}
