import type { WindowResult } from './transcriber.client';

export interface KnownSpeaker {
  id: string;
  name: string;
  embedding?: number[] | null;
  samples?: number | null;
}
export const UNKNOWN_SPEAKER: KnownSpeaker = { id: 'unknown', name: 'Unknown speaker' };

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! ** 2;
    nb += b[i]! ** 2;
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/**
 * Long audio is transcribed in stretches, each with its own local speaker labels. This matches them by voice to the speakers heard so far, so
 * "Speaker 1" stays the same person for the whole meeting. Best matches first, one-to-one. No voice fingerprint means "Unknown speaker".
 */
export function matchSpeakers(known: KnownSpeaker[], found: WindowResult['speakers'], threshold = 0.5): { map: Map<string, string>; speakers: KnownSpeaker[] } {
  const speakers = known.map((k) => ({ ...k }));
  const map = new Map<string, string>();
  const pairs = found
    .flatMap((f) => speakers.filter((k) => k.embedding?.length && f.embedding && k.embedding.length === f.embedding.length).map((k) => ({ f, k, score: cosine(f.embedding!, k.embedding!) })))
    .filter((p) => p.score >= threshold)
    .sort((a, b) => b.score - a.score);
  const used = new Set<string>();
  for (const { f, k } of pairs) {
    if (map.has(f.label) || used.has(k.id)) continue;
    map.set(f.label, k.id);
    used.add(k.id);
    const n = k.samples ?? 1;
    k.embedding = k.embedding!.map((v, i) => (v * n + f.embedding![i]!) / (n + 1));
    k.samples = n + 1;
  }
  for (const f of found) {
    if (map.has(f.label)) continue;
    if (!f.embedding) {
      map.set(f.label, UNKNOWN_SPEAKER.id);
      continue;
    }
    const n = speakers.filter((s) => s.id !== UNKNOWN_SPEAKER.id).length + 1;
    speakers.push({ id: `S${n}`, name: `Speaker ${n}`, embedding: f.embedding, samples: 1 });
    map.set(f.label, `S${n}`);
  }
  return { map, speakers };
}
