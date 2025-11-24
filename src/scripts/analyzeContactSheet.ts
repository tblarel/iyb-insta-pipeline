// src/scripts/analyzeContactSheet.ts
// Analyzes a contact sheet using AI vision to score, rank, and select top photos for Instagram carousels
import 'dotenv/config';
import { supabaseAdmin } from '../lib/supabaseClient.js';
import { Dropbox } from 'dropbox';
import OpenAI from 'openai';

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

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY!,
});

function slugify(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// NEW: normalization used for fuzzy filename matching
function normalizeFilenameForMatch(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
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

async function getContactSheetTempLink(
  artistName: string,
  showDate: string | null,
): Promise<{ path: string; link: string }> {
  const artistSlug = slugify(artistName);
  const dateSlug = showDate ?? 'unknown-date';
  const path = `/contact_sheets/${artistSlug}_${dateSlug}.jpg`;

  const res = await dbx.filesGetTemporaryLink({ path });
  const link = (res.result as any).link as string;

  return { path, link };
}

type VisionTopPick = {
  filename: string;
  overall_score: number;
  shot_type: string;
  subject_summary: string;
};

type VisionAllPhoto = {
  filename: string;
  overall_score: number;
  shot_type: string;
  subject_summary: string;
  rank_overall: number;
};

type VisionResponse = {
  top_picks: VisionTopPick[];
  all_photos: VisionAllPhoto[];
};

async function callVisionOnContactSheet(params: {
  artistName: string;
  venue: string | null;
  showDate: string | null;
  filenames: string[];
  contactSheetUrl: string;
}): Promise<VisionResponse> {
  const { artistName, venue, showDate, filenames, contactSheetUrl } = params;

  const venueText = venue ?? 'Unknown venue';
  const dateText = showDate ?? 'recent show';
  const filenamesList = filenames.join(', ');

  const userText = `
You are a photo editor choosing the strongest concert photos for an Instagram carousel.

You are looking at a contact sheet: a grid of images from a ${artistName} show at ${venueText} on ${dateText}.
Under each tile on the sheet, the filename is printed (for example "@mediabytb_JID-113.jpg").

You are also given the list of all filenames present on the sheet:
${filenamesList}

TASK:

1) Choose between 6 and 10 photos that would make the strongest Instagram carousel.
   - Focus on:
     - clear subject (artist in focus),
     - strong composition,
     - good lighting,
     - strong energy/moment,
     - and variety of angles (mix of tight artist shots, full-body, and wide crowd/venue shots).
   - Avoid near-duplicates (similar pose, same angle, same moment).
   - Only choose filenames that appear in the provided list.

2) For EVERY filename in the list, assign:
   - overall_score: a value from 0 to 10 (10 = absolute banger, 5 = usable but mid, <5 = weaker image).
   - shot_type: one of ["tight_artist", "full_body", "wide_crowd", "medium_crowd", "detail"].
   - subject_summary: a short, objective description of what the photo shows (1 sentence max).
   - rank_overall: 1 for the best image overall, 2 for the next best, etc. (no ties).

3) For the TOP PICKS (carousel selection):
   - Choose 6–10 images that together make a strong, varied set.
   - These should generally be from the higher end of the scoring range.
   - Include a good mix of artist-focused and crowd/energy shots.

OUTPUT JSON ONLY in this exact shape:

{
  "top_picks": [
    {
      "filename": "example.jpg",
      "overall_score": 9.3,
      "shot_type": "tight_artist",
      "subject_summary": "short description here"
    }
  ],
  "all_photos": [
    {
      "filename": "example.jpg",
      "overall_score": 9.3,
      "shot_type": "tight_artist",
      "subject_summary": "short description here",
      "rank_overall": 1
    }
  ]
}

- Every filename in "all_photos" MUST be from the given list.
- Every filename in "top_picks" MUST also appear in "all_photos".
- "all_photos" MUST contain an entry for EVERY filename in the list.
  `.trim();

  const completion = await openai.chat.completions.create({
    model: 'gpt-4.1-mini',
    response_format: { type: 'json_object' },
    messages: [
      {
        role: 'system',
        content:
          'You are a photography editor who selects and ranks concert photos for Instagram carousels. You respond only with JSON.',
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: userText },
          {
            type: 'image_url',
            image_url: {
              url: contactSheetUrl,
            },
          },
        ],
      },
    ],
  });

  const content = completion.choices[0].message.content;
  if (!content) {
    throw new Error('Vision model returned empty content.');
  }

  let parsed: any;
  try {
    parsed = JSON.parse(content);
  } catch (err) {
    console.error('Failed to parse JSON from vision response:\n', content);
    throw err;
  }

  if (!parsed.top_picks || !Array.isArray(parsed.top_picks)) {
    throw new Error('Vision response missing "top_picks" array.');
  }
  if (!parsed.all_photos || !Array.isArray(parsed.all_photos)) {
    throw new Error('Vision response missing "all_photos" array.');
  }

  const top_picks: VisionTopPick[] = parsed.top_picks.map((sel: any) => ({
    filename: String(sel.filename),
    overall_score: Number(sel.overall_score),
    shot_type: String(sel.shot_type || '').toLowerCase(),
    subject_summary: String(sel.subject_summary || ''),
  }));

  const all_photos: VisionAllPhoto[] = parsed.all_photos.map((item: any) => ({
    filename: String(item.filename),
    overall_score: Number(item.overall_score),
    shot_type: String(item.shot_type || '').toLowerCase(),
    subject_summary: String(item.subject_summary || ''),
    rank_overall: Number(item.rank_overall),
  }));

  return { top_picks, all_photos };
}

