import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import mongoose from 'mongoose';

/** Private storage for recordings. Audio only leaves it through authenticated routes. */
export interface AudioStore {
  put(meetingId: string, segment: number, part: number, data: Buffer): Promise<void>;
  /** Part number -> size in bytes, for the parts that have arrived. */
  parts(meetingId: string, segment: number): Promise<Map<number, number>>;
  read(meetingId: string, segment: number, parts: number): Readable;
  remove(meetingId: string): Promise<void>;
  totalBytes(meetingId?: string): Promise<number>;
}

/** MongoDB GridFS: files live in their own chunked collections, in the same database MJ already uses. */
export class GridFsAudioStore implements AudioStore {
  private get bucket() {
    return new mongoose.mongo.GridFSBucket(mongoose.connection.db!, { bucketName: 'meetingAudio' });
  }
  private name(m: string, s: number, p: number) {
    return `${m}/${s}/${String(p).padStart(6, '0')}`;
  }

  async put(meetingId: string, segment: number, part: number, data: Buffer): Promise<void> {
    const filename = this.name(meetingId, segment, part);
    const old = await this.bucket.find({ filename }).toArray();
    if (old.some((f) => f.length === data.length)) return; // the same part sent again after a lost reply
    await pipeline(Readable.from([data]), this.bucket.openUploadStream(filename, { metadata: { meetingId, segment, part } }));
    for (const f of old) await this.bucket.delete(f._id);
  }
  async parts(meetingId: string, segment: number): Promise<Map<number, number>> {
    const files = await this.bucket.find({ 'metadata.meetingId': meetingId, 'metadata.segment': segment }).toArray();
    return new Map(files.map((f) => [Number(f.metadata!.part), f.length]));
  }
  read(meetingId: string, segment: number, parts: number): Readable {
    const open = (p: number) => this.bucket.openDownloadStreamByName(this.name(meetingId, segment, p));
    return Readable.from(
      (async function* () {
        for (let p = 0; p < parts; p++) yield* open(p);
      })(),
    );
  }
  async remove(meetingId: string): Promise<void> {
    for (const f of await this.bucket.find({ 'metadata.meetingId': meetingId }).toArray()) await this.bucket.delete(f._id);
  }
  async totalBytes(meetingId?: string): Promise<number> {
    const files = await this.bucket.find(meetingId ? { 'metadata.meetingId': meetingId } : {}).project<{ length: number }>({ length: 1 }).toArray();
    return files.reduce((n, f) => n + f.length, 0);
  }
  async ensureIndexes(): Promise<void> {
    await mongoose.connection.db!.collection('meetingAudio.files').createIndex({ 'metadata.meetingId': 1, 'metadata.segment': 1 });
  }
}

/** Recognises audio by its first bytes, whatever the file is called. */
export function sniffAudio(b: Buffer): string | undefined {
  const ascii = (from: number, to: number) => b.subarray(from, to).toString('latin1');
  if (b.length < 12) return undefined;
  if (b.readUInt32BE(0) === 0x1a45dfa3) return 'audio/webm';
  if (ascii(0, 4) === 'OggS') return 'audio/ogg';
  if (ascii(4, 8) === 'ftyp') return 'audio/mp4';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'audio/wav';
  if (ascii(0, 4) === 'fLaC') return 'audio/flac';
  if (ascii(0, 3) === 'ID3') return 'audio/mpeg';
  if (b[0] === 0xff && (b[1]! & 0xf6) === 0xf0) return 'audio/aac';
  if (b[0] === 0xff && (b[1]! & 0xe0) === 0xe0) return 'audio/mpeg';
  return undefined;
}
