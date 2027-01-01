import { execFile, spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { logger } from '../../utils/logger';
import type { Transcriber, WindowResult } from './transcriber.client';

/** Length of one clip. Short enough for the size limit, and little work is lost when MJ restarts. */
export const CLIP_SEC = 300;
const MODELS = ['whisper-large-v3', 'whisper-large-v3-turbo'];
const LANGUAGE: Record<string, string> = { english: 'en', tamil: 'ta' };

/** Cuts a recording into small speech clips of CLIP_SEC seconds. Answers the clip files in order and the length of the whole recording. */
export type Cutter = (file: string, dir: string) => Promise<{ clips: string[]; duration: number }>;

/** ffmpeg runs as its own low-priority process, so a long recording cannot use up MJ's memory. */
export const ffmpegCut: Cutter = (file, dir) =>
  new Promise((resolve, reject) => {
    const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'file', '-i', file, '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'libopus', '-b:a', '32k'];
    args.push('-f', 'segment', '-segment_time', String(CLIP_SEC), '-reset_timestamps', '1', '-threads', '1', '-progress', 'pipe:1', path.join(dir, 'clip%05d.ogg'));
    const p = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      if (p.pid) os.setPriority(p.pid, 10);
    } catch {
      /* not allowed here: normal priority is fine */
    }
    let micros = 0;
    let problem = '';
    p.stdout.on('data', (d: Buffer) => {
      for (const m of d.toString().matchAll(/out_time_us=(\d+)/g)) micros = Number(m[1]);
    });
    p.stderr.on('data', (d: Buffer) => (problem = (problem + d.toString()).slice(-400)));
    p.on('error', () => reject(new Error('The audio tool (ffmpeg) is missing on the server')));
    p.on('close', () => {
      void readdir(dir).then((names) => {
        const clips = names.filter((n) => /^clip\d+\.ogg$/.test(n)).sort().map((n) => path.join(dir, n));
        // a recording that was cut off still gives the part that could be read
        if (clips.length && micros > 0) return resolve({ clips, duration: micros / 1e6 });
        logger.warn({ problem: problem.replaceAll(file, 'recording') }, 'Recording could not be read');
        reject(new Error('The recording could not be decoded'));
      }, reject);
    });
  });

class Limited extends Error {
  constructor(readonly waitMs: number) {
    super('The speech service limit is reached');
  }
}

interface Options {
  apiKeys: string[];
  /** Reads one stored recording. */
  open: (meetingId: string, segment: number) => Promise<{ stream: Readable; mime: string }>;
  cut?: Cutter;
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** How long to wait in total for a used-up allowance before the meeting is put back in the queue. */
  maxWaitMs?: number;
}

/**
 * Meeting transcription inside MJ: cuts the recording into clips and sends them to the speech service that MJ already uses for voice messages
 * (Whisper at Groq). It gives times but no speakers, so every line starts as "Unknown speaker" and can be assigned by hand.
 */
export class SpeechServiceTranscriber implements Transcriber {
  private current?: { key: string; dir: string; clips: string[]; duration: number };

  constructor(private readonly o: Options) {}

  healthy(): Promise<boolean> {
    return new Promise((resolve) => execFile('ffmpeg', ['-version'], { timeout: 10_000 }, (err) => resolve(!err && this.o.apiKeys.length > 0)));
  }

  async transcribe(req: { meetingId: string; segment: number; offset: number; language: string }, onWait: () => Promise<void>): Promise<WindowResult> {
    try {
      const rec = await this.alive(this.prepare(req.meetingId, req.segment), onWait);
      const index = Math.floor(req.offset / CLIP_SEC + 1e-6);
      const base = index * CLIP_SEC;
      const file = rec.clips[index];
      const done = index + 1 >= rec.clips.length;
      const heard = file ? await this.hear(await readFile(file), req.language, onWait) : { lines: [], language: '' };
      const out: WindowResult = {
        lines: heard.lines.map((l) => ({ start: base + l.start, end: Math.min(base + l.end, Math.max(rec.duration, base + l.start)), text: l.text, speaker: null })),
        speakers: [],
        nextOffset: done ? rec.duration : base + CLIP_SEC,
        done,
        duration: rec.duration,
        language: heard.language,
        engine: 'whisper-large-v3 (Groq)',
      };
      if (done) await this.forget();
      return out;
    } catch (err) {
      await this.forget();
      throw err;
    }
  }