function normalizeShotType(raw: string): string {
  const v = raw.toLowerCase();
  const allowed = [
    'tight_artist',
    'full_body',
    'wide_crowd',
    'medium_crowd',
    'detail',
  ];
  if (allowed.includes(v)) return v;
  if (v.includes('tight') || v.includes('close')) return 'tight_artist';
  if (v.includes('wide') || v.includes('crowd')) return 'wide_crowd';
  if (v.includes('medium')) return 'medium_crowd';
  if (v.includes('detail')) return 'detail';
  return 'full_body';
}

async function applySelectionsToPhotos(
  showId: string,
  photos: PhotoRow[],
  vision: VisionResponse,
): Promise<void> {
  // Map for exact matches
  const byFilename = new Map<string, PhotoRow>();
  // Map for fuzzy / normalized matches
  const byNormalized = new Map<string, PhotoRow>();

  photos.forEach((p) => {
    byFilename.set(p.filename, p);
    const norm = normalizeFilenameForMatch(p.filename);
    if (!byNormalized.has(norm)) {
      byNormalized.set(norm, p);
    }
  });

  const topPickRanks = new Map<string, number>();
  vision.top_picks.forEach((sel, idx) => {
    topPickRanks.set(sel.filename, idx + 1);
  });

  // Clear any existing scores for this show
  console.log('Clearing existing ai_score / scoring_meta for this show...');
  const { error: clearError } = await supabaseAdmin
    .from('photos')
    .update({ ai_score: null, scoring_meta: null })
    .eq('show_id', showId);

  if (clearError) {
    console.error(
      'Warning: failed to clear existing scores (continuing anyway):',
      clearError,
    );
  }

  console.log(
    `Applying scores for ${vision.all_photos.length} photo(s) and marking ${vision.top_picks.length} top picks...`,
  );

  for (const item of vision.all_photos) {
    // 1) Try exact match
    let photo = byFilename.get(item.filename);

    // 2) If that fails, try fuzzy/normalized match
    if (!photo) {
      const normVision = normalizeFilenameForMatch(item.filename);
      const fuzzyMatch = byNormalized.get(normVision);
      if (fuzzyMatch) {
        photo = fuzzyMatch;
        console.log(
          `  Fuzzy-matched vision filename "${item.filename}" -> DB "${photo.filename}"`,
        );
      }
    }

    if (!photo) {
      console.warn(
        `  Vision referenced filename "${item.filename}" that doesn't exist in DB (even after fuzzy match). Skipping.`,
      );
      continue;
    }

    const shotType = normalizeShotType(item.shot_type);
    const topPickRank = topPickRanks.get(item.filename) ?? null;

    const scoringMeta = {
      shot_type: shotType,
      subject_summary: item.subject_summary,
      rank_overall: item.rank_overall,
      top_pick_rank: topPickRank,
      from_contact_sheet: true,
    };

    const { error } = await supabaseAdmin
      .from('photos')
      .update({
        ai_score: item.overall_score,
        scoring_meta: scoringMeta,
      })
      .eq('id', photo.id);

    if (error) {
      console.error(
        `  Failed to update photo ${photo.id} (${photo.filename}):`,
        error,
      );
    } else {
      console.log(
        `  Updated ${photo.filename}: score=${item.overall_score}, type=${shotType}, rank_overall=${item.rank_overall}, top_pick_rank=${topPickRank}`,
      );
    }
  }
}

async function main() {
  const showId = process.argv[2];
  if (!showId) {
    console.error(
      'Usage: npm run analyze:contact-sheet <show_id>',
    );
    process.exit(1);
  }

  console.log(`--- Analyzing contact sheet for show ${showId} ---`);

  const { show, artist } = await getShowAndArtist(showId);
  const photos = await getPhotosForShow(showId);

  if (photos.length === 0) {
    console.log('No photos for this show. Nothing to do.');
    return;
  }

  console.log(
    `Found ${photos.length} photo(s) for ${artist.name} @ ${show.venue} (${show.show_date}).`,
  );

  const filenames = photos.map((p) => p.filename);

  const { path, link } = await getContactSheetTempLink(
    artist.name,
    show.show_date,
  );

  console.log(`Using contact sheet at Dropbox path: ${path}`);
  console.log(`Temporary link: ${link}`);

  const vision = await callVisionOnContactSheet({
    artistName: artist.name,
    venue: show.venue,
    showDate: show.show_date,
    filenames,
    contactSheetUrl: link,
  });

  console.log(
    `Vision model returned ${vision.top_picks.length} top pick(s) and scores for ${vision.all_photos.length} photo(s).`,
  );

  if (vision.all_photos.length === 0) {
    console.log('No all_photos entries returned. Nothing to update.');
    return;
  }

  await applySelectionsToPhotos(showId, photos, vision);

  console.log('--- Done analyzing contact sheet ---');
}

main().catch((err) => {
  console.error('Fatal error in analyzeContactSheet:', err);
  process.exit(1);
});
