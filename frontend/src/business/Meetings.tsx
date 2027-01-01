import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowLeft, Check, ChevronRight, Mic, Pause, Pencil, Play, Plus, RotateCcw, Square, Trash2, Upload, UserRound, X } from 'lucide-react';
import type { Settings } from '../api';
import * as api from './api';
import type { Action, Client, ClientInput, Meeting, MeetingDetail, Quoted, Report, Status } from './api';
import { MAX_FILE_BYTES, checkMic, discardLocal, getRecorder, pauseRecording, resumeRecording, retrySending, startMeetingRecording, stopRecording, subscribeRecorder, uploadFile } from './recorder';

type View = { at: 'home' } | { at: 'new'; clientId?: string } | { at: 'meeting'; id: string } | { at: 'client'; id: string };
type Tab = 'meetings' | 'clients' | 'actions';

export const useRecorder = () => useSyncExternalStore(subscribeRecorder, getRecorder);
export const hms = (s: number) => `${s >= 3600 ? `${Math.floor(s / 3600)}:` : ''}${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const day = (iso: string) => new Date(iso).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });
const message = (e: unknown) => (e as Error).message;
const NOT_SPECIFIED = 'Not specified in the meeting.';

const STATUS: Record<Status, string> = { recording: 'Recording', uploading: 'Uploading', queued: 'Queued', transcribing: 'Transcribing', analysing: 'Analysing', completed: 'Completed', failed: 'Failed' };
const StatusPill = ({ status }: { status: Status }) => <span className={`st st-${status}`}>{STATUS[status]}</span>;

/** Clients, meetings, recordings and reports: a full screen inside MJ's Business Mode. */
export function Meetings({ settings, onClose, openId }: { settings: Settings; onClose: () => void; openId?: string }) {
  const [stack, setStack] = useState<View[]>(() => [{ at: 'home' }, ...(openId ? [{ at: 'meeting' as const, id: openId }] : [])]);
  const [tab, setTab] = useState<Tab>('meetings');
  const view = stack[stack.length - 1]!;
  const go = (v: View) => setStack((s) => [...s, v]);
  const back = () => (stack.length > 1 ? setStack((s) => s.slice(0, -1)) : onClose());
  const replace = (v: View) => setStack((s) => [...s.slice(0, -1), v]);
  const title = view.at === 'home' ? 'Meetings' : view.at === 'new' ? 'New meeting' : view.at === 'client' ? 'Client' : 'Meeting';
  return (
    <section className="biz" role="dialog" aria-label="Meetings">
      <header className="biz-top">
        <button className="icon-btn" aria-label={stack.length > 1 ? 'Back' : 'Back to chat'} onClick={back}>
          <ArrowLeft size={22} />
        </button>
        <h2>{title}</h2>
        {view.at === 'home' && (
          <button className="biz-new" onClick={() => go({ at: 'new' })}>
            <Plus size={17} /> New meeting
          </button>
        )}
      </header>
      <div className="biz-body" key={`${stack.length}-${view.at}`}>
        {view.at === 'home' && <Home settings={settings} tab={tab} setTab={setTab} go={go} />}
        {view.at === 'new' && <NewMeeting settings={settings} clientId={view.clientId} onCreated={(id) => replace({ at: 'meeting', id })} />}
        {view.at === 'meeting' && <MeetingView settings={settings} id={view.id} onGone={back} openClient={(id) => go({ at: 'client', id })} />}
        {view.at === 'client' && <ClientView settings={settings} id={view.id} go={go} onGone={back} />}
      </div>
    </section>
  );
}

// ---- lists ----
function Home({ settings, tab, setTab, go }: { settings: Settings; tab: Tab; setTab: (t: Tab) => void; go: (v: View) => void }) {
  const [engine, setEngine] = useState('');
  useEffect(() => {
    void api.engineStatus(settings).then((r) => setEngine(r.transcriber)).catch(() => undefined);
  }, [settings]);
  return (
    <>
      <div className="tabs" role="tablist">
        {(['meetings', 'clients', 'actions'] as const).map((t) => (
          <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)}>
            {t === 'meetings' ? 'Meetings' : t === 'clients' ? 'Clients' : 'Action items'}
          </button>
        ))}
      </div>
      {(engine === 'not_configured' || engine === 'unreachable') && (
        <p className="warn">{engine === 'unreachable' ? 'The transcription service is not answering right now.' : 'The transcription service is not connected yet.'} You can still record: meetings are saved and wait in the queue.</p>
      )}
      {tab === 'meetings' && <MeetingList settings={settings} go={go} />}
      {tab === 'clients' && <ClientList settings={settings} go={go} />}
      {tab === 'actions' && <AllActions settings={settings} go={go} />}
    </>
  );
}

function MeetingRows({ rows, go, showClient }: { rows: Meeting[]; go: (v: View) => void; showClient?: boolean }) {
  return (
    <ul className="rows">
      {rows.map((m) => (
        <li key={m.id}>
          <button onClick={() => go({ at: 'meeting', id: m.id })}>
            <span className="row-main">
              <strong>{m.title}</strong>
              <small>
                {showClient && `${m.clientName} · `}
                {day(m.date)}
                {m.durationSec ? ` · ${hms(m.durationSec)}` : ''}
              </small>
              {m.summary && <span className="row-sum">{m.summary}</span>}
            </span>
            {m.status === 'completed' ? <ChevronRight size={18} /> : <StatusPill status={m.status} />}
          </button>
        </li>
      ))}
    </ul>
  );
}

/** Loads on every change of `key`, ignores replies that arrive too late, and can load again. */
function useLoad<T>(load: () => Promise<T>, key: string): { data?: T; error: string; reload: () => void } {
  const [data, setData] = useState<T>();
  const [error, setError] = useState('');
  const [n, setN] = useState(0);
  const fn = useRef(load);
  fn.current = load;
  useEffect(() => {
    let current = true;
    fn.current().then(
      (d) => current && (setData(d), setError('')),
      (e) => current && setError(message(e)),
    );
    return () => {
      current = false;
    };
  }, [key, n]);
  return { data, error, reload: useCallback(() => setN((x) => x + 1), []) };
}
const useSlow = (v: string) => {
  const [slow, setSlow] = useState(v);
  useEffect(() => {
    const t = setTimeout(() => setSlow(v), 300);
    return () => clearTimeout(t);
  }, [v]);
  return slow;
};
const Err = ({ text }: { text: string }) => (text ? <p className="note err" role="alert">{text}</p> : null);

function MeetingList({ settings, go }: { settings: Settings; go: (v: View) => void }) {
  const [f, setF] = useState({ q: '', client: '', from: '', to: '' });
  const q = useSlow(f.q);
  const clients = useLoad(() => api.listClients(settings), 'c');
  // the last day is included: the server takes everything before the day after it
  const end = f.to ? new Date(new Date(`${f.to}T00:00`).getTime() + 86_400_000).toISOString() : '';
  const list = useLoad(() => api.listMeetings(settings, { q, client: f.client, from: f.from && new Date(`${f.from}T00:00`).toISOString(), to: end }), JSON.stringify([q, f.client, f.from, f.to]));
  const filtered = !!(f.q || f.client || f.from || f.to);
  return (
    <>
      <div className="filters">
        <input type="search" placeholder="Search by title" aria-label="Search meetings by title" value={f.q} onChange={(e) => setF({ ...f, q: e.target.value })} />
        <select aria-label="Client" value={f.client} onChange={(e) => setF({ ...f, client: e.target.value })}>
          <option value="">All clients</option>
          {clients.data?.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
        <label>
          From <input type="date" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} />
        </label>
        <label>
          To <input type="date" value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} />
        </label>
      </div>
      <Err text={list.error} />
      {list.data?.length === 0 && <p className="empty-note">{filtered ? 'No meetings match.' : 'No meetings yet. Tap New meeting to record or upload one.'}</p>}
      {list.data && <MeetingRows rows={list.data} go={go} showClient />}
    </>
  );
}

function ClientList({ settings, go }: { settings: Settings; go: (v: View) => void }) {
  const [q, setQ] = useState('');
  const [adding, setAdding] = useState(false);
  const slow = useSlow(q);
  const list = useLoad(() => api.listClients(settings, slow), slow);
  if (adding)
    return (
      <ClientForm
        onCancel={() => setAdding(false)}
        onSave={async (c) => {
          const made = await api.createClient(settings, c);
          setAdding(false);
          list.reload();
          go({ at: 'client', id: made.id });
        }}
      />
    );
  return (
    <>
      <div className="filters">
        <input type="search" placeholder="Search clients" aria-label="Search clients" value={q} onChange={(e) => setQ(e.target.value)} />
        <button className="soft-btn" onClick={() => setAdding(true)}>
          <Plus size={16} /> New client
        </button>
      </div>
      <Err text={list.error} />
      {list.data?.length === 0 && <p className="empty-note">{q ? 'No clients match.' : 'No clients yet.'}</p>}
      <ul className="rows">
        {list.data?.map((c) => (
          <li key={c.id}>
            <button onClick={() => go({ at: 'client', id: c.id })}>
              <span className="row-main">
                <strong>{c.name}</strong>
                <small>
                  {c.company && `${c.company} · `}
                  {c.meetings} meeting{c.meetings === 1 ? '' : 's'}
                  {c.openActions ? ` · ${c.openActions} open` : ''}
                </small>
              </span>
              <ChevronRight size={18} />
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

function ClientForm({ value, onSave, onCancel }: { value?: Client; onSave: (c: ClientInput) => Promise<unknown>; onCancel: () => void }) {
  const [c, setC] = useState<ClientInput>({ name: value?.name ?? '', company: value?.company ?? '', email: value?.email ?? '', phone: value?.phone ?? '', notes: value?.notes ?? '' });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const field = (k: keyof ClientInput, label: string, type = 'text') => (
    <label className="field">
      {label}
      <input type={type} value={c[k]} required={k === 'name'} maxLength={k === 'phone' ? 40 : 120} onChange={(e) => setC({ ...c, [k]: e.target.value })} />
    </label>
  );
  return (
    <form
      className="card"
      onSubmit={(e) => {
        e.preventDefault();
        setBusy(true);
        onSave(c).catch((x) => setError(message(x))).finally(() => setBusy(false));
      }}
    >
      {field('name', 'Client name')}
      {field('company', 'Company')}
      {field('phone', 'Phone', 'tel')}
      {field('email', 'Email', 'email')}
      <label className="field">
        Notes
        <textarea rows={3} value={c.notes} maxLength={5000} onChange={(e) => setC({ ...c, notes: e.target.value })} />
      </label>
      <Err text={error} />
      <div className="btn-row">
        <button type="button" className="soft-btn" onClick={onCancel}>
          Cancel
        </button>
        <button className="primary" disabled={busy || !c.name.trim()}>
          Save client
        </button>
      </div>
    </form>
  );
}

function ClientView({ settings, id, go, onGone }: { settings: Settings; id: string; go: (v: View) => void; onGone: () => void }) {
  const d = useLoad(() => api.getClient(settings, id), id);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState('');
  if (!d.data) return d.error ? <Err text={d.error} /> : <p className="empty-note">Loading...</p>;
  const { client, meetings, actions } = d.data;
  const remove = async () => {
    if (!window.confirm(`Delete ${client.name} with all meetings, recordings, transcripts and reports? This cannot be undone.`)) return;
    try {
      for (const m of meetings) await discardLocal(m.id);
      await api.deleteClient(settings, id);
      onGone();
    } catch (e) {
      setError(message(e));
    }
  };
  if (editing) return <ClientForm value={client} onCancel={() => setEditing(false)} onSave={async (c) => (await api.updateClient(settings, id, c), setEditing(false), d.reload())} />;
  const open = actions.filter((a) => a.status !== 'done');
  const done = actions.filter((a) => a.status === 'done');
  return (
    <>
      <div className="biz-head">
        <div>
          <h3>{client.name}</h3>
          <p className="note">{[client.company, client.phone, client.email].filter(Boolean).join(' · ') || 'No contact details yet'}</p>
          {client.notes && <p className="pre">{client.notes}</p>}
        </div>
        <button className="icon-btn" aria-label="Edit client" onClick={() => setEditing(true)}>
          <Pencil size={18} />
        </button>
      </div>
      <button className="primary wide" onClick={() => go({ at: 'new', clientId: id })}>
        New meeting with {client.name}
      </button>
      <h4>Outstanding action items</h4>
      <ActionList settings={settings} items={open} onChange={d.reload} add={{ clientId: id }} />
      <h4>Meetings</h4>
      {meetings.length ? <MeetingRows rows={meetings} go={go} /> : <p className="note">No meetings yet.</p>}
      {done.length > 0 && (
        <>
          <h4>Finished action items</h4>
          <ActionList settings={settings} items={done} onChange={d.reload} />
        </>
      )}
      <Err text={error} />
      <button className="soft-btn danger" onClick={() => void remove()}>
        <Trash2 size={16} /> Delete client
      </button>
    </>
  );
}

// ---- action items ----
function AllActions({ settings, go }: { settings: Settings; go: (v: View) => void }) {
  const [all, setAll] = useState(false);
  const d = useLoad(() => api.listActions(settings, !all), String(all));
  const groups = new Map<string, Action[]>();
  for (const a of d.data ?? []) groups.set(a.clientId, [...(groups.get(a.clientId) ?? []), a]);
  return (
    <>
      <label className="check">
        <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> Show finished items too
      </label>
      <Err text={d.error} />
      {d.data?.length === 0 && <p className="empty-note">Nothing outstanding.</p>}
      {[...groups].map(([cid, items]) => (
        <div key={cid}>
          <button className="text-btn" onClick={() => go({ at: 'client', id: cid })}>
            {items[0]!.clientName} <ChevronRight size={15} />
          </button>
          <ActionList settings={settings} items={items} onChange={d.reload} />
        </div>
      ))}
    </>
  );
}

function ActionList({ settings, items, onChange, add }: { settings: Settings; items: Action[]; onChange: () => void; add?: { clientId: string; meetingId?: string } }) {
  const [edit, setEdit] = useState<{ id?: string; task: string; owner: string; due: string } | null>(null);
  const [error, setError] = useState('');
  const run = (p: Promise<unknown>) => p.then(() => (setError(''), setEdit(null), onChange()), (e) => setError(message(e)));
  const save = () => {
    const { id, task, owner, due } = edit!;
    return run(id ? api.updateAction(settings, id, { task, owner, due }) : api.createAction(settings, { ...add!, task, owner, due }));
  };
  const form = edit && (
    <form className="card" onSubmit={(e) => (e.preventDefault(), void save())}>
      <label className="field">
        Task
        <input autoFocus value={edit.task} maxLength={1000} onChange={(e) => setEdit({ ...edit, task: e.target.value })} />
      </label>
      <div className="btn-row">
        <label className="field">
          Responsible
          <input value={edit.owner} maxLength={120} onChange={(e) => setEdit({ ...edit, owner: e.target.value })} />
        </label>
        <label className="field">
          Due
          <input value={edit.due} maxLength={120} placeholder="e.g. 15 March" onChange={(e) => setEdit({ ...edit, due: e.target.value })} />
        </label>
      </div>
      <div className="btn-row">
        <button type="button" className="soft-btn" onClick={() => setEdit(null)}>
          Cancel
        </button>
        <button className="primary" disabled={!edit.task.trim()}>
          Save
        </button>
      </div>
    </form>
  );
  return (
    <div className="actions">
      {items.map((a) =>
        edit?.id === a.id ? (
          <div key={a.id}>{form}</div>
        ) : (
          <div key={a.id} className={`action ${a.status}`}>
            <div className="action-main">
              <strong>{a.task}</strong>
              <small>
                {a.owner || 'No one named'} · {a.due ? `Due: ${a.due}` : 'No due date given'}
                {a.related && ` · ${a.related}`}
              </small>
            </div>
            <select aria-label={`Status of ${a.task}`} value={a.status} onChange={(e) => void run(api.updateAction(settings, a.id, { status: e.target.value as Action['status'] }))}>
              <option value="open">Open</option>
              <option value="in_progress">In progress</option>
              <option value="done">Done</option>
            </select>
            <button className="mini" aria-label={`Edit ${a.task}`} onClick={() => setEdit({ id: a.id, task: a.task, owner: a.owner, due: a.due })}>
              <Pencil size={14} />
            </button>
            <button className="mini" aria-label={`Delete ${a.task}`} onClick={() => window.confirm('Delete this action item?') && void run(api.deleteAction(settings, a.id))}>
              <Trash2 size={14} />
            </button>
          </div>
        ),
      )}
      {!items.length && !edit && <p className="note">None.</p>}
      {edit && !edit.id && form}
      {add && !edit && (
        <button className="text-btn" onClick={() => setEdit({ task: '', owner: '', due: '' })}>
          <Plus size={15} /> Add action item
        </button>
      )}
      <Err text={error} />
    </div>
  );
}

// ---- new meeting ----
const localNow = () => {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};
const AUDIO = /\.(mp3|m4a|mp4|wav|webm|ogg|oga|opus|flac|aac)$/i;

function NewMeeting({ settings, clientId, onCreated }: { settings: Settings; clientId?: string; onCreated: (id: string) => void }) {
  const clients = useLoad(() => api.listClients(settings), 'c');
  const [f, setF] = useState({ clientId: clientId ?? '', newClient: '', title: '', date: localNow(), language: 'auto' });
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  // the same id for every attempt: pressing the button again after a lost reply does not make a second meeting
  const ids = useRef({ recording: crypto.randomUUID(), upload: crypto.randomUUID() });
  const rec = useRecorder();
  const adding = f.clientId === 'new' || clients.data?.length === 0;
  const ready = consent && !busy && !rec && (adding ? !!f.newClient.trim() : !!f.clientId) && !!f.date;

  const create = async (source: 'recording' | 'upload') => {
    let cid = f.clientId;
    if (adding) {
      cid = (await api.createClient(settings, { name: f.newClient })).id;
      setF((x) => ({ ...x, clientId: cid }));
      clients.reload();
    }
    return api.createMeeting(settings, { requestId: ids.current[source], clientId: cid, title: f.title.trim() || `Meeting on ${day(f.date)}`, date: new Date(f.date).toISOString(), source, language: f.language, consent: true });
  };
  const run = async (fn: () => Promise<string>) => {
    setBusy(true);
    setError('');
    try {
      onCreated(await fn());
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  };
  const record = () =>
    run(async () => {
      await checkMic();
      const m = await create('recording');
      await startMeetingRecording(settings, m.id);
      return m.id;
    });
  const upload = (file?: File) => {
    if (fileRef.current) fileRef.current.value = '';
    if (!file) return;
    if (!file.type.startsWith('audio/') && !AUDIO.test(file.name)) return setError('Please choose an audio file (MP3, M4A, WAV, WebM, OGG or FLAC).');
    if (file.size > MAX_FILE_BYTES) return setError('That file is larger than 200 MB.');
    void run(async () => {
      const m = await create('upload');
      void uploadFile(settings, m.id, file).catch((e) => window.alert(message(e)));
      return m.id;
    });
  };
  const canRecord = typeof MediaRecorder !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;
  return (
    <div className="card">
      {rec && <p className="warn">Another meeting is still being recorded or sent. Finish it first.</p>}
      <label className="field">
        Client
        {clients.data?.length !== 0 && (
          <select value={f.clientId} onChange={(e) => setF({ ...f, clientId: e.target.value })}>
            <option value="">Choose a client</option>
            {clients.data?.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
                {c.company && ` (${c.company})`}
              </option>
            ))}
            <option value="new">+ New client</option>
          </select>
        )}
      </label>
      {adding && (
        <label className="field">
          New client name
          <input value={f.newClient} maxLength={120} onChange={(e) => setF({ ...f, newClient: e.target.value })} />
        </label>
      )}
      <label className="field">
        Meeting title
        <input value={f.title} maxLength={160} placeholder="e.g. Website requirements" onChange={(e) => setF({ ...f, title: e.target.value })} />
      </label>
      <div className="stack">
        <label className="field">
          Date and time
          <input type="datetime-local" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} />
        </label>
        <label className="field">
          Language
          <select value={f.language} onChange={(e) => setF({ ...f, language: e.target.value })}>
            <option value="auto">Detect</option>
            <option value="en">English</option>
            <option value="ta">Tamil</option>
          </select>
        </label>
      </div>
      <label className="check consent">
        <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
        <span>Everyone in this meeting has been told that it is recorded, and that the recording is sent to an outside speech service to be written down, and has agreed.</span>
      </label>
      <Err text={error || clients.error} />
      <input ref={fileRef} type="file" hidden accept="audio/*,.mp3,.m4a,.wav,.webm,.ogg,.opus,.flac,.aac" onChange={(e) => upload(e.target.files?.[0])} />
      <div className="btn-row">
        {canRecord && (
          <button className="primary rec-start" disabled={!ready} onClick={() => void record()}>
            <Mic size={18} /> Record
          </button>
        )}
        <button className="soft-btn tall" disabled={!ready} onClick={() => fileRef.current?.click()}>
          <Upload size={17} /> Upload audio
        </button>
      </div>
      <p className="note small">Keep MJ open and the screen on while recording. Phones stop the microphone when the screen is locked or another app is used.</p>
    </div>
  );
}

// ---- one meeting ----
const STEPS: Status[] = ['queued', 'transcribing', 'analysing', 'completed'];

function RecorderPanel({ meetingId, onDone }: { meetingId: string; onDone: () => void }) {
  const r = useRecorder();
  const [error, setError] = useState('');
  const was = useRef(false);
  const mine = r?.meetingId === meetingId;
  useEffect(() => {
    if (was.current && !mine) onDone();
    was.current = mine;
  }, [mine, onDone]);
  if (!r || !mine) return null;
  const act = (fn: () => void | Promise<void>) => () => void Promise.resolve().then(fn).then(() => setError(''), (e) => setError(message(e)));
  const sending = r.phase === 'sending' || r.phase === 'error';
  return (
    <div className={`recorder ${r.phase}`}>
      {r.kind === 'recording' && (
        <div className="rec-time" role="timer">
          {r.phase === 'recording' && <span className="rec-dot" />}
          {hms(r.seconds)}
        </div>
      )}
      <p className="rec-state" role="status">
        {r.phase === 'recording' ? 'Recording' : r.phase === 'paused' ? 'Paused' : r.phase === 'interrupted' ? 'Interrupted' : r.phase === 'error' ? 'Sending stopped' : `Uploading ${r.total ? Math.round((r.sent / r.total) * 100) : 0}%`}
      </p>
      {sending && <progress max={r.total || 1} value={r.sent} />}
      {(r.message || error) && <p className="note">{error || r.message}</p>}
      <div className="rec-ctl">
        {r.phase === 'recording' && (
          <button className="soft-btn" onClick={act(pauseRecording)}>
            <Pause size={18} /> Pause
          </button>
        )}
        {(r.phase === 'paused' || r.phase === 'interrupted') && (
          <button className="soft-btn" onClick={act(resumeRecording)}>
            <Play size={18} /> Resume
          </button>
        )}
        {!sending && (
          <button className="primary stop" onClick={act(stopRecording)}>
            <Square size={16} /> Stop and save
          </button>
        )}
        {r.phase === 'error' && (
          <button className="soft-btn" onClick={act(retrySending)}>
            <RotateCcw size={16} /> Try again
          </button>
        )}
      </div>
      {r.kind === 'recording' && !sending && <p className="note small">{r.sent} of {r.total} parts already saved on the server</p>}
    </div>
  );
}

function MeetingView({ settings, id, onGone, openClient }: { settings: Settings; id: string; onGone: () => void; openClient: (id: string) => void }) {
  const d = useLoad(() => api.getMeeting(settings, id), id);
  const rec = useRecorder();
  const [tab, setTab] = useState<'report' | 'transcript' | 'actions'>('report');
  const [error, setError] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const { reload } = d;
  const status = d.data?.meeting.status;
  const working = status === 'queued' || status === 'transcribing' || status === 'analysing';
  useEffect(() => {
    if (!working) return;
    const t = setInterval(reload, 4000);
    return () => clearInterval(t);
  }, [working, reload]);
  if (!d.data) return d.error ? <Err text={d.error} /> : <p className="empty-note">Loading...</p>;
  const { meeting, client, transcript, report, actions } = d.data;
  const local = rec?.meetingId === id;
  const run = (p: Promise<unknown>) => p.then(() => (setError(''), reload()), (e) => setError(message(e)));
  const remove = async () => {
    if (!window.confirm(`Delete "${meeting.title}" with its recording, transcript and report? This cannot be undone.`)) return;
    try {
      await discardLocal(id);
      await api.deleteMeeting(settings, id);
      onGone();
    } catch (e) {
      setError(message(e));
    }
  };
  const rename = () => {
    const title = window.prompt('Meeting title', meeting.title)?.trim();
    if (title) void run(api.updateMeeting(settings, id, { title }));
  };
  return (
    <>
      <div className="biz-head">
        <div>
          <h3>{meeting.title}</h3>
          <p className="note">
            <button className="link" onClick={() => openClient(client.id)}>
              {client.name}
            </button>
            {` · ${day(meeting.date)}`}
            {meeting.durationSec ? ` · ${hms(meeting.durationSec)}` : ''}
          </p>
        </div>
        <button className="icon-btn" aria-label="Rename meeting" onClick={rename}>
          <Pencil size={18} />
        </button>
      </div>

      <RecorderPanel meetingId={id} onDone={reload} />

      {!local && (status === 'recording' || status === 'uploading') && (
        <div className="card">
          <p className="note">{meeting.source === 'upload' ? 'The upload was not finished.' : 'This recording is on the device that made it. Open MJ there to finish sending it.'}</p>
          {meeting.source === 'upload' && (
            <>
              <input ref={fileRef} type="file" hidden accept="audio/*" onChange={(e) => e.target.files?.[0] && void run(uploadFile(settings, id, e.target.files[0]))} />
              <button className="soft-btn" onClick={() => fileRef.current?.click()}>
                <Upload size={16} /> Choose the same file again
              </button>
            </>
          )}
        </div>
      )}

      {working && (
        <div className="card" role="status">
          <ol className="steps">
            {STEPS.map((s) => (
              <li key={s} className={s === status ? 'now' : STEPS.indexOf(s) < STEPS.indexOf(status) ? 'past' : ''}>
                {STATUS[s]}
              </li>
            ))}
          </ol>
          <p className="note">
            {status === 'queued'
              ? 'Waiting for the transcription service.'
              : status === 'transcribing'
                ? `${hms(transcript?.doneSec ?? 0)} of audio transcribed so far. This can take about as long as the meeting itself.`
                : 'Writing the report.'}{' '}
            You can close this screen; it continues by itself.
          </p>
          {meeting.error && <p className="note small">Last problem: {meeting.error}. Trying again automatically.</p>}
        </div>
      )}

      {status === 'failed' && (
        <div className="card">
          <p className="note err">
            {meeting.failedStage === 'analysing' ? 'The report could not be written' : 'The recording could not be transcribed'}: {meeting.error}
          </p>
          <button className="soft-btn" onClick={() => void run(api.retryMeeting(settings, id))}>
            <RotateCcw size={16} /> Try again
          </button>
        </div>
      )}

      {(transcript?.lines.length || report) && (
        <>
          <div className="tabs" role="tablist">
            {(['report', 'transcript', 'actions'] as const).map((t) => (
              <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)}>
                {t === 'report' ? 'Report' : t === 'transcript' ? 'Transcript' : `Actions (${actions.length})`}
              </button>
            ))}
          </div>
          {tab === 'report' && (report ? <ReportView settings={settings} detail={d.data} onChange={reload} /> : <p className="note">The report is not ready yet.</p>)}
          {tab === 'transcript' && transcript && <TranscriptView settings={settings} detail={d.data} onChange={reload} />}
          {tab === 'actions' && <ActionList settings={settings} items={actions} onChange={reload} add={{ clientId: client.id, meetingId: id }} />}
        </>
      )}
      <Err text={error || d.error} />
      <button className="soft-btn danger" onClick={() => void remove()}>
        <Trash2 size={16} /> Delete meeting
      </button>
    </>
  );
}

const SECTIONS: Array<{ title: string; items: Array<{ key: string; label: string; kind: 'list' | 'quoted' | 'qa' }> }> = [
  { title: 'Decisions', items: [{ key: 'decisions', label: 'Decisions made', kind: 'quoted' }] },
  { title: 'Budget and timeline', items: [{ key: 'budget', label: 'Budget', kind: 'quoted' }, { key: 'timeline', label: 'Timeline', kind: 'quoted' }] },
  {
    title: 'Client requirements',
    items: [
      { key: 'functional_requirements', label: 'Functional', kind: 'list' },
      { key: 'technical_requirements', label: 'Technical', kind: 'list' },
      { key: 'business_requirements', label: 'Business', kind: 'list' },
      { key: 'deliverables', label: 'Deliverables', kind: 'list' },
      { key: 'dependencies', label: 'Dependencies', kind: 'list' },
      { key: 'constraints', label: 'Constraints', kind: 'list' },
    ],
  },
  { title: 'Follow-up questions', items: [{ key: 'follow_up_questions', label: 'To clarify with the client', kind: 'list' }] },
  {
    title: 'Discussion',
    items: [
      { key: 'topics', label: 'Topics', kind: 'list' },
      { key: 'client_statements', label: 'Client statements', kind: 'list' },
      { key: 'problems', label: 'Problems and pain points', kind: 'list' },
      { key: 'solutions', label: 'Proposed solutions', kind: 'list' },
      { key: 'questions_answers', label: 'Questions and answers', kind: 'qa' },
      { key: 'concerns', label: 'Concerns and objections', kind: 'list' },
      { key: 'observations', label: 'Observations', kind: 'list' },
    ],
  },
];
type Kind = 'list' | 'quoted' | 'qa' | 'text';
const toText = (kind: Kind, v: unknown): string =>
  kind === 'text' ? String(v ?? '') : ((v as unknown[]) ?? []).map((x) => (kind === 'list' ? x : kind === 'quoted' ? (x as Quoted).text : `${(x as { question: string }).question} => ${(x as { answer: string }).answer}`)).join('\n');
/** Editing is plain text, one entry per line. Quotes stay with the entries that were not changed. */
const fromText = (kind: Kind, t: string, old: unknown): unknown => {
  if (kind === 'text') return t.trim();
  const rows = t.split('\n').map((x) => x.trim()).filter(Boolean);
  if (kind === 'list') return rows;
  if (kind === 'quoted') return rows.map((text) => ({ text, quote: (old as Quoted[]).find((o) => o.text === text)?.quote ?? '' }));
  return rows.map((r) => {
    const [question, ...a] = r.split('=>');
    return { question: question!.trim(), answer: a.join('=>').trim() };
  });
};

function Part({ label, kind, value, onSave }: { label: string; kind: Kind; value: unknown; onSave: (v: unknown) => Promise<unknown> }) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState('');
  const list = (value as unknown[]) ?? [];
  if (text !== null)
    return (
      <div className="part">
        <label className="field">
          {label}
          <textarea rows={Math.min(12, text.split('\n').length + 2)} value={text} onChange={(e) => setText(e.target.value)} />
        </label>
        {kind !== 'text' && <p className="note small">One entry per line{kind === 'qa' ? ', written as: question => answer' : ''}.</p>}
        <Err text={error} />
        <div className="btn-row">
          <button className="soft-btn" onClick={() => setText(null)}>
            <X size={15} /> Cancel
          </button>
          <button className="soft-btn" onClick={() => void onSave(fromText(kind, text, value)).then(() => setText(null), (e) => setError(message(e)))}>
            <Check size={15} /> Save
          </button>
        </div>
      </div>
    );
  return (
    <div className="part">
      <div className="part-head">
        <h5>{label}</h5>
        <button className="mini" aria-label={`Edit ${label}`} onClick={() => setText(toText(kind, value))}>
          <Pencil size={13} />
        </button>
      </div>
      {kind === 'text' ? (
        <p>{String(value)}</p>
      ) : !list.length ? (
        <p className="note">{NOT_SPECIFIED}</p>
      ) : kind === 'qa' ? (
        (list as Report['questions_answers']).map((q, i) => (
          <p key={i} className="qa">
            <b>{q.question}</b>
            <span className={q.answer ? '' : 'note'}>{q.answer || 'Not answered in the meeting.'}</span>
          </p>
        ))
      ) : (
        <ul>
          {list.map((x, i) =>
            kind === 'list' ? (
              <li key={i}>{x as string}</li>
            ) : (
              <li key={i}>
                {(x as Quoted).text}
                {(x as Quoted).quote && <q>{(x as Quoted).quote}</q>}
              </li>
            ),
          )}
        </ul>
      )}
    </div>
  );
}

function ReportView({ settings, detail, onChange }: { settings: Settings; detail: MeetingDetail; onChange: () => void }) {
  const { meeting, transcript, report } = detail;
  const data = report!.data;
  const [error, setError] = useState('');
  const save = (key: string) => async (v: unknown) => {
    await api.editReport(settings, meeting.id, { [key]: v });
    onChange();
  };
  const again = () => {
    if (report!.editedAt && !window.confirm('Write the report again? Your changes to this report will be replaced.')) return;
    void api.reanalyse(settings, meeting.id).then(onChange, (e) => setError(message(e)));
  };
  return (
    <div className="report">
      <Part label="Summary" kind="text" value={data.summary} onSave={save('summary')} />
      <div className="part">
        <h5>Speakers</h5>
        <p>{transcript?.speakers.map((s) => s.name).join(', ') || 'Unknown'}</p>
      </div>
      {SECTIONS.map((s) => (
        <section key={s.title}>
          <h4>{s.title}</h4>
          {s.items.map((i) => (
            <Part key={i.key} label={i.label} kind={i.kind} value={data[i.key]} onSave={save(i.key)} />
          ))}
        </section>
      ))}
      <Err text={error} />
      <p className="note small">Written by AI from an automatic transcript, so check important points against the transcript.{report!.editedAt ? ` Edited ${day(report!.editedAt)}.` : ''}</p>
      {meeting.status === 'completed' && (
        <button className="soft-btn" onClick={again}>
          <RotateCcw size={16} /> Write the report again
        </button>
      )}
    </div>
  );
}

function TranscriptView({ settings, detail, onChange }: { settings: Settings; detail: MeetingDetail; onChange: () => void }) {
  const { meeting, transcript } = detail;
  const t = transcript!;
  const [q, setQ] = useState('');
  const [names, setNames] = useState<Record<string, string>>({});
  const [sel, setSel] = useState<Set<number>>(new Set());
  const [error, setError] = useState('');
  const [audio, setAudio] = useState<string[]>([]);
  useEffect(() => () => audio.forEach((u) => URL.revokeObjectURL(u)), [audio]);
  const name = new Map(t.speakers.map((s) => [s.id, s.name]));
  const color = new Map(t.speakers.map((s, i) => [s.id, i % 6]));
  const fix = (c: Parameters<typeof api.correctSpeakers>[2]) => api.correctSpeakers(settings, meeting.id, c).then(() => (setError(''), setSel(new Set()), setNames({}), onChange()), (e) => setError(message(e)));
  const rename = Object.fromEntries(Object.entries(names).filter(([id, n]) => n.trim() && n.trim() !== name.get(id)));
  const rows = t.lines.map((l, i) => ({ ...l, i })).filter((l) => !q || l.text.toLowerCase().includes(q.toLowerCase()));
  const toggle = (i: number) => setSel((s) => (s.has(i) ? new Set([...s].filter((x) => x !== i)) : new Set(s).add(i)));
  const listen = () => Promise.all(meeting.segments.map((s) => api.fetchAudio(settings, meeting.id, s.index))).then((b) => setAudio(b.map((x) => URL.createObjectURL(x))), (e) => setError(message(e)));
  return (
    <>
      {t.complete && (
        <div className="card">
          <p className="note">Speakers are recognised by voice, which is not always right. Give them names, and tap lines below to move them to another speaker.</p>
          {t.speakers.map((s) => (
            <label key={s.id} className="spk">
              <UserRound size={16} className={`c${color.get(s.id)}`} />
              <input aria-label={`Name of ${s.name}`} list="spk-names" maxLength={60} value={names[s.id] ?? s.name} onChange={(e) => setNames({ ...names, [s.id]: e.target.value })} />
            </label>
          ))}
          <datalist id="spk-names">
            <option value="Client" />
            <option value="Me" />
            <option value="Team Member" />
          </datalist>
          <div className="btn-row">
            <button className="soft-btn" onClick={() => { const n = window.prompt('Name of the speaker that was not recognised')?.trim(); if (n) void fix({ add: n }); }}>
              <Plus size={15} /> Add speaker
            </button>
            <button className="soft-btn" disabled={!Object.keys(rename).length} onClick={() => void fix({ rename })}>
              <Check size={15} /> Save names
            </button>
          </div>
        </div>
      )}
      <div className="filters">
        <input type="search" placeholder="Search the transcript" aria-label="Search the transcript" value={q} onChange={(e) => setQ(e.target.value)} />
        {audio.length === 0 && meeting.segments.length > 0 && (
          <button className="soft-btn" onClick={() => void listen()}>
            <Play size={15} /> Listen
          </button>
        )}
      </div>
      {audio.map((u) => (
        <audio key={u} controls src={u} />
      ))}
      <Err text={error} />
      <ol className="lines">
        {rows.map((l) => (
          <li key={l.i}>
            <button className={sel.has(l.i) ? 'sel' : ''} aria-pressed={sel.has(l.i)} disabled={!t.complete} onClick={() => toggle(l.i)}>
              <span className="line-head">
                <b className={`c${color.get(l.speaker) ?? 0}`}>{name.get(l.speaker) ?? 'Speaker'}</b>
                <time>{hms(l.start)}</time>
              </span>
              {l.text}
            </button>
          </li>
        ))}
      </ol>
      {sel.size > 0 && (
        <div className="move">
          <span>{sel.size} selected. Move to:</span>
          {t.speakers.map((s) => (
            <button key={s.id} className="soft-btn" onClick={() => void fix({ lines: [...sel].map((index) => ({ index, speaker: s.id })) })}>
              {s.name}
            </button>
          ))}
          <button className="mini" aria-label="Clear selection" onClick={() => setSel(new Set())}>
            <X size={16} />
          </button>
        </div>
      )}
      <p className="note small">{t.engine}</p>
    </>
  );
}
