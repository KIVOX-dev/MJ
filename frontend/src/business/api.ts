import { call, type Settings } from '../api';

export type Status = 'recording' | 'uploading' | 'queued' | 'transcribing' | 'analysing' | 'completed' | 'failed';
export interface Client {
  id: string;
  name: string;
  company: string;
  email: string;
  phone: string;
  notes: string;
  createdAt: string;
  meetings?: number;
  lastMeeting?: string | null;
  openActions?: number;
}
export type ClientInput = Pick<Client, 'name' | 'company' | 'email' | 'phone' | 'notes'>;
export interface Meeting {
  id: string;
  clientId: string;
  clientName?: string;
  title: string;
  date: string;
  source: 'recording' | 'upload';
  language: string;
  status: Status;
  segments: Array<{ index: number; parts: number; mime: string; bytes: number }>;
  durationSec?: number;
  failedStage?: string;
  error?: string;
  summary?: string;
}
export interface Quoted {
  text: string;
  quote: string;
}
export interface Report {
  summary: string;
  questions_answers: Array<{ question: string; answer: string }>;
  decisions: Quoted[];
  budget: Quoted[];
  timeline: Quoted[];
  [list: string]: unknown;
}
export type ActionStatus = 'open' | 'in_progress' | 'done';
export interface Action {
  id: string;
  clientId: string;
  clientName?: string;
  meetingId: string | null;
  task: string;
  owner: string;
  due: string;
  related: string;
  status: ActionStatus;
}
export interface Transcript {
  engine: string;
  language: string;
  complete: boolean;
  speakers: Array<{ id: string; name: string }>;
  lines: Array<{ start: number; end: number; text: string; speaker: string; detected: string }>;
  doneSec: number;
}
export interface MeetingDetail {
  meeting: Meeting;
  client: Pick<Client, 'id' | 'name' | 'company'>;
  transcript: Transcript | null;
  report: { data: Report; editedAt: string | null } | null;
  actions: Action[];
}

const b = '/api/business';
const send = (method: string, body?: unknown): RequestInit => ({ method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const enc = encodeURIComponent;

export const engineStatus = (s: Settings) => call<{ transcriber: 'ready' | 'unreachable' | 'not_configured' }>(s, `${b}/status`);
export const listClients = (s: Settings, q = '') => call<{ clients: Client[] }>(s, `${b}/clients?q=${enc(q)}`).then((r) => r.clients);
export const createClient = (s: Settings, c: Partial<ClientInput>) => call<Client>(s, `${b}/clients`, send('POST', c));
export const getClient = (s: Settings, id: string) => call<{ client: Client; meetings: Meeting[]; actions: Action[] }>(s, `${b}/clients/${id}`);
export const updateClient = (s: Settings, id: string, c: Partial<ClientInput>) => call<Client>(s, `${b}/clients/${id}`, send('PATCH', c));
export const deleteClient = (s: Settings, id: string) => call(s, `${b}/clients/${id}`, send('DELETE'));

export const listMeetings = (s: Settings, f: { client?: string; q?: string; from?: string; to?: string }) =>
  call<{ meetings: Meeting[] }>(s, `${b}/meetings?${new URLSearchParams(Object.entries(f).filter(([, v]) => v) as [string, string][])}`).then((r) => r.meetings);
export const createMeeting = (s: Settings, m: { requestId: string; clientId: string; title: string; date: string; source: 'recording' | 'upload'; language: string; consent: true }) => call<Meeting>(s, `${b}/meetings`, send('POST', m));
export const getMeeting = (s: Settings, id: string) => call<MeetingDetail>(s, `${b}/meetings/${id}`);
export const updateMeeting = (s: Settings, id: string, c: { title?: string; date?: string }) => call<Meeting>(s, `${b}/meetings/${id}`, send('PATCH', c));
export const deleteMeeting = (s: Settings, id: string) => call(s, `${b}/meetings/${id}`, send('DELETE'));
export const finishAudio = (s: Settings, id: string, segments: Array<{ index: number; parts: number }>) =>
  call<{ queued: boolean; missing: Array<{ segment: number; part: number }> }>(s, `${b}/meetings/${id}/finish`, send('POST', { segments }));
export const retryMeeting = (s: Settings, id: string) => call<Meeting>(s, `${b}/meetings/${id}/retry`, send('POST'));
export const reanalyse = (s: Settings, id: string) => call<Meeting>(s, `${b}/meetings/${id}/reanalyse`, send('POST'));
export const correctSpeakers = (s: Settings, id: string, c: { rename?: Record<string, string>; add?: string; lines?: Array<{ index: number; speaker: string }> }) =>
  call<Transcript>(s, `${b}/meetings/${id}/speakers`, send('PATCH', c));
export const editReport = (s: Settings, id: string, c: Partial<Report>) => call<{ data: Report; editedAt: string }>(s, `${b}/meetings/${id}/report`, send('PATCH', c));

export const listActions = (s: Settings, open: boolean) => call<{ actions: Action[] }>(s, `${b}/actions${open ? '?open=1' : ''}`).then((r) => r.actions);
export const createAction = (s: Settings, a: { clientId: string; meetingId?: string; task: string; owner?: string; due?: string }) => call<Action>(s, `${b}/actions`, send('POST', a));
export const updateAction = (s: Settings, id: string, c: Partial<Pick<Action, 'task' | 'owner' | 'due' | 'status'>>) => call<Action>(s, `${b}/actions/${id}`, send('PATCH', c));
export const deleteAction = (s: Settings, id: string) => call(s, `${b}/actions/${id}`, send('DELETE'));

/** Sends one piece of audio. `fatal` means that trying again will not help. */
export async function putPart(s: Settings, id: string, segment: number, part: number, data: Blob): Promise<{ ok: true } | { ok: false; fatal: boolean; message: string }> {
  try {
    const res = await fetch(`${s.url}${b}/meetings/${id}/audio/${segment}/${part}`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${s.token}` }, body: data });
    if (res.ok) return { ok: true };
    const j = (await res.json().catch(() => ({}))) as { error?: string };
    const fatal = [400, 401, 404, 409, 413].includes(res.status);
    return { ok: false, fatal, message: res.status === 401 ? 'The access token was not accepted. Check it in Settings.' : fatal && j.error ? j.error : 'The server is busy. Trying again...' };
  } catch {
    return { ok: false, fatal: false, message: 'No connection. The recording is safe on this device and will be sent when you are back online.' };
  }
}
export async function fetchAudio(s: Settings, id: string, segment: number): Promise<Blob> {
  const res = await fetch(`${s.url}${b}/meetings/${id}/audio/${segment}`, { headers: { Authorization: `Bearer ${s.token}` } });
  if (!res.ok) throw new Error('The recording could not be loaded.');
  return res.blob();
}
