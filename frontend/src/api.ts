// The app only talks to the MJ backend (or any server with the same endpoints). Never call AI providers from the browser.
export interface Settings {
  url: string;
  token: string;
}
export interface Attachment {
  name: string;
  mime: string;
  /** The file as base64. */
  data: string;
}
export interface Msg {
  id: string;
  role: 'user' | 'assistant' | 'error';
  text: string;
  at: number;
  /** Files shown on a message the user sent (photo thumbnail or file name). */
  files?: Array<{ name: string; mime: string; preview?: string }>;
}
export interface Session {
  id: string;
  title: string;
  updatedAt: string;
}
/** Personal and Business Mode have separate chats, instructions and memory on the server. */
export type Mode = 'personal' | 'business';
export type Category = 'reminder' | 'alert' | 'news' | 'system';
export interface NotificationItem {
  id: string;
  title: string;
  body: string;
  url: string;
  category: Category;
  reminderId?: string;
  read: boolean;
  createdAt: string;
}
export interface PushStatus {
  enabled: boolean;
  publicKey?: string;
  subscriptions: number;
  unread: number;
}
export type Prefs = Record<Category, boolean>;

const KEY = 'mj.settings';
const env = import.meta.env as Record<string, string | undefined>;

export function loadSettings(): Settings {
  let saved: Partial<Settings> = {};
  try {
    saved = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Settings>;
  } catch {
    /* storage unavailable: fall back to defaults */
  }
  // The URL is never taken from the build: empty means this site's own /api (forwarded to the backend by vercel.json), which avoids CORS blocks.
  return { url: (saved.url ?? '').replace(/\/+$/, ''), token: saved.token ?? env.VITE_API_TOKEN ?? '' };
}

export function saveSettings(s: Settings): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ url: s.url.trim().replace(/\/+$/, ''), token: s.token.trim() }));
  } catch {
    /* ignore */
  }
}

/** status 0 means that the server could not be reached at all. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}
/** Did the server itself answer (even with an error)? Then the app is not offline. */
export const serverAnswered = (e: unknown) => e instanceof ApiError && e.status > 0 && ![502, 504].includes(e.status);

/** Codes the server uses, in words. */
const CODES: Record<string, string> = {
  unknown_session: 'This chat is not on the server. Please open another chat or start a new one.',
  not_found: 'The server does not have this feature yet. It may need an update.',
};

export async function call<T>(s: Settings, path: string, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${s.url}${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}), Authorization: `Bearer ${s.token}` },
    });
  } catch {
    throw new ApiError('Cannot reach the server. Check your connection and the backend URL.', 0);
  }
  if (res.status === 401) throw new ApiError('The access token was not accepted. Check it in Settings.', 401);
  if (res.status === 429) throw new ApiError('Too many requests. Please wait a moment.', 429);
  if (res.status === 503) throw new ApiError('That feature is not switched on at the server yet.', 503);
  if (res.status === 400 || res.status === 404 || res.status === 409) {
    const j = (await res.json().catch(() => ({}))) as { error?: string };
    const code = j.error && /^[a-z]+(_[a-z]+)*$/.test(j.error);
    throw new ApiError((code ? CODES[j.error!] : j.error && j.error.length < 300 ? j.error : undefined) ?? 'That request was not accepted.', res.status);
  }
  if (!res.ok) throw new ApiError(`The server had a problem (${res.status}). Please try again.`, res.status);
  return (await res.json()) as T;
}

const post = (body: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(body) });
const sid = (id: string) => (id === 'main' ? '' : `&session_id=${encodeURIComponent(id)}`);

// ---- chat ----
export async function sendChat(s: Settings, text: string, sessionId: string, attachments: Attachment[] = [], opts: { voice?: boolean } = {}): Promise<string> {
  const j = await call<{ reply?: string; answer?: string }>(
    s,
    '/api/chat',
    post({ query: text, ...(sessionId !== 'main' ? { session_id: sessionId } : {}), ...(attachments.length ? { attachments } : {}), ...(opts.voice ? { voice: true } : {}) }),
  );
  const reply = j.reply ?? j.answer;
  if (typeof reply !== 'string') throw new Error('The server sent an unexpected reply.');
  return reply;
}

export async function loadHistory(s: Settings, sessionId: string): Promise<Array<{ role: 'user' | 'assistant'; text: string }>> {
  const j = await call<{ messages?: Array<{ role: 'user' | 'assistant'; text: string }> }>(s, `/api/history?limit=60${sid(sessionId)}`);
  return j.messages ?? [];
}

