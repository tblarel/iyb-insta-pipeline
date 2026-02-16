import 'dotenv/config';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { supabaseAdmin } from '../lib/supabaseClient.js';
import { Dropbox } from 'dropbox';
import multer from 'multer';
import crypto from 'crypto';
import { execSync } from 'child_process';

const app = express();
const PORT = process.env.ADMIN_PORT || 4000;

// In-memory progress tracker
type UploadProgress = { step: number; message: string; candidateId?: string };
const uploadProgress: Record<string, UploadProgress> = {};
const steps = [
  'Creating Dropbox folder structure',
  'Uploading photos',
  'Saving to database',
  'Building contact sheet',
  'AI analysis & scoring',
  'Generating post candidate',
  'Complete',
];

// ESM dirname
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Dropbox client
const dbx = new Dropbox({
  accessToken: process.env.DROPBOX_ACCESS_TOKEN!,
  fetch,
});

const DROPBOX_ACCESS_TOKEN = process.env.DROPBOX_ACCESS_TOKEN;

app.use(express.json());

// Serve static admin UI
const publicDir = path.join(__dirname, '../../public');
app.use(express.static(publicDir));

app.get('/', (_req, res) => {
  res.sendFile(path.join(publicDir, 'admin.html'));
});

// ---------- Types ----------

type PostCandidateRow = {
  id: string;
  show_id: string;
  status: string;
  proposed_post_time: string | null;
  caption_draft: string | null;
  hashtags: string | null;
  created_at: string;
  chosen_photo_ids: string[] | null;
  photo_adjustments: Record<string, { scale: number; x: number; y: number }> | null;
  aspect_ratio: string | null;
  show: {
    id: string;
    show_date: string | null;
    venue: string | null;
    city: string | null;
    artist: {
      id: string;
      name: string;
      instagram_handle: string | null;
    } | null;
  } | null;
};

type PhotoRow = {
  id: string;
  filename: string;
  dropbox_path: string;
};

// ---------- API: Thumbnail proxy (low-res previews) ----------

