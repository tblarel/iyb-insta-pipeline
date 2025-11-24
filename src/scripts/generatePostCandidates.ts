// src/scripts/generatePostCandidates.ts
import 'dotenv/config';
import { supabaseAdmin } from '../lib/supabaseClient.js';
import { generateInitialCaption } from '../lib/captionGenerator.js';

// ---------- Types ----------

type ShowRow = {
  id: string;
  show_date: string | null;
  venue: string | null;
  city: string | null;
  artist_id: string;
};

type ArtistRow = {
  id: string;
  name: string;
  instagram_handle?: string | null;
};

type PhotoRow = {
  id: string;
  show_id: string;
  filename: string;
  dropbox_path: string;
  ai_score: number | null;
  scoring_meta: {
    shot_type?: string;
    subject_summary?: string;
    rank_overall?: number;
    top_pick_rank?: number | null;
    [key: string]: any;
  } | null;
};

type ShowWithRelations = {
  id: string;
  show_date: string | null;
  venue: string | null;
  city: string | null;
  artist_id: string;
  photos: { ai_score: number | null }[] | null;
  post_candidates: { id: string }[] | null;
};

type CaptionResult = {
  caption: string;
  hashtags: string;
};

// ---------- DB helpers ----------

async function getShowAndArtist(showId: string): Promise<{
  show: ShowRow;
  artist: ArtistRow;
}> {
  const { data: show, error: showError } = await supabaseAdmin
    .from('shows')
    .select('id, show_date, venue, city, artist_id')
    .eq('id', showId)
    .single();

  if (showError || !show) {
    throw new Error(`Failed to fetch show ${showId}: ${showError?.message}`);
  }

  const { data: artist, error: artistError } = await supabaseAdmin
    .from('artists')
    .select('id, name, instagram_handle')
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
    .select('id, show_id, filename, dropbox_path, ai_score, scoring_meta')
    .eq('show_id', showId)
    .order('filename', { ascending: true });

  if (error) {
    throw new Error(
      `Failed to fetch photos for show ${showId}: ${error.message}`,
    );
  }

  return (data ?? []) as PhotoRow[];
}

async function getShowsNeedingPostCandidates(): Promise<ShowRow[]> {
  const { data, error } = await supabaseAdmin
    .from('shows')
    .select(
      `
      id,
      show_date,
      venue,
      city,
      artist_id,
      photos:photos(ai_score),
      post_candidates:post_candidates(id)
    `,
    )
    .order('show_date', { ascending: false });

  if (error) {
    throw new Error(`Failed to fetch shows: ${error.message}`);
  }

  const rows = (data ?? []) as ShowWithRelations[];

  const needing = rows.filter((s) => {
    const hasScoredPhoto =
      (s.photos ?? []).some((p) => p.ai_score !== null) ?? false;
    const hasCandidate = (s.post_candidates ?? []).length > 0;
    return hasScoredPhoto && !hasCandidate;
  });

  return needing.map((s) => ({
    id: s.id,
    show_date: s.show_date,
    venue: s.venue,
    city: s.city,
    artist_id: s.artist_id,
  }));
}

// ---------- Carousel selection logic ----------

const MIN_PHOTOS = 6;
const MAX_PHOTOS = 10;

