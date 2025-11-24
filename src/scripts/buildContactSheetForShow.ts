// src/scripts/buildContactSheetForShow.ts
import 'dotenv/config';
import { supabaseAdmin } from '../lib/supabaseClient.js';
import { Dropbox } from 'dropbox';
import sharp from 'sharp';

type ShowRow = {
  id: string;
  show_date: string | null;
  venue: string | null;
  artist_id: string;
};

type ArtistRow = {
  id: string;
  name: string;
};

type PhotoRow = {
  id: string;
  show_id: string;
  filename: string;
  dropbox_path: string;
};

const dbx = new Dropbox({
  accessToken: process.env.DROPBOX_ACCESS_TOKEN!,
  fetch,
});

function slugify(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

async function getShowAndArtist(showId: string): Promise<{
  show: ShowRow;
  artist: ArtistRow;
}> {
  const { data: show, error: showError } = await supabaseAdmin
    .from('shows')
    .select('id, show_date, venue, artist_id')
    .eq('id', showId)
    .single();

  if (showError || !show) {
    throw new Error(`Failed to fetch show ${showId}: ${showError?.message}`);
  }

  const { data: artist, error: artistError } = await supabaseAdmin
    .from('artists')
    .select('id, name')
    .eq('id', show.artist_id)
    .single();

  if (artistError || !artist) {
    throw new Error(
      `Failed to fetch artist ${show.artist_id}: ${artistError?.message}`,
    );
  }

  return { show: show as ShowRow, artist: artist as ArtistRow };
}

async function getPhotosForShow(showId: string): Promise<PhotoRow[]> {
  const { data, error } = await supabaseAdmin
    .from('photos')
    .select('id, show_id, filename, dropbox_path')
    .eq('show_id', showId)
    .order('filename', { ascending: true });

  if (error) {
    throw new Error(
      `Failed to fetch photos for show ${showId}: ${error.message}`,
    );
  }

  return (data ?? []) as PhotoRow[];
}

async function downloadPhotoBuffer(
  dropboxPath: string,
): Promise<Buffer | null> {
  try {
    const tempLinkRes = await dbx.filesGetTemporaryLink({ path: dropboxPath });
    const link = (tempLinkRes.result as any).link as string;
    const resp = await fetch(link);
    if (!resp.ok) {
      console.error(
        `  Failed to download ${dropboxPath}: ${resp.status} ${resp.statusText}`,
      );
      return null;
    }
    const arrayBuf = await resp.arrayBuffer();
    return Buffer.from(arrayBuf);
  } catch (err) {
    console.error(`  Error fetching temporary link for ${dropboxPath}:`, err);
    return null;
  }
}

async function buildContactSheet(
  photos: PhotoRow[],
  artistName: string,
  showDate: string | null,
): Promise<{ buffer: Buffer; path: string }> {
  if (photos.length === 0) {
    throw new Error('No photos provided for contact sheet.');
  }

  const cols = 4;
  const thumbWidth = 600;
  const thumbHeight = 600;
  const labelHeight = 60;
  const padding = 40;

  const rows = Math.ceil(photos.length / cols);

  const sheetWidth = padding + cols * (thumbWidth + padding);
  const sheetHeight =
    padding + rows * (thumbHeight + labelHeight + padding);

  console.log(
    `Contact sheet size: ${sheetWidth}x${sheetHeight} (${cols} cols x ${rows} rows)`,
  );

  const composites: sharp.OverlayOptions[] = [];

  for (let i = 0; i < photos.length; i++) {
    const photo = photos[i];
    console.log(`  Fetching & resizing: ${photo.dropbox_path}`);

    const buf = await downloadPhotoBuffer(photo.dropbox_path);
    if (!buf) {
      console.warn(`    Skipping ${photo.filename} (download failed).`);
      continue;
    }

    // Simple, robust resize: fit into 600x600 with white background
    const thumb = await sharp(buf)
      .resize(thumbWidth, thumbHeight, {
        fit: 'contain',
        background: { r: 255, g: 255, b: 255, alpha: 1 },
      })
      .toBuffer();

    const col = i % cols;
    const row = Math.floor(i / cols);

    const x = padding + col * (thumbWidth + padding);
    const y = padding + row * (thumbHeight + labelHeight + padding);

    // Place image
    composites.push({
      input: thumb,
      left: x,
      top: y,
    });

    // Label SVG
    const labelText = photo.filename;
    const svg = Buffer.from(
      `<svg width="${thumbWidth}" height="${labelHeight}" xmlns="http://www.w3.org/2000/svg">
        <rect width="100%" height="100%" fill="white"/>
        <text
          x="50%"
          y="60%"
          font-size="28"
          text-anchor="middle"
          fill="black"
          font-family="sans-serif">
          ${escapeXml(labelText)}
        </text>
      </svg>`,
    );

    composites.push({
      input: svg,
      left: x,
      top: y + thumbHeight,
    });
  }

  const base = sharp({
    create: {
      width: sheetWidth,
      height: sheetHeight,
      channels: 3,
      background: { r: 255, g: 255, b: 255 },
    },
  });

  const sheetBuf = await base
    .composite(composites)
    .jpeg({ quality: 90 })
    .toBuffer();

  const artistSlug = slugify(artistName);
  const dateSlug = showDate ?? 'unknown-date';
  const dropboxPath = `/contact_sheets/${artistSlug}_${dateSlug}.jpg`;

  return { buffer: sheetBuf, path: dropboxPath };
}

async function uploadToDropbox(path: string, buffer: Buffer) {
  console.log(`Uploading contact sheet to Dropbox at: ${path}`);
  await dbx.filesUpload({
    path,
    mode: { '.tag': 'overwrite' },
    autorename: false,
    mute: true,
    contents: buffer,
  });
}

async function getTemporaryLink(path: string): Promise<string | null> {
  try {
    const res = await dbx.filesGetTemporaryLink({ path });
    return (res.result as any).link as string;
  } catch (err) {
    console.error(`Failed to get temporary link for ${path}:`, err);
    return null;
  }
}

async function main() {
  const showId = process.argv[2];
  if (!showId) {
    console.error(
      'Usage: ts-node src/scripts/buildContactSheetForShow.ts <show_id>',
    );
    process.exit(1);
  }

  console.log(`--- Building contact sheet for show ${showId} ---`);

  const { show, artist } = await getShowAndArtist(showId);
  const photos = await getPhotosForShow(showId);

  console.log(
    `Found ${photos.length} photo(s) for ${artist.name} @ ${show.venue} (${show.show_date}).`,
  );

  if (photos.length === 0) {
    console.log('No photos for this show. Nothing to do.');
    return;
  }

  const { buffer, path } = await buildContactSheet(
    photos,
    artist.name,
    show.show_date,
  );

  await uploadToDropbox(path, buffer);

  // Update the show record with the contact sheet path
  const { error: updateError } = await supabaseAdmin
    .from('shows')
    .update({ contact_sheet_path: path })
    .eq('id', showId);

  if (updateError) {
    console.error('Failed to update show with contact_sheet_path:', updateError);
  }

  const tempLink = await getTemporaryLink(path);

  console.log('--- Contact sheet created ---');
  console.log(`Dropbox path: ${path}`);
  if (tempLink) {
    console.log(`Temporary link (viewable): ${tempLink}`);
  }

  console.log('Done.');
}

main().catch((err) => {
  console.error('Fatal error in buildContactSheetForShow:', err);
  process.exit(1);
});
