import { Schema, model } from 'mongoose';

/** Small app-wide settings, such as the selected mode (personal / business). */
const appPrefSchema = new Schema({ key: { type: String, required: true, unique: true }, value: { type: String, required: true } }, { timestamps: true, versionKey: false });

export const AppPrefModel = model('AppPref', appPrefSchema);
