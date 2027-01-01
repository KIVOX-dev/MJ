import type { Settings } from '../api';
import { finishAudio, putPart } from './api';

/**
 * Records a meeting and sends it to MJ in small pieces while it is still running. Every piece is first saved on this device (IndexedDB) and only
 * removed after the server has confirmed it, so a lost connection, a closed app or a crash costs at most the last few seconds.
 * It lives outside React, so a recording goes on while other screens of the app are open.
 */
const PIECE_MS = 10_000;
const FILE_PIECE = 1_500_000;
export const MAX_FILE_BYTES = 200_000_000;

interface Job {
  meetingId: string;
  /** Number of pieces per recording session. Every pause by the system or restart of the app begins a new session. */
  segments: number[];
  /** Nothing more will be recorded: send the rest and start the transcription. */
  finished: boolean;
}
export interface RecorderState {
  meetingId: string;
  kind: 'recording' | 'upload';
  phase: 'recording' | 'paused' | 'interrupted' | 'sending' | 'error';
  seconds: number;
  sent: number;
  total: number;
  message: string;
}

// ---- storage on this device ----
const open = (): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    const r = indexedDB.open('mj-meetings', 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('jobs', { keyPath: 'meetingId' });
      r.result.createObjectStore('pieces');
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
let dbp: Promise<IDBDatabase> | undefined;
async function db<T>(store: 'jobs' | 'pieces', mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const d = await (dbp ??= open());
  return new Promise((resolve, reject) => {
    const tx = d.transaction(store, mode);
    const r = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(r.result);
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('storage'));
  });
}
const pieceKey = (m: string, s: number, p: number) => `${m}/${s}/${String(p).padStart(6, '0')}`;
const range = (m: string) => IDBKeyRange.bound(`${m}/`, `${m}/\uffff`);

// ---- state ----
let state: RecorderState | null = null;
const listeners = new Set<() => void>();
const set = (p: Partial<RecorderState> | null) => {
  state = p === null ? null : { ...(state as RecorderState), ...p };
  listeners.forEach((l) => l());
};
export const getRecorder = () => state;
export const subscribeRecorder = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};
/** True while leaving the page would lose something. */
const busy = () => !!state && (state.phase === 'recording' || state.phase === 'paused' || (state.kind === 'upload' && state.phase === 'sending'));

let job: Job | null = null;
let rec: MediaRecorder | null = null;
let stream: MediaStream | null = null;
let settings: Settings;
let saving: Promise<unknown> = Promise.resolve();
let sending = false;
let activeMs = 0;
let since = 0;
let clockTimer: ReturnType<typeof setInterval> | undefined;
let lock: { release(): Promise<void> } | null = null;
let cancelled = false;

async function keepAwake(on: boolean) {
  try {
    if (!on) {
      await lock?.release();
      lock = null;
    } else if (document.visibilityState === 'visible') {
      lock = (await (navigator as unknown as { wakeLock?: { request(t: 'screen'): Promise<typeof lock> } }).wakeLock?.request('screen')) ?? null;
    }
  } catch {
    /* not supported: the screen may switch off */
  }
}
if (typeof window !== 'undefined') {
  document.addEventListener('visibilitychange', () => state?.phase === 'recording' && void keepAwake(true));
  window.addEventListener('online', () => void pump());
  window.addEventListener('beforeunload', (e) => {
    if (busy()) e.preventDefault();
  });
}

const mimeType = () => ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'].find((m) => MediaRecorder.isTypeSupported(m));
const clockNow = () => Math.floor((activeMs + (since ? Date.now() - since : 0)) / 1000);
function tick(run: boolean) {
  if (run) since = Date.now();
  else if (since) {
    activeMs += Date.now() - since;
    since = 0;
  }
  clearInterval(clockTimer);
  if (run) clockTimer = setInterval(() => set({ seconds: clockNow() }), 500);
  set({ seconds: clockNow() });
}

async function openMic(): Promise<MediaStream> {
  try {
    // Noise suppression stays on, but echo cancellation is off: it can erase people who talk at the same time.
    return await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: false, noiseSuppression: true, autoGainControl: true } });
  } catch (e) {
    const n = (e as Error).name;
    throw new Error(
      n === 'NotAllowedError' ? 'The microphone is blocked. Allow it for MJ in your browser or phone settings, then try again.' : n === 'NotFoundError' ? 'No microphone was found on this device.' : 'The microphone could not be opened. Another app may be using it.',
    );
  }
}

