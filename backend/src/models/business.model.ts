import { Schema, Types, model } from 'mongoose';

const clientSchema = new Schema(
  {
    name: { type: String, required: true },
    company: { type: String, default: '' },
    email: { type: String, default: '' },
    phone: { type: String, default: '' },
    notes: { type: String, default: '' },
  },
  { timestamps: true, versionKey: false },
);
clientSchema.index({ name: 1 });
export const ClientModel = model('Client', clientSchema);

export const MEETING_STATUSES = ['recording', 'uploading', 'queued', 'transcribing', 'analysing', 'completed', 'failed'] as const;
export type MeetingStatus = (typeof MEETING_STATUSES)[number];

const meetingSchema = new Schema(
  {
    /** Made by the app before the first request, so a repeated "create" never makes a second meeting. */
    requestId: { type: String, required: true, unique: true },
    clientId: { type: Schema.Types.ObjectId, ref: 'Client', required: true },
    title: { type: String, required: true },
    date: { type: Date, required: true },
    source: { type: String, enum: ['recording', 'upload'], required: true },
    language: { type: String, enum: ['auto', 'en', 'ta'], default: 'auto' },
    /** When Sir confirmed that the participants know about, and agree to, the recording. */
    consentAt: { type: Date, required: true },
    status: { type: String, enum: MEETING_STATUSES, required: true },
    /** Each recording session or uploaded file. The audio itself is in the private file store, never in this document. */
    segments: [{ _id: false, index: Number, parts: Number, mime: String, bytes: Number }],
    durationSec: { type: Number },
    failedStage: { type: String, enum: ['transcribing', 'analysing'] },
    error: { type: String },
    attempts: { type: Number, default: 0 },
    runAfter: { type: Date },
    lockedUntil: { type: Date },
    lockToken: { type: String },
  },
  { timestamps: true, versionKey: false },
);
meetingSchema.index({ clientId: 1, date: -1 });
meetingSchema.index({ date: -1 });
meetingSchema.index({ status: 1, runAfter: 1 });
export const MeetingModel = model('Meeting', meetingSchema);

const transcriptSchema = new Schema(
  {
    meetingId: { type: Schema.Types.ObjectId, ref: 'Meeting', required: true, unique: true },
    engine: { type: String, default: '' },
    language: { type: String, default: '' },
    speakers: [{ _id: false, id: String, name: String, embedding: { type: [Number], default: undefined }, samples: Number }],
    /** `text` and `detected` are what the engine produced and are never changed. `speaker` may be corrected by hand. */
    lines: [{ _id: false, start: Number, end: Number, text: String, speaker: String, detected: String }],
    /** Where transcription continues after an interruption. `base` is the length of the finished segments in seconds. */
    progress: { segment: { type: Number, default: 0 }, offset: { type: Number, default: 0 }, base: { type: Number, default: 0 }, segmentDuration: Number },
    complete: { type: Boolean, default: false },
  },
  { timestamps: true, versionKey: false },
);
export const TranscriptModel = model('Transcript', transcriptSchema);

const reportSchema = new Schema(
  {
    meetingId: { type: Schema.Types.ObjectId, ref: 'Meeting', required: true, unique: true },
    clientId: { type: Schema.Types.ObjectId, ref: 'Client', required: true },
    /** The current report, including corrections made by hand. */
    data: { type: Schema.Types.Mixed, required: true },
    /** The report exactly as the AI wrote it. */
    original: { type: Schema.Types.Mixed, required: true },
    editedAt: { type: Date },
  },
  { timestamps: true, versionKey: false, minimize: false },
);
reportSchema.index({ clientId: 1 });
export const MeetingReportModel = model('MeetingReport', reportSchema);

export const ACTION_STATUSES = ['open', 'in_progress', 'done'] as const;
const actionItemSchema = new Schema(
  {
    clientId: { type: Schema.Types.ObjectId, ref: 'Client', required: true },
    meetingId: { type: Schema.Types.ObjectId, ref: 'Meeting' },
    task: { type: String, required: true },
    /** Empty when the meeting did not say. */
    owner: { type: String, default: '' },
    due: { type: String, default: '' },
    related: { type: String, default: '' },
    status: { type: String, enum: ACTION_STATUSES, default: 'open' },
    source: { type: String, enum: ['ai', 'manual'], default: 'manual' },
    /** Changed by hand: a new analysis must not overwrite it. */
    touched: { type: Boolean, default: false },
  },
  { timestamps: true, versionKey: false },
);
actionItemSchema.index({ clientId: 1, status: 1 });
actionItemSchema.index({ meetingId: 1 });
export const ActionItemModel = model('ActionItem', actionItemSchema);

const videoRunSchema = new Schema(
  { topic: { type: String, required: true }, format: { type: String, default: '' }, ideas: String, script: String, check: String, unconfirmed: [String], createdAt: { type: Date, default: Date.now, expires: 90 * 24 * 3600 } },
  { versionKey: false },
);
export const VideoRunModel = model('VideoRun', videoRunSchema);

export const isId = (v: unknown): v is string => typeof v === 'string' && Types.ObjectId.isValid(v) && /^[a-f0-9]{24}$/i.test(v);