// ---- chats (sessions) ----
const inMode = (m: Mode) => (m === 'business' ? '?mode=business' : '');
export async function listSessions(s: Settings, mode: Mode = 'personal'): Promise<Session[]> {
  try {
    return (await call<{ sessions?: Session[] }>(s, `/api/sessions${inMode(mode)}`)).sessions ?? [];
  } catch {
    return []; // a server without chat sessions still works with the single chat
  }
}
export const createSession = (s: Settings, mode: Mode = 'personal') => call<Session>(s, `/api/sessions${inMode(mode)}`, { method: 'POST' });
export const renameSession = (s: Settings, id: string, title: string) => call<{ ok: boolean }>(s, `/api/sessions/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ title }) });
export const deleteSession = (s: Settings, id: string) => call<{ ok: boolean }>(s, `/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });

// ---- mode ----
export const getMode = (s: Settings) => call<{ mode: Mode }>(s, '/api/mode');
export const saveMode = (s: Settings, mode: Mode) => call<{ mode: Mode }>(s, '/api/mode', { method: 'PUT', body: JSON.stringify({ mode }) });

// ---- voice ----
export async function transcribeAudio(s: Settings, audio: Blob, language = 'auto'): Promise<string> {
  let res: Response;
  try {
    res = await fetch(`${s.url}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': audio.type || 'audio/webm', Authorization: `Bearer ${s.token}`, ...(language !== 'auto' ? { 'X-Language': language } : {}) },
      body: audio,
    });
  } catch {
    throw new Error('Cannot reach the server. Check your connection and the backend URL.');
  }
  if (res.status === 401) throw new Error('The access token was not accepted. Check it in Settings.');
  if (res.status === 404) throw new Error('This server does not support voice messages.');
  if (!res.ok) throw new Error('I could not understand that recording. Please try again.');
  return String(((await res.json()) as { text?: string }).text ?? '').trim();
}

// ---- push notifications ----
export const getPushStatus = (s: Settings) => call<PushStatus>(s, '/api/push/status');
export const subscribePush = (s: Settings, subscription: unknown) => call<{ ok: boolean }>(s, '/api/push/subscribe', post({ subscription }));
export const unsubscribePush = (s: Settings, endpoint: string) => call<{ ok: boolean }>(s, '/api/push/unsubscribe', post({ endpoint }));
export const testPush = (s: Settings) => call<{ delivered: number }>(s, '/api/push/test', { method: 'POST' });
export const getPrefs = (s: Settings) => call<Prefs>(s, '/api/push/prefs');
export const setPrefs = (s: Settings, p: Partial<Prefs>) => call<Prefs>(s, '/api/push/prefs', post(p));
export const listNotifications = (s: Settings) => call<{ notifications: NotificationItem[]; unread: number }>(s, '/api/notifications?limit=40');
export const markRead = (s: Settings, ids?: string[]) => call<{ updated: number }>(s, '/api/notifications/read', post(ids ? { ids } : {}));
export const stopReminder = (s: Settings, id: string) => call<{ stopped: boolean }>(s, `/api/reminders/${encodeURIComponent(id)}/stop`, { method: 'POST' });

/** One short sentence of natural speech from the server (WAV). Throws "tts_terms_required" until the Groq model terms are accepted. */
export async function fetchSpeech(s: Settings, text: string, voice: string): Promise<Blob> {
  let res: Response;
  try {
    res = await fetch(`${s.url}/api/tts`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${s.token}` }, body: JSON.stringify({ text, voice }) });
  } catch {
    throw new Error('speech_failed');
  }
  if (res.status === 503) {
    const j = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(j.error === 'tts_terms_required' ? 'tts_terms_required' : 'speech_failed');
  }
  if (!res.ok) throw new Error('speech_failed');
  return res.blob();
}

/** Sends an email draft through the server (Brevo) after Sir taps Send. Subject and text may have been edited on the card. */
export const sendDraft = (s: Settings, id: string, edits?: { to?: string; subject?: string; body?: string }) =>
  call<{ sent_to: string }>(s, '/api/email/send', post({ draft_id: id, ...edits }));
/** The letterhead PDF of a draft, to check before sending. */
export async function draftFile(s: Settings, id: string, format: 'pdf' | 'word'): Promise<Blob> {
  const res = await fetch(`${s.url}/api/email/${encodeURIComponent(id)}/letterhead.${format === 'word' ? 'docx' : 'pdf'}`, { headers: { Authorization: `Bearer ${s.token}` } }).catch(() => {
    throw new ApiError('Cannot reach the server. Check your connection and the backend URL.', 0);
  });
  if (!res.ok) throw new ApiError(res.status === 404 ? 'This draft has expired. Ask me to draft it again.' : 'The file could not be opened. Please try again.', res.status);
  return res.blob();
}
export const discardDraft = (s: Settings, id: string) => call<{ discarded: boolean }>(s, '/api/email/discard', post({ draft_id: id }));
