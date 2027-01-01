/** One stretch of audio, as returned by the self-hosted transcription service. Times are seconds from the start of the audio file. */
export interface WindowResult {
  lines: Array<{ start: number; end: number; text: string; speaker: string | null }>;
  /** A voice fingerprint per local speaker label, used to recognise the same person in the next stretch. */
  speakers: Array<{ label: string; embedding: number[] | null }>;
  nextOffset: number;
  done: boolean;
  duration: number;
  language: string;
  engine: string;
}

export interface Transcriber {
  transcribe(req: { meetingId: string; segment: number; offset: number; language: string }, onWait: () => Promise<void>): Promise<WindowResult>;
  healthy(): Promise<boolean>;
}

/**
 * Talks to the MJ transcription service (faster-whisper, see /transcriber). Work is submitted and then polled, so no single request stays
 * open for minutes. The service fetches the audio from MJ itself, using the shared secret.
 */
export class HttpTranscriber implements Transcriber {
  constructor(
    private readonly baseUrl: string,
    private readonly secret: string,
    private readonly opts: { pollMs?: number; timeoutMs?: number; fetchFn?: typeof fetch } = {},
  ) {}

  private async call(path: string, body?: unknown): Promise<Response> {
    return (this.opts.fetchFn ?? fetch)(`${this.baseUrl}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'x-worker-secret': this.secret, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(60_000),
    });
  }

  async healthy(): Promise<boolean> {
    try {
      return (await this.call('/health')).ok;
    } catch {
      return false;
    }
  }

  async transcribe(req: { meetingId: string; segment: number; offset: number; language: string }, onWait: () => Promise<void>): Promise<WindowResult> {
    const start = await this.call('/jobs', req);
    if (!start.ok) throw new Error(`The transcription service refused the work (status ${start.status})`);
    const { id } = (await start.json()) as { id: string };
    const deadline = Date.now() + (this.opts.timeoutMs ?? 30 * 60_000);
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, this.opts.pollMs ?? 3000));
      await onWait();
      const res = await this.call(`/jobs/${encodeURIComponent(id)}`);
      if (res.status === 404) throw new Error('The transcription service restarted while working');
      if (!res.ok) throw new Error(`The transcription service had a problem (status ${res.status})`);
      const j = (await res.json()) as { status: 'running' | 'done' | 'error'; error?: string; result?: WindowResult };
      if (j.status === 'done' && j.result) return j.result;
      if (j.status === 'error') throw new Error(j.error?.slice(0, 200) || 'Transcription failed');
    }
    throw new Error('Transcription took too long');
  }
}
