import 'dotenv/config';
import { Dropbox } from 'dropbox';

const DROPBOX_ACCESS_TOKEN = process.env.DROPBOX_ACCESS_TOKEN!;

if (!DROPBOX_ACCESS_TOKEN) {
  throw new Error('Missing DROPBOX_ACCESS_TOKEN in env');
}

export const dbx = new Dropbox({ accessToken: DROPBOX_ACCESS_TOKEN, fetch });
