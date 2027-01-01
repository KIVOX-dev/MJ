import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { SpeechServiceTranscriber, type Cutter } from '../src/modules/business/speech.transcriber';

const M = 'a'.repeat(24);
const ok = (text: string, extra = {}) => new Response(JSON.stringify({ language: 'English', segments: [{ start: 1, end: 4, text: ` ${text} `, no_speech_prob: 0.01, avg_logprob: -0.2, ...extra }] }));
function setup(replies: Array<() => Response>, clips = 2, duration = 430) {
  let dir = '';
  const cut = vi.fn<Cutter>(async (_f, d) => {
    dir = d;
    const files = Array.from({ length: clips }, (_, i) => path.join(d, `clip${i}.ogg`));
    for (const f of files) await writeFile(f, 'x');
    return { clips: files, duration };
  });
  const fetchFn = vi.fn(async () => (replies.shift() ?? (() => ok('more')))());
  const open = vi.fn(async () => ({ stream: Readable.from([Buffer.from('audio')]), mime: 'audio/webm' }));
  const sleep = vi.fn(async () => undefined);
  const t = new SpeechServiceTranscriber({ apiKeys: ['k1', 'k2'], open, cut, fetchFn: fetchFn as unknown as typeof fetch, sleep, maxWaitMs: 60_000 });
  return { t, cut, open, fetchFn, sleep, dir: () => dir };
}
const wait = async () => undefined;
const at = (offset: number, language = 'auto') => ({ meetingId: M, segment: 0, offset, language });

describe('meeting transcription with the speech service', () => {
  it('works through the clips, keeps times relative to the recording and prepares the audio once', async () => {
    const s = setup([() => ok('Hello'), () => ok('Goodbye')]);
    const a = await s.t.transcribe(at(0), wait);
    expect(a).toMatchObject({ done: false, nextOffset: 300, language: 'en', speakers: [], lines: [{ start: 1, end: 4, text: 'Hello', speaker: null }] });
    const b = await s.t.transcribe(at(a.nextOffset), wait);
    expect(b).toMatchObject({ done: true, duration: 430, lines: [{ start: 301, end: 304, text: 'Goodbye' }] });
    expect(s.open).toHaveBeenCalledTimes(1);
    expect(existsSync(s.dir())).toBe(false); // nothing of the recording is left on disk
  });
  it('continues in the middle after a restart', async () => {
    const s = setup([() => ok('Later')]);
    expect((await s.t.transcribe(at(300), wait)).lines[0]!.start).toBe(301);
  });
  it('tries the second model and then waits when the allowance is used up', async () => {
    const limited = () => new Response('{}', { status: 429, headers: { 'retry-after': '30' } });
    const s = setup([limited, limited, () => ok('Finally')]);
    const onWait = vi.fn(async () => undefined);
    expect((await s.t.transcribe(at(0), onWait)).lines[0]!.text).toBe('Finally');
    expect(s.fetchFn).toHaveBeenCalledTimes(3);
    expect(s.sleep).toHaveBeenCalledTimes(2);
    expect(onWait).toHaveBeenCalledTimes(2);
  });
  it('gives up waiting in the end, cleans up and stops when the meeting was deleted', async () => {
    const limited = () => new Response('{}', { status: 429, headers: { 'retry-after': '40' } });
    const s = setup(Array.from({ length: 20 }, () => limited));
    await expect(s.t.transcribe(at(0), wait)).rejects.toThrow('limit');
    expect(existsSync(s.dir())).toBe(false);
    const d = setup([limited, limited]);
    await expect(d.t.transcribe(at(0), async () => Promise.reject(new Error('lost')))).rejects.toThrow('lost');
  });
  it('leaves out text invented for silence and sends the chosen language', async () => {
    const s = setup([() => ok('Thank you for watching', { no_speech_prob: 0.9, avg_logprob: -1.1 })], 1, 20);
    const r = await s.t.transcribe(at(0, 'ta'), wait);
    expect(r).toMatchObject({ done: true, lines: [], duration: 20 });
    const form = (s.fetchFn.mock.calls[0] as unknown as [string, { body: FormData }])[1].body;
    expect(form.get('language')).toBe('ta');
  });
});
