// src/scripts/regenerateCaption.ts
import 'dotenv/config';
import { supabaseAdmin } from '../lib/supabaseClient.js';
import { generateCaptionAndHashtags } from '../lib/captionGenerator.js';

type PostCandidateRow = {
  id: string;
  show_id: string;
  caption_draft: string | null;
  hashtags: string | null;
};

type ShowRow = {
  id: string;
  artist_id: string;
  show_date: string | null;
  venue: string | null;
};

type ArtistRow = {
  id: string;
  name: string;
};

async function main() {
  const candidateId = process.argv[2];

  if (!candidateId) {
    console.error(
      'Usage: node --loader ts-node/esm src/scripts/regenerateCaption.ts <post_candidate_id>',
    );
    process.exit(1);
  }

  console.log(`--- Regenerating caption for post_candidate ${candidateId} ---`);

  // 1) Load the post_candidate
  let result = await supabaseAdmin
    .from('post_candidates')
    .select(
      'id, show_id, caption_draft, hashtags, chosen_photo_ids, caption_history',
    )
    .eq('id', candidateId)
    .maybeSingle();
  
  let candidate = result.data;
  let candError = result.error;
  
  // If caption_history column doesn't exist, retry without it
  if (candError && candError.message?.includes('caption_history')) {
    console.log('caption_history column not found, fetching without it');
    result = await supabaseAdmin
      .from('post_candidates')
      .select('id, show_id, caption_draft, hashtags, chosen_photo_ids')
      .eq('id', candidateId)
      .maybeSingle();
    candidate = result.data;
    candError = result.error;
  }
  
  if (candError) {
    console.error('Error fetching post_candidate:', candError);
    process.exit(1);
  }
  if (!candidate) {
    console.error('No post_candidate found with that id.');
    process.exit(1);
  }

  // 2) Load show + artist
  const { data: show, error: showError } = await supabaseAdmin
    .from('shows')
    .select('id, artist_id, show_date, venue')
    .eq('id', candidate.show_id)
    .maybeSingle();

  if (showError || !show) {
    console.error('Error fetching show for candidate:', showError);
    process.exit(1);
  }

  const { data: artist, error: artistError } = await supabaseAdmin
    .from('artists')
    .select('id, name')
    .eq('id', show.artist_id)
    .maybeSingle();

  if (artistError || !artist) {
    console.error('Error fetching artist for show:', artistError);
    process.exit(1);
  }

  const chosenPhotoIds: string[] = candidate.chosen_photo_ids ?? [];
  const photoCount = chosenPhotoIds.length || 1;

  console.log(
    `Show: ${artist.name} @ ${show.venue ?? 'Unknown venue'} (${show.show_date ?? 'no date'})`,
  );
  console.log(`Existing caption:\n${candidate.caption_draft ?? '(none)'}\n`);

  // Collect previous captions for context
  const previousCaptions: string[] = [];
  if (candidate.caption_draft) {
    previousCaptions.push(candidate.caption_draft);
  }
  if (candidate.caption_history && Array.isArray(candidate.caption_history)) {
    previousCaptions.push(...candidate.caption_history);
  }

  if (previousCaptions.length > 0) {
    console.log(`\nPrevious caption attempts (${previousCaptions.length}):`);
    previousCaptions.forEach((c, i) => console.log(`  [${i + 1}] ${c.substring(0, 80)}...`));
    console.log();
  }

  // 3) Generate new caption + hashtags
  const { caption, hashtags } = await generateCaptionAndHashtags({
    artistName: artist.name,
    venue: show.venue,
    showDate: show.show_date,
    photoCount,
    previousCaptions: previousCaptions.length > 0 ? previousCaptions : undefined,
  });

  console.log('New caption:\n', caption);
  console.log('New hashtags:\n', hashtags.join(' '));

  // 4) Update row with history
  const newHistory = candidate.caption_draft
    ? [...(candidate.caption_history || []), candidate.caption_draft]
    : candidate.caption_history || [];

  const updatePayload: any = {
    caption_draft: caption,
    hashtags: hashtags.join(' '),
    caption_history: newHistory,
    updated_at: new Date().toISOString(),
  };

  const { error: updateError } = await supabaseAdmin
    .from('post_candidates')
    .update(updatePayload)
    .eq('id', candidateId);

  if (updateError) {
    console.error('Error updating post_candidate:', updateError);
    // If caption_history doesn't exist, try without it
    if (updateError.message?.includes('caption_history')) {
      console.log('Retrying without caption_history field...');
      const { error: retryError } = await supabaseAdmin
        .from('post_candidates')
        .update({
          caption_draft: caption,
          hashtags: hashtags.join(' '),
          updated_at: new Date().toISOString(),
        })
        .eq('id', candidateId);
      
      if (retryError) {
        console.error('Retry also failed:', retryError);
        process.exit(1);
      }
    } else {
      process.exit(1);
    }
  }

  console.log('\n✔ Updated caption_draft and hashtags.');
}

main().catch((err) => {
  console.error('Fatal error in regenerateCaption:', err);
  process.exit(1);
});