function normalizeShotType(raw?: string | null): string {
  if (!raw) return 'full_body';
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

function pickPhotosForCarousel(photos: PhotoRow[]): PhotoRow[] {
  const withScores = photos.filter((p) => p.ai_score !== null);

  if (withScores.length === 0) {
    console.warn('No scored photos available, cannot build carousel.');
    return [];
  }

  // Use top_pick_rank if available; otherwise fallback to ai_score
  const topPicks = withScores
    .filter(
      (p) =>
        p.scoring_meta &&
        typeof p.scoring_meta.top_pick_rank === 'number' &&
        p.scoring_meta.top_pick_rank !== null,
    )
    .sort(
      (a, b) =>
        (a.scoring_meta!.top_pick_rank ?? 999) -
        (b.scoring_meta!.top_pick_rank ?? 999),
    );

  const others = withScores
    .filter(
      (p) =>
        !p.scoring_meta ||
        p.scoring_meta.top_pick_rank === null ||
        typeof p.scoring_meta.top_pick_rank === 'undefined',
    )
    .sort((a, b) => (b.ai_score ?? 0) - (a.ai_score ?? 0));

  let basePool = topPicks.length > 0 ? topPicks : withScores;

  const initialCount = Math.min(
    Math.max(MIN_PHOTOS, Math.min(basePool.length, MAX_PHOTOS)),
    basePool.length,
  );

  let selected = basePool.slice(0, initialCount);

  if (selected.length < MIN_PHOTOS && others.length > 0) {
    const needed = Math.min(
      MIN_PHOTOS - selected.length,
      MAX_PHOTOS - selected.length,
      others.length,
    );
    selected = selected.concat(others.slice(0, needed));
  }

  // Normalize shot_type on all
  selected = selected.map((p) => ({
    ...p,
    scoring_meta: {
      ...(p.scoring_meta ?? {}),
      shot_type: normalizeShotType(p.scoring_meta?.shot_type),
    },
  }));

  // Hero first (tight_artist if possible)
  let heroIndex = selected.findIndex(
    (p) => p.scoring_meta?.shot_type === 'tight_artist',
  );
  if (heroIndex === -1) {
    heroIndex = 0;
  } else if (heroIndex > 0) {
    const hero = selected[heroIndex];
    selected.splice(heroIndex, 1);
    selected.unshift(hero);
  }

  // Ensure at least one wide_crowd
  const hasWide = selected.some(
    (p) => p.scoring_meta?.shot_type === 'wide_crowd',
  );
  if (!hasWide) {
    const wideCandidate = basePool.find(
      (p) => normalizeShotType(p.scoring_meta?.shot_type) === 'wide_crowd',
    );
    if (wideCandidate) {
      for (let i = selected.length - 1; i >= 1; i--) {
        const st = selected[i].scoring_meta?.shot_type;
        if (st !== 'wide_crowd' && st !== 'tight_artist') {
          selected[i] = {
            ...wideCandidate,
            scoring_meta: {
              ...(wideCandidate.scoring_meta ?? {}),
              shot_type: normalizeShotType(
                wideCandidate.scoring_meta?.shot_type,
              ),
            },
          };
          break;
        }
      }
    }
  }

  return selected;
}

// ---------- Main logic per show ----------

async function createPostCandidateForShow(showId: string) {
  const { show, artist } = await getShowAndArtist(showId);
  const photos = await getPhotosForShow(showId);

  const scoredPhotos = photos.filter((p) => p.ai_score !== null);
  if (scoredPhotos.length === 0) {
    console.log(
      `  Skipping show ${showId} (${artist.name}) – no scored photos found.`,
    );
    return;
  }

  console.log(
    `Show ${show.id}: ${artist.name} @ ${show.venue} (${show.show_date})`,
  );
  console.log(`  Found ${photos.length} photo(s), ${scoredPhotos.length} scored.`);

  const selected = pickPhotosForCarousel(scoredPhotos);

  if (selected.length < MIN_PHOTOS) {
    console.log(
      `  Only selected ${selected.length} photo(s) (need at least ${MIN_PHOTOS}). Skipping candidate.`,
    );
    return;
  }

  console.log(
    `  Using ${selected.length} photo(s) for show at ${show.venue} (${show.show_date}).`,
  );

  console.log('  Final ordered photos for this post:');
  selected.forEach((p, idx) => {
    const score = p.ai_score ?? 'n/a';
    const shotType = p.scoring_meta?.shot_type ?? 'unknown';
    const summary = p.scoring_meta?.subject_summary ?? '';
    const topRank =
      typeof p.scoring_meta?.top_pick_rank === 'number'
        ? `, top_pick_rank=${p.scoring_meta!.top_pick_rank}`
        : '';
    console.log(
      `    [${idx + 1}] ${p.filename} | score=${score} | type=${shotType}${topRank} | summary="${summary}"`,
    );
  });

  // Map photos into the shape the caption helper expects
  const selectedForCaption = selected.map((p) => ({
    filename: p.filename,
    shot_type: p.scoring_meta?.shot_type ?? null,
    subject_summary: p.scoring_meta?.subject_summary ?? null,
  }));

  let caption: string;
  let hashtags: string;

  try {
    const res = await generateInitialCaption({
      artistName: artist.name,
      venue: show.venue,
      city: show.city,
      showDate: show.show_date,
      selectedPhotos: selectedForCaption,
    });
    caption = res.caption;
    hashtags = res.hashtags;
  } catch (err) {
    console.error(
      '  Caption generation failed, falling back to simple caption:',
      err,
    );
    caption = `${artist.name} at ${show.venue ?? 'the venue'} on ${
      show.show_date ?? 'a recent night'
    }. Photos by @mediabytb.`;
    hashtags = `#${artist.name.replace(/\s+/g, '')} #LiveMusic #ConcertPhotography #mediabytb #inyourbones`;
  }

  console.log('  Generated caption:');
  console.log(`    ${caption}`);
  console.log('  Generated hashtags:');
  console.log(`    ${hashtags}`);

  const chosenPhotoIds = selected.map((p) => p.id);

  const { data, error } = await supabaseAdmin
    .from('post_candidates')
    .insert({
      show_id: show.id,
      status: 'ready_for_review',
      proposed_post_time: null,
      chosen_photo_ids: chosenPhotoIds,
      caption_draft: caption,
      hashtags,
    })
    .select('id')
    .single();

  if (error) {
    console.error(
      `  Failed to insert post_candidate for show ${show.id}:`,
      error,
    );
    return;
  }

  console.log(
    `  Created post_candidate ${data?.id} for show ${show.id} (${artist.name}).`,
  );
}

// ---------- Script entrypoint ----------

async function main() {
  const explicitShowId = process.argv[2];

  console.log('--- Generating post candidates ---');

  if (explicitShowId) {
    console.log(`Processing only show ${explicitShowId}...`);
    await createPostCandidateForShow(explicitShowId);
    console.log('--- Done generating post candidates ---');
    return;
  }

  const shows = await getShowsNeedingPostCandidates();
  console.log(`Found ${shows.length} show(s) needing post_candidates.`);

  for (const show of shows) {
    await createPostCandidateForShow(show.id);
  }

  console.log('--- Done generating post candidates ---');
}

main().catch((err) => {
  console.error('Fatal error in generatePostCandidates:', err);
  process.exit(1);
});