/** Starts a new recording session inside the current meeting. */
async function startSession() {
  stream = await openMic();
  const j = job!;
  const index = j.segments.push(0) - 1;
  await db('jobs', 'readwrite', (s) => s.put(j));
  const mime = mimeType();
  const r = new MediaRecorder(stream, { ...(mime ? { mimeType: mime } : {}), audioBitsPerSecond: 32_000 });
  rec = r;
  r.ondataavailable = (e) => {
    if (!e.data.size || job !== j) return;
    const part = j.segments[index]!++;
    // one after the other, so that the piece is on the device before the count that mentions it
    saving = saving
      .then(() => db('pieces', 'readwrite', (s) => s.put(e.data, pieceKey(j.meetingId, index, part))))
      .then(() => db('jobs', 'readwrite', (s) => s.put(j)))
      .then(() => {
        set({ total: (state?.total ?? 0) + 1 });
        void pump();
      })
      .catch(() => set({ message: 'This device is out of storage space. Stop the recording to keep what was saved.' }));
  };
  // A phone call or another app can take the microphone away.
  stream.getAudioTracks()[0]!.onended = () => {
    if (rec !== r) return;
    void endSession().then(() => set({ phase: 'interrupted', message: 'The microphone was taken by another app. What was recorded is safe. Tap Resume to go on.' }));
  };
  r.start(PIECE_MS);
  tick(true);
  void keepAwake(true);
  set({ phase: 'recording', message: '' });
}
async function endSession() {
  const r = rec;
  rec = null;
  tick(false);
  void keepAwake(false);
  if (r && r.state !== 'inactive') {
    await new Promise<void>((done) => {
      r.onstop = () => done();
      r.stop(); // delivers the last piece first
    });
  }
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  await saving;
}

export async function startMeetingRecording(s: Settings, meetingId: string) {
  if (state) throw new Error('Another recording is still being saved.');
  settings = s;
  cancelled = false;
  activeMs = 0;
  since = 0;
  job = { meetingId, segments: [], finished: false };
  state = { meetingId, kind: 'recording', phase: 'paused', seconds: 0, sent: 0, total: 0, message: '' };
  try {
    await startSession();
  } catch (e) {
    job = null;
    void db('jobs', 'readwrite', (x) => x.delete(meetingId)).catch(() => undefined);
    set(null);
    throw e;
  }
}
/** Checks microphone permission before a meeting is created, so that a refusal leaves nothing behind. */
export async function checkMic() {
  (await openMic()).getTracks().forEach((t) => t.stop());
}
export function pauseRecording() {
  if (rec?.state !== 'recording') return;
  rec.requestData();
  rec.pause();
  tick(false);
  void keepAwake(false);
  set({ phase: 'paused' });
}
export async function resumeRecording() {
  if (rec?.state === 'paused') {
    rec.resume();
    tick(true);
    void keepAwake(true);
    return set({ phase: 'recording', message: '' });
  }
  await startSession();
}
export async function stopRecording() {
  await endSession();
  if (!job) return;
  job.segments = job.segments.filter((_, i, a) => i < a.length - 1 || a[i]! > 0); // a last session without any sound piece
  job.finished = true;
  await db('jobs', 'readwrite', (s) => s.put(job!));
  set({ phase: 'sending', message: '' });
  void pump();
}

async function forget(meetingId: string) {
  await db('pieces', 'readwrite', (s) => s.delete(range(meetingId)));
  await db('jobs', 'readwrite', (s) => s.delete(meetingId));
}
/** Stops and removes what is on this device (the meeting was deleted). */
export async function discardLocal(meetingId: string) {
  if (state?.meetingId === meetingId) {
    cancelled = true;
    job = null;
    await endSession();
    set(null);
  }
  await forget(meetingId).catch(() => undefined);
}

const wait = (ms: number) =>
  new Promise<void>((r) => {
    const t = setTimeout(r, ms);
    window.addEventListener('online', () => (clearTimeout(t), r()), { once: true });
  });

