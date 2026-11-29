import { api, db, fetch } from 'sdk';
import settings from '../lib/settings.js';
import { handleMessage } from '../lib/engine.js';

export default async function (message, ctx) {
  return handleMessage(message, ctx, settings, { api, db, fetch });
}
