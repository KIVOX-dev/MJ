import { AppPrefModel } from '../../models/app-pref.model';

export type Mode = 'personal' | 'business';
export const MODES = ['personal', 'business'] as const;
/** Session id of the default Business conversation, the counterpart of "main" (the shared Telegram chat) in Personal Mode. */
export const BUSINESS_MAIN = 'business';

export interface ModeStore {
  get(): Promise<Mode>;
  set(mode: Mode): Promise<void>;
}

/** Remembers the selected mode, so every device opens in the mode that was used last. */
export class MongoModeStore implements ModeStore {
  async get(): Promise<Mode> {
    const d = await AppPrefModel.findOne({ key: 'mode' }).lean();
    return d?.value === 'business' ? 'business' : 'personal';
  }
  async set(mode: Mode): Promise<void> {
    await AppPrefModel.updateOne({ key: 'mode' }, { $set: { value: mode } }, { upsert: true });
  }
}