/** Sends saved pieces in order until nothing is left, then hands the meeting over for transcription. */
async function pump() {
  if (sending || !job || state?.kind !== 'recording') return;
  sending = true;
  const j = job;
  let delay = 2000;
  try {
    while (job === j) {
      const keys = (await db('pieces', 'readonly', (s) => s.getAllKeys(range(j.meetingId), 1))) as string[];
      const key = keys[0];
      if (!key) {
        if (!j.finished) return;
        const out = await finishAudio(settings, j.meetingId, j.segments.map((parts, index) => ({ index, parts })).filter((x) => x.parts > 0)).catch((e: Error) => e);
        if (job !== j) return;
        if (out instanceof Error) {
          set({ message: out.message });
          await wait(delay);
          delay = Math.min(delay * 2, 30_000);
          continue;
        }
        if (!out.queued) return set({ phase: 'error', message: 'Some parts of this recording are missing on the server.' });
        await forget(j.meetingId);
        job = null;
        return set(null);
      }
      const blob = await db<Blob>('pieces', 'readonly', (s) => s.get(key));
      const [, seg, part] = key.split('/');
      const r = await putPart(settings, j.meetingId, Number(seg), Number(part), blob);
      if (job !== j) return;
      if (r.ok) {
        await db('pieces', 'readwrite', (s) => s.delete(key));
        delay = 2000;
        set({ sent: (state?.sent ?? 0) + 1, ...(state?.phase === 'interrupted' ? {} : { message: '' }) });
      } else if (r.fatal) {
        return set({ message: r.message, ...(state?.phase === 'sending' ? { phase: 'error' as const } : {}) });
      } else {
        set({ message: r.message });
        await wait(delay);
        delay = Math.min(delay * 2, 30_000);
      }
    }
  } catch {
    set({ message: 'The saved recording could not be read on this device.' });
  } finally {
    sending = false;
  }
}
export const retrySending = () => {
  if (state?.phase === 'error') set({ phase: 'sending', message: '' });
  void pump();
};

/** After the app was closed: picks up a recording that was not completely sent. An unfinished one waits for Resume or Stop. */
export async function restoreRecording(s: Settings) {
  if (state || typeof indexedDB === 'undefined') return;
  const saved = ((await db('jobs', 'readonly', (x) => x.getAll()).catch(() => [])) as Job[])[0];
  if (!saved || state) return;
  settings = s;
  cancelled = false;
  job = saved;
  const left = ((await db('pieces', 'readonly', (x) => x.count(range(saved.meetingId))).catch(() => 0)) as number) ?? 0;
  const total = saved.segments.reduce((a, b) => a + b, 0);
  activeMs = (total * PIECE_MS) | 0;
  since = 0;
  state = {
    meetingId: saved.meetingId, kind: 'recording', phase: saved.finished ? 'sending' : 'interrupted', seconds: clockNow(), sent: total - left, total,
    message: saved.finished ? '' : 'The app was closed while recording. What was recorded is safe. Resume, or stop to save it.',
  };
  set({});
  void pump();
}

/** Uploads an existing audio file in pieces. Pieces that already arrived are recognised by the server. */
export async function uploadFile(s: Settings, meetingId: string, file: File) {
  if (state) throw new Error('Another recording is still being saved.');
  cancelled = false;
  const total = Math.ceil(file.size / FILE_PIECE);
  state = { meetingId, kind: 'upload', phase: 'sending', seconds: 0, sent: 0, total, message: '' };
  set({});
  let delay = 2000;
  for (let p = 0; p < total && !cancelled; ) {
    const r = await putPart(s, meetingId, 0, p, file.slice(p * FILE_PIECE, (p + 1) * FILE_PIECE));
    if (cancelled) return;
    if (r.ok) {
      p++;
      delay = 2000;
      set({ sent: p, message: '' });
    } else if (r.fatal) {
      set(null);
      throw new Error(r.message);
    } else {
      set({ message: r.message });
      await wait(delay);
      delay = Math.min(delay * 2, 30_000);
    }
  }
  if (cancelled) return;
  try {
    const out = await finishAudio(s, meetingId, [{ index: 0, parts: total }]);
    if (!out.queued) throw new Error('Some parts of the file did not arrive. Please choose the file again.');
  } finally {
    set(null);
  }
}