app.get('/api/thumbnail', async (req, res) => {
  const pathParam = req.query.path;
  const sizeParam = (req.query.size as string) || 'w256h256';

  if (!pathParam || typeof pathParam !== 'string') {
    return res.status(400).json({ error: 'Missing ?path query param' });
  }

  if (!DROPBOX_ACCESS_TOKEN) {
    console.error('[thumbnail] DROPBOX_ACCESS_TOKEN is not set');
    return res.status(500).json({ error: 'Dropbox token not configured' });
  }

  try {
    const response = await fetch(
      'https://content.dropboxapi.com/2/files/get_thumbnail_v2',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${DROPBOX_ACCESS_TOKEN}`,
          'Content-Type': 'application/octet-stream',
          'Dropbox-API-Arg': JSON.stringify({
            resource: { '.tag': 'path', path: pathParam },
            format: { '.tag': 'jpeg' },
            size: { '.tag': sizeParam },
          }),
        },
        body: '',
      },
    );

    if (!response.ok) {
      const text = await response.text();
      console.error(
        '[thumbnail] Dropbox error',
        response.status,
        response.statusText,
        text,
      );
      return res
        .status(response.status)
        .json({ error: 'dropbox_error', raw_status: response.status });
    }

    const contentType = response.headers.get('content-type') || 'image/jpeg';
    res.setHeader('Content-Type', contentType);

    const buffer = Buffer.from(await response.arrayBuffer());
    res.send(buffer);
  } catch (err) {
    console.error('[thumbnail] Unexpected error', err);
    res.status(500).json({ error: 'thumbnail_failed' });
  }
});

// ---------- API: List candidates ----------

app.get('/api/post-candidates', async (_req, res) => {
  try {
    const { data, error } = await supabaseAdmin
      .from('post_candidates')
      .select(
        `
        id,
        show_id,
        status,
        proposed_post_time,
        caption_draft,
        hashtags,
        created_at,
        chosen_photo_ids,
        photo_adjustments,
        aspect_ratio,
        show:show_id (
          id,
          show_date,
          venue,
          city,
          artist:artist_id (
            id,
            name,
            instagram_handle
          )
        )
      `,
      )
      .order('created_at', { ascending: false });

    if (error) {
      console.error('Error fetching post_candidates:', error);
      return res.status(500).json({ error: error.message });
    }

    const rows = (data ?? []) as PostCandidateRow[];

    const response = rows.map((pc) => ({
      id: pc.id,
      show_id: pc.show_id,
      status: pc.status,
      proposed_post_time: pc.proposed_post_time,
      caption_draft: pc.caption_draft,
      hashtags: pc.hashtags,
      created_at: pc.created_at,
      show: pc.show
        ? {
            id: pc.show.id,
            show_date: pc.show.show_date,
            venue: pc.show.venue,
            city: pc.show.city,
          }
        : null,
      artist: pc.show?.artist
        ? {
            id: pc.show.artist.id,
            name: pc.show.artist.name,
            instagram_handle: pc.show.artist.instagram_handle,
          }
        : null,
    }));

    res.json(response);
  } catch (err: any) {
    console.error('Unexpected error in GET /api/post-candidates:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ---------- API: Get single candidate + photos ----------

app.get('/api/post-candidates/:id', async (req, res) => {
  const { id } = req.params;

  try {
    const { data, error } = await supabaseAdmin
      .from('post_candidates')
      .select(
        `
        id,
        show_id,
        status,
        proposed_post_time,
        caption_draft,
        hashtags,
        created_at,
        chosen_photo_ids,
        photo_adjustments,
        aspect_ratio,
        show:show_id (
          id,
          show_date,
          venue,
          city,
          artist:artist_id (
            id,
            name,
            instagram_handle
          )
        )
      `,
      )
      .eq('id', id)
      .single();

    if (error || !data) {
      console.error('Error fetching post_candidate:', error);
      return res
        .status(404)
        .json({ error: `Post candidate ${id} not found` });
    }

    console.log('🔍 Raw Supabase data:', {
      photo_adjustments: data.photo_adjustments,
      aspect_ratio: data.aspect_ratio,
    });

    const pc = data as PostCandidateRow;
    const chosenPhotoIds = pc.chosen_photo_ids ?? [];

    // Fetch chosen photos
    let photos: PhotoRow[] = [];
    if (chosenPhotoIds.length > 0) {
      const { data: photoRows, error: photoError } = await supabaseAdmin
        .from('photos')
        .select('id, filename, dropbox_path')
        .in('id', chosenPhotoIds);

      if (photoError) {
        console.error('Error fetching photos:', photoError);
        return res.status(500).json({ error: photoError.message });
      }

      const photoMap = new Map<string, PhotoRow>();
      (photoRows ?? []).forEach((p) => photoMap.set(p.id, p as PhotoRow));

      photos = chosenPhotoIds
        .map((pid) => photoMap.get(pid))
        .filter((p): p is PhotoRow => !!p);
    }

    // Fetch *all* show photos (for "Add from show")
    const { data: allPhotoRows, error: allPhotosError } = await supabaseAdmin
      .from('photos')
      .select('id, filename, dropbox_path')
      .eq('show_id', pc.show_id)
      .order('filename', { ascending: true });

    if (allPhotosError) {
      console.error('Error fetching all show photos:', allPhotosError);
      return res.status(500).json({ error: allPhotosError.message });
    }

    const allPhotos = (allPhotoRows ?? []) as PhotoRow[];

    async function toTempLink(p: PhotoRow) {
      try {
        const tmp = await dbx.filesGetTemporaryLink({ path: p.dropbox_path });
        const link = (tmp.result as any).link as string;
        return {
          id: p.id,
          filename: p.filename,
          dropbox_path: p.dropbox_path,
          image_url: link,
        };
      } catch (err) {
        console.error(
          `Failed to get temporary link for ${p.dropbox_path}:`,
          err,
        );
        return {
          id: p.id,
          filename: p.filename,
          dropbox_path: p.dropbox_path,
          image_url: null,
        };
      }
    }

    const [photoResponses, allPhotoResponses] = await Promise.all([
      Promise.all(photos.map(toTempLink)),
      Promise.all(allPhotos.map(toTempLink)),
    ]);

    res.json({
      id: pc.id,
      show_id: pc.show_id,
      status: pc.status,
      proposed_post_time: pc.proposed_post_time,
      caption_draft: pc.caption_draft,
      hashtags: pc.hashtags,
      created_at: pc.created_at,
      chosen_photo_ids: pc.chosen_photo_ids,
      photo_adjustments: pc.photo_adjustments,
      aspect_ratio: pc.aspect_ratio,
      show: pc.show
        ? {
            id: pc.show.id,
            show_date: pc.show.show_date,
            venue: pc.show.venue,
            city: pc.show.city,
          }
        : null,
      artist: pc.show?.artist
        ? {
            id: pc.show.artist.id,
            name: pc.show.artist.name,
            instagram_handle: pc.show.artist.instagram_handle,
          }
        : null,
      photos: photoResponses,
      all_show_photos: allPhotoResponses,
    });
  } catch (err: any) {
    console.error('Unexpected error in GET /api/post-candidates/:id:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ---------- API: Update candidate ----------

app.patch('/api/post-candidates/:id', async (req, res) => {
  const { id } = req.params;
  const {
    caption_draft,
    hashtags,
    proposed_post_time,
    chosen_photo_ids,
    status,
    photo_adjustments,
    aspect_ratio,
    show_date,
  } = req.body || {};

  const update: any = {};
  if (typeof caption_draft === 'string') update.caption_draft = caption_draft;
  if (typeof hashtags === 'string') update.hashtags = hashtags;
  if (typeof proposed_post_time === 'string' || proposed_post_time === null) {
    update.proposed_post_time = proposed_post_time;
  }
  if (Array.isArray(chosen_photo_ids)) {
    update.chosen_photo_ids = chosen_photo_ids;
  }
  if (typeof status === 'string') {
    update.status = status;
  }
  if (photo_adjustments && typeof photo_adjustments === 'object') {
    update.photo_adjustments = photo_adjustments;
  }
  if (typeof aspect_ratio === 'string') {
    update.aspect_ratio = aspect_ratio;
  }

  // Unified show date update logic
  let showDateChanged = false;
  let showId = null;
  let oldShowDate = null;
  let newShowDate = null;
  let venue = null;
  let artistName = null;
  let oldDropboxPath = null;
  let newDropboxPath = null;

  if (typeof show_date === 'string') {
    // Fetch candidate to get show_id
    const { data: candidate, error: candidateError } = await supabaseAdmin
      .from('post_candidates')
      .select('show_id')
      .eq('id', id)
      .single();
    if (candidateError || !candidate) {
      return res.status(404).json({ error: 'Candidate not found' });
    }
    showId = candidate.show_id;
    // Fetch show details
    const { data: show, error: showError } = await supabaseAdmin
      .from('shows')
      .select('id, show_date, venue, dropbox_path, artist_id')
      .eq('id', showId)
      .single();
    if (showError || !show) {
      return res.status(404).json({ error: 'Show not found' });
    }
    oldShowDate = show.show_date;
    venue = show.venue;
    oldDropboxPath = show.dropbox_path;
    // Only update if changed
    if (show_date !== oldShowDate) {
      showDateChanged = true;
      newShowDate = show_date;
      // Fetch artist name
      const { data: artist, error: artistError } = await supabaseAdmin
        .from('artists')
        .select('name')
        .eq('id', show.artist_id)
        .single();
      if (artistError || !artist) {
        return res.status(404).json({ error: 'Artist not found' });
      }
      artistName = artist.name;
      newDropboxPath = `/${artistName}/${newShowDate} ${venue}`;
    }
  }

  try {
    // Update candidate fields
    const { data, error } = await supabaseAdmin
      .from('post_candidates')
      .update(update)
      .eq('id', id)
      .select('id')
      .single();

    if (error) {
      console.error('Error updating post_candidate:', error);
      return res.status(500).json({ error: error.message });
    }

    // If show date changed, update show, rename Dropbox folder, update photo paths
    if (showDateChanged && showId && newDropboxPath && oldDropboxPath) {
      // Rename Dropbox folder
      try {
        await dbx.filesMoveV2({ from_path: oldDropboxPath, to_path: newDropboxPath, autorename: false });
      } catch (err) {
        return res.status(500).json({ error: 'Dropbox folder rename failed', details: err });
      }
      // Update show date and dropbox_path in DB
      const { error: updateShowError } = await supabaseAdmin
        .from('shows')
        .update({ show_date: newShowDate, dropbox_path: newDropboxPath })
        .eq('id', showId);
      if (updateShowError) {
        return res.status(500).json({ error: 'Failed to update show in DB', details: updateShowError });
      }
      // Update dropbox_path for all photos in this show
      const { data: photos, error: photosError } = await supabaseAdmin
        .from('photos')
        .select('id, dropbox_path')
        .eq('show_id', showId);
      if (photosError) {
        return res.status(500).json({ error: 'Failed to fetch photos for show', details: photosError });
      }
      if (Array.isArray(photos)) {
        for (const photo of photos) {
          let newPath = photo.dropbox_path;
          if (typeof oldDropboxPath === 'string' && newPath.startsWith(oldDropboxPath)) {
            newPath = newDropboxPath + newPath.slice(oldDropboxPath.length);
          }
          await supabaseAdmin
            .from('photos')
            .update({ dropbox_path: newPath })
            .eq('id', photo.id);
        }
      }
      // Regenerate caption for candidate (optional: call script)
      try {
        const { execSync } = require('child_process');
        execSync(`npm run regen:caption ${id}`, { stdio: 'inherit' });
      } catch (err) {
        console.log('Caption regeneration failed:', err);
      }
    }

    res.json({ id: data?.id, updated: true, show_date: showDateChanged ? newShowDate : undefined });
  } catch (err: any) {
    console.error('Unexpected error in PATCH /api/post-candidates/:id:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ---------- API: Delete candidate ----------

app.delete('/api/post-candidates/:id', async (req, res) => {
  const { id } = req.params;

  try {
    const { error } = await supabaseAdmin
      .from('post_candidates')
      .delete()
      .eq('id', id);

    if (error) {
      console.error('Error deleting post_candidate:', error);
      return res.status(500).json({ error: error.message });
    }

    res.json({ id, deleted: true });
  } catch (err: any) {
    console.error('Unexpected error in DELETE /api/post-candidates/:id:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ---------- API: Regenerate caption ----------

app.post('/api/post-candidates/:id/regenerate-caption', async (req, res) => {
  const { id } = req.params;

  try {
    // Import caption generator
    const { generateCaptionAndHashtags } = await import('../lib/captionGenerator.js');

    // 1) Load the post_candidate
    let candidate: any = null;
    let candError: any = null;
    
    // Try with caption_history first
    const result = await supabaseAdmin
      .from('post_candidates')
      .select('id, show_id, chosen_photo_ids, caption_draft, caption_history')
      .eq('id', id)
      .maybeSingle();
    
    candidate = result.data;
    candError = result.error;
    
    // If caption_history column doesn't exist, retry without it
    if (candError && candError.message?.includes('caption_history')) {
      console.log('caption_history column not found, fetching without it');
      const fallbackResult = await supabaseAdmin
        .from('post_candidates')
        .select('id, show_id, chosen_photo_ids, caption_draft')
        .eq('id', id)
        .maybeSingle();
      candidate = fallbackResult.data;
      candError = fallbackResult.error;
    }

    if (candError) {
      console.error('Error fetching post_candidate:', candError);
      return res.status(500).json({ error: `Database error: ${candError.message}` });
    }

    if (!candidate) {
      console.error(`Post candidate not found with id: ${id}`);
      return res.status(404).json({ error: 'Post candidate not found' });
    }

    // 2) Load show + artist
    const { data: show, error: showError } = await supabaseAdmin
      .from('shows')
      .select('id, artist_id, show_date, venue')
      .eq('id', candidate.show_id)
      .maybeSingle();

    if (showError || !show) {
      return res.status(500).json({ error: 'Failed to load show' })
;
    }

    const { data: artist, error: artistError } = await supabaseAdmin
      .from('artists')
      .select('id, name')
      .eq('id', show.artist_id)
      .maybeSingle();

    if (artistError || !artist) {
      return res.status(500).json({ error: 'Failed to load artist' });
    }

    const photoCount = (candidate.chosen_photo_ids ?? []).length || 1;

    // Collect previous captions for context
    const previousCaptions: string[] = [];
    if (candidate.caption_draft) {
      previousCaptions.push(candidate.caption_draft);
    }
    if (candidate.caption_history && Array.isArray(candidate.caption_history)) {
      previousCaptions.push(...candidate.caption_history);
    }

    // 3) Generate new caption using shared function
    const { caption, hashtags } = await generateCaptionAndHashtags({
      artistName: artist.name,
      venue: show.venue,
      showDate: show.show_date,
      photoCount,
      previousCaptions: previousCaptions.length > 0 ? previousCaptions : undefined,
    });

    // 4) Update database with new caption and history
    const newHistory = candidate.caption_draft
      ? [...(candidate.caption_history || []), candidate.caption_draft]
      : candidate.caption_history || [];

    const updatePayload: any = {
      caption_draft: caption,
      hashtags: hashtags.join(' '),
    };

    // Only update caption_history if the column exists (graceful degradation)
    // We'll try to update it, and if it fails, fall back to just caption/hashtags
    updatePayload.caption_history = newHistory;

    const { error: updateError } = await supabaseAdmin
      .from('post_candidates')
      .update(updatePayload)
      .eq('id', id);

    if (updateError) {
      console.error('Error updating caption:', updateError);
      // If caption_history column doesn't exist, try without it
      if (updateError.message?.includes('caption_history')) {
        console.log('Retrying update without caption_history field...');
        const { error: retryError } = await supabaseAdmin
          .from('post_candidates')
          .update({
            caption_draft: caption,
            hashtags: hashtags.join(' '),
          })
          .eq('id', id);
        
        if (retryError) {
          console.error('Retry also failed:', retryError);
          return res.status(500).json({ error: retryError.message });
        }
      } else {
        return res.status(500).json({ error: updateError.message });
      }
    }

    res.json({
      caption,
      hashtags: hashtags.join(' '),
      success: true,
    });
  } catch (err: any) {
    console.error('Error in regenerate-caption:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ---------- API: Upload new show ----------

const upload = multer({ storage: multer.memoryStorage() });

function slugify(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}


const { randomUUID } = crypto;


app.post('/api/upload-show', upload.array('photos'), async (req, res) => {
  // Generate a unique uploadId for this session
  const uploadId = randomUUID();
  uploadProgress[uploadId] = { step: 0, message: steps[0] };
  
  console.log('═══════════════════════════════════════════════════════');
  console.log('🚀 [UPLOAD] New upload request received');
  console.log('📋 [UPLOAD] Upload ID:', uploadId);

  // Store files and fields in memory for background task
  const { artistName, showDate, venue, city } = req.body;
  const files = req.files as Express.Multer.File[];
  
  console.log('📝 [UPLOAD] Form data received:');
  console.log('   - Artist Name:', artistName);
  console.log('   - Show Date:', showDate);
  console.log('   - Venue:', venue);
  console.log('   - City:', city);
  console.log('   - Number of files:', files ? files.length : 0);
  if (files && files.length > 0) {
    console.log('   - Files:', files.map(f => f.originalname).join(', '));
  }

  // Respond immediately with uploadId
  console.log('✅ [UPLOAD] Responding with uploadId, starting background processing...');
  res.status(200).json({ uploadId });

  // Start background async task
  (async () => {
    try {
      console.log('🔄 [UPLOAD] Background task started for uploadId:', uploadId);
      
      // Validate required fields
      console.log('✔️  [UPLOAD] Validating required fields...');
      if (!artistName || !showDate || !venue || !files || files.length === 0) {
        console.error('❌ [UPLOAD] Validation failed - missing required fields:');
        console.error('   - artistName:', artistName ? '✓' : '✗ MISSING');
        console.error('   - showDate:', showDate ? '✓' : '✗ MISSING');
        console.error('   - venue:', venue ? '✓' : '✗ MISSING');
        console.error('   - files:', files && files.length > 0 ? '✓' : '✗ MISSING or EMPTY');
        uploadProgress[uploadId] = { step: 0, message: 'Missing required fields' };
        return;
      }
      console.log('✅ [UPLOAD] All required fields present');

      // 1. Upsert artist
      console.log('');
      console.log('👤 [UPLOAD] Step 1: Creating/finding artist...');
      uploadProgress[uploadId] = { step: 0, message: steps[0] };
      const artistSlug = slugify(artistName);
      console.log(`[UPLOAD] Artist slug: ${artistSlug}`);
      console.log('[UPLOAD] Performing artist upsert in database...');
      const { data: artist, error: artistError } = await supabaseAdmin
        .from('artists')
        .upsert(
          { name: artistName, slug: artistSlug },
          { onConflict: 'slug' }
        )
        .select('*')
        .eq('slug', artistSlug)
        .single();
      if (artistError || !artist) {
        console.error('❌ [UPLOAD] Artist creation/retrieval failed!');
        console.error('   - Error:', artistError);
        uploadProgress[uploadId] = { step: 0, message: `Failed to create artist: ${artistError?.message}` };
        return;
      }
      console.log('✅ [UPLOAD] Artist ready:', artist.name, '(ID:', artist.id + ')');

      // 2. Create Dropbox folder structure
      console.log('');
      console.log('📁 [UPLOAD] Step 2: Creating Dropbox folder structure...');
      uploadProgress[uploadId] = { step: 1, message: steps[1] };
      const dropboxFolderPath = `/${artistName}/${showDate} ${venue}`;
      console.log(`[UPLOAD] Target Dropbox folder: ${dropboxFolderPath}`);
      // Ensure parent artist folder exists before creating show folder
      const artistFolderPath = `/${artistName}`;
      console.log(`[UPLOAD] Checking if artist folder exists: ${artistFolderPath}`);
      let artistFolderExists = false;
      try {
        const folderCheck = await dbx.filesListFolder({ path: artistFolderPath });
        artistFolderExists = true;
        console.log(`✅ [UPLOAD] Artist folder already exists: ${artistFolderPath}`);
      } catch (listErr: any) {
        console.log(`[UPLOAD] Artist folder check error:`, listErr?.status, listErr?.error?.error?.['.tag']);
        if (listErr?.status === 409 && listErr?.error?.error?.['.tag'] === 'path') {
          // Parent folder does not exist, create it
          console.log(`[UPLOAD] Artist folder doesn't exist, creating: ${artistFolderPath}`);
          try {
            await dbx.filesCreateFolderV2({ path: artistFolderPath });
            console.log(`✅ [UPLOAD] Created artist folder: ${artistFolderPath}`);
            artistFolderExists = true;
          } catch (createErr: any) {
            const isArtistConflict = createErr?.status === 409 && createErr?.error?.error?.['.tag'] === 'path' && createErr?.error?.error?.path?.['.tag'] === 'conflict';
            if (isArtistConflict) {
              console.log(`[UPLOAD] Artist folder already exists after create attempt (race condition): ${artistFolderPath}`);
              artistFolderExists = true;
            } else {
              console.error(`❌ [UPLOAD] Failed to create artist folder:`, createErr);
              console.error('   - Status:', createErr?.status);
              console.error('   - Error:', createErr?.error);
              uploadProgress[uploadId] = { step: 1, message: `Failed to create artist folder: ${createErr.message}` };
              return;
            }
          }
        } else {
          console.error(`❌ [UPLOAD] Unexpected error checking artist folder:`, listErr);
        }
      }
      // Now create the show folder
      console.log(`[UPLOAD] Creating show folder: ${dropboxFolderPath}`);
      try {
        await dbx.filesCreateFolderV2({ path: dropboxFolderPath });
        console.log(`✅ [UPLOAD] Show folder created: ${dropboxFolderPath}`);
      } catch (err: any) {
        // Dropbox SDK error for folder already exists (409)
        const isConflict = err?.status === 409 && err?.error?.error?.['.tag'] === 'path' && err?.error?.error?.path?.['.tag'] === 'conflict';
        if (isConflict) {
          console.log(`⚠️  [UPLOAD] Show folder already exists, continuing: ${dropboxFolderPath}`);
        } else {
          console.error(`❌ [UPLOAD] Failed to create show folder!`);
          console.error('   - Status:', err?.status);
          console.error('   - Error tag:', err?.error?.error?.['.tag']);
          console.error('   - Full error:', JSON.stringify(err, null, 2));
          uploadProgress[uploadId] = { step: 1, message: `Failed to create show folder: ${err.message}` };
          return;
        }
      }

      // 3. Upload photos to Dropbox
      console.log('');
      console.log('⬆️  [UPLOAD] Step 3: Uploading photos to Dropbox...');
      uploadProgress[uploadId] = { step: 2, message: steps[2] };
      const uploadedPaths: string[] = [];
      console.log(`[UPLOAD] Uploading ${files.length} photos...`);
      for (const file of files) {
        const filePath = `${dropboxFolderPath}/${file.originalname}`;
        console.log(`   - Uploading: ${file.originalname} (${(file.size / 1024).toFixed(1)} KB)`);
        try {
          await dbx.filesUpload({
            path: filePath,
            contents: file.buffer,
            mode: { '.tag': 'overwrite' },
            autorename: false,
            mute: true,
          });
          uploadedPaths.push(filePath.toLowerCase());
          console.log(`   ✓ Uploaded: ${file.originalname}`);
        } catch (uploadErr: any) {
          console.error(`   ❌ Failed to upload ${file.originalname}:`, uploadErr);
          throw uploadErr;
        }
      }
      console.log(`✅ [UPLOAD] All ${files.length} photos uploaded successfully`);

      // 4. Compute folder hash
      console.log('');
      console.log('🔐 [UPLOAD] Step 4: Computing folder hash...');
      uploadProgress[uploadId] = { step: 3, message: steps[3] };
      const fileList = files.map(f => f.originalname).sort().join('|');
      const folderHash = crypto.createHash('sha256').update(fileList).digest('hex').substring(0, 16);
      console.log(`[UPLOAD] Folder hash computed: ${folderHash}`);

      // 5. Create show record
      console.log('');
      console.log('💾 [UPLOAD] Step 5: Creating show record in database...');
      uploadProgress[uploadId] = { step: 4, message: steps[4] };
      console.log('[UPLOAD] Show data:');
      console.log('   - artist_id:', artist.id);
      console.log('   - show_date:', showDate);
      console.log('   - venue:', venue);
      console.log('   - city:', city || null);
      console.log('   - dropbox_path:', dropboxFolderPath.toLowerCase());
      console.log('   - dropbox_folder_hash:', folderHash);
      const { data: show, error: showError } = await supabaseAdmin
        .from('shows')
        .insert({
          artist_id: artist.id,
          show_date: showDate,
          venue,
          city: city || null,
          dropbox_path: dropboxFolderPath.toLowerCase(),
          dropbox_folder_hash: folderHash,
        })
        .select('*')
        .single();
      if (showError || !show) {
        console.error('❌ [UPLOAD] Failed to create show record!');
        console.error('   - Error:', showError);
        uploadProgress[uploadId] = { step: 4, message: `Failed to create show: ${showError?.message}` };
        return;
      }
      console.log('✅ [UPLOAD] Show record created with ID:', show.id);

      // 6. Create photo records
      console.log('');
      console.log('📸 [UPLOAD] Step 6: Creating photo records in database...');
      uploadProgress[uploadId] = { step: 5, message: steps[5] };
      const photoInserts = uploadedPaths.map((filePath) => ({
        show_id: show.id,
        filename: path.basename(filePath),
        dropbox_path: filePath,
      }));
      console.log(`[UPLOAD] Inserting ${photoInserts.length} photo records...`);
      const { error: photosError } = await supabaseAdmin
        .from('photos')
        .insert(photoInserts);
      if (photosError) {
        console.error('❌ [UPLOAD] Failed to create photo records!');
        console.error('   - Error:', photosError);
        uploadProgress[uploadId] = { step: 5, message: `Failed to save photos: ${photosError.message}` };
        return;
      }
      console.log('✅ [UPLOAD] All photo records created successfully');

      // 7. Run automated processing pipeline
      console.log('');
      console.log('🤖 [UPLOAD] Step 7: Running automated processing pipeline...');
      uploadProgress[uploadId] = { step: 6, message: steps[6] };
      try {
        console.log('[UPLOAD] Running: npm run build:contact-sheet', show.id);
        execSync(`npm run build:contact-sheet ${show.id}`, { stdio: 'inherit' });
        console.log('✓ Contact sheet built');
        
        console.log('[UPLOAD] Running: npm run analyze:contact-sheet', show.id);
        execSync(`npm run analyze:contact-sheet ${show.id}`, { stdio: 'inherit' });
        console.log('✓ Contact sheet analyzed');
        
        console.log('[UPLOAD] Running: npm run gen:post-candidates', show.id);
        execSync(`npm run gen:post-candidates ${show.id}`, { stdio: 'inherit' });
        console.log('✓ Post candidate generated');
        
        console.log('✅ [UPLOAD] Processing pipeline completed successfully');
      } catch (processError: any) {
        console.error('❌ [UPLOAD] Processing pipeline failed!');
        console.error('   - Error:', processError.message);
        console.error('   - Stack:', processError.stack);
        uploadProgress[uploadId] = { step: 6, message: `Processing failed: ${processError.message}` };
        return;
      }

      // 8. Get the created post candidate
      console.log('');
      console.log('🎯 [UPLOAD] Step 8: Fetching created post candidate...');
      const { data: candidate } = await supabaseAdmin
        .from('post_candidates')
        .select('id')
        .eq('show_id', show.id)
        .single();

      if (candidate) {
        console.log('✅ [UPLOAD] Post candidate found with ID:', candidate.id);
      } else {
        console.log('⚠️  [UPLOAD] No post candidate found (this may be expected in some cases)');
      }
      
      uploadProgress[uploadId] = { step: 7, message: 'Complete', candidateId: candidate?.id };
      console.log('');
      console.log('🎉 [UPLOAD] Upload process completed successfully!');
      console.log('═══════════════════════════════════════════════════════');
      setTimeout(() => { delete uploadProgress[uploadId]; }, 60000);

    } catch (err: any) {
      console.error('');
      console.error('💥 [UPLOAD] FATAL ERROR in upload process!');
      console.error('═══════════════════════════════════════════════════════');
      console.error('Upload ID:', uploadId);
      console.error('Error message:', err.message);
      console.error('Error stack:', err.stack);
      console.error('Error details:', JSON.stringify(err, null, 2));
      console.error('═══════════════════════════════════════════════════════');
      uploadProgress[uploadId] = { step: 0, message: err.message || 'Upload failed' };
    }
  })();
});

// SSE endpoint for upload progress
app.get('/api/upload-progress/:uploadId', (req, res) => {
  const { uploadId } = req.params;
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  let lastStep = -1;
  const interval = setInterval(() => {
    const progress = uploadProgress[uploadId];
    if (progress && progress.step !== lastStep) {
      res.write(`data: ${JSON.stringify(progress)}\n\n`);
      lastStep = progress.step;
      if (progress.step === 7) {
        clearInterval(interval);
        res.end();
      }
    }
    if (!progress) {
      clearInterval(interval);
      res.end();
    }
  }, 500);

  req.on('close', () => {
    clearInterval(interval);
  });
});


// ---------- Serve upload page ----------

app.get('/upload', (_req, res) => {
  res.sendFile(path.join(publicDir, 'upload.html'));
});

// ---------- Start server ----------

app.listen(PORT, () => {
  console.log(`Admin dashboard server running on http://localhost:${PORT}`);
  console.log(`Upload page: http://localhost:${PORT}/upload`);
});