  /** Waits for slow work and tells the processor every 20 seconds that this meeting is still being worked on. */
  private async alive<T>(work: Promise<T>, onWait: () => Promise<void>): Promise<T> {
    work.catch(() => undefined);
    for (;;) {
      let timer: NodeJS.Timeout | undefined;
      const tick = new Promise<'tick'>((r) => (timer = setTimeout(() => r('tick'), 20_000)));
      const first = await Promise.race([work.then((value) => ({ value })), tick]).finally(() => clearTimeout(timer));
      if (first !== 'tick') return first.value;
      await onWait();
    }
  }

  private async prepare(meetingId: string, segment: number) {
    const key = `${meetingId}/${segment}`;
    if (this.current?.key === key) return this.current;
    await this.forget();
    const dir = await mkdtemp(path.join(os.tmpdir(), 'mj-meeting-'));
    try {
      const raw = path.join(dir, 'recording');
      await pipeline((await this.o.open(meetingId, segment)).stream, createWriteStream(raw));
      const cut = await (this.o.cut ?? ffmpegCut)(raw, dir);
      await rm(raw, { force: true });
      return (this.current = { key, dir, ...cut });
    } catch (err) {
      await rm(dir, { recursive: true, force: true });
      throw err;
    }
  }

  private async forget(): Promise<void> {
    const dir = this.current?.dir;
    this.current = undefined;
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }

  /** One clip to text. A used-up allowance is waited for: the finished part of the meeting is already saved. */
  private async hear(clip: Buffer, language: string, onWait: () => Promise<void>) {
    const sleep = this.o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    let left = this.o.maxWaitMs ?? 90 * 60_000;
    for (;;) {
      try {
        return await this.alive(this.ask(clip, language), onWait);
      } catch (err) {
        if (!(err instanceof Limited) || left <= 0) throw err;
        for (let wait = Math.min(err.waitMs, left); wait > 0; wait -= 20_000) {
          await sleep(Math.min(wait, 20_000));
          left -= Math.min(wait, 20_000);
          await onWait();
        }
      }
    }
  }

  private async ask(clip: Buffer, language: string): Promise<{ lines: Array<{ start: number; end: number; text: string }>; language: string }> {
    let last: Error = new Error('The speech service has no API key');
    for (const model of MODELS) {
      for (const key of this.o.apiKeys) {
        const form = new FormData();
        form.append('file', new Blob([new Uint8Array(clip)], { type: 'audio/ogg' }), 'meeting.ogg');
        form.append('model', model);
        form.append('response_format', 'verbose_json');
        form.append('timestamp_granularities[]', 'segment');
        form.append('temperature', '0');
        if (language === 'en' || language === 'ta') form.append('language', language);
        let res: Response;
        try {
          res = await (this.o.fetchFn ?? fetch)('https://api.groq.com/openai/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form, signal: AbortSignal.timeout(120_000) });
        } catch {
          last = last instanceof Limited ? last : new Error('The speech service could not be reached');
          continue;
        }
        if (res.ok) {
          const j = (await res.json()) as { language?: string; segments?: Array<{ start: number; end: number; text: string; no_speech_prob?: number; avg_logprob?: number }> };
          if (!Array.isArray(j.segments)) throw new Error('The speech service sent an unexpected answer');
          // Whisper invents text for silence: leave out what it does not believe itself
          const lines = j.segments.filter((s) => s.text.trim() && !((s.no_speech_prob ?? 0) > 0.6 && (s.avg_logprob ?? 0) < -0.7)).map((s) => ({ start: s.start, end: s.end, text: s.text.trim() }));
          const lang = (j.language ?? '').toLowerCase();
          return { lines, language: LANGUAGE[lang] ?? lang };
        }
        if (res.status === 429) {
          const sec = Number(res.headers.get('retry-after'));
          last = new Limited(Math.max(5_000, Number.isFinite(sec) && sec > 0 ? sec * 1000 : 60_000));
          break; // the limit belongs to the whole account: try the other model, not every key
        }
        if (!(last instanceof Limited)) last = new Error(`The speech service had a problem (status ${res.status})`);
        if (res.status === 400 || res.status === 413) break;
      }
    }
    throw last;
  }
}
