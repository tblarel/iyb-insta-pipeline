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

  if (Object.keys(update).length === 0) {
    return res.status(400).json({ error: 'No valid fields to update' });
  }

  try {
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

    res.json({ id: data?.id, updated: true });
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

app.post('/api/upload-show', upload.array('photos'), async (req, res) => {
  try {
    const { artistName, showDate, venue, city } = req.body;
    const files = req.files as Express.Multer.File[];

    if (!artistName || !showDate || !venue || !files || files.length === 0) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    console.log(`📤 Uploading new show: ${artistName} @ ${venue} (${showDate})`);
    console.log(`   ${files.length} photo(s)`);

    // 1. Upsert artist
    const artistSlug = slugify(artistName);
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
      throw new Error(`Failed to create artist: ${artistError?.message}`);
    }

    // 2. Create Dropbox folder structure
    const dropboxFolderPath = `/${artistName}/${showDate} ${venue}`;
    console.log(`📁 Creating folder: ${dropboxFolderPath}`);

    try {
      await dbx.filesCreateFolderV2({ path: dropboxFolderPath });
    } catch (err: any) {
      if (err.error?.error['.tag'] !== 'path' || err.error?.error?.path['.tag'] !== 'conflict') {
        throw err;
      }
      // Folder already exists, that's fine
    }

    // 3. Upload photos to Dropbox
    console.log(`⬆️  Uploading ${files.length} photo(s) to Dropbox...`);
    const uploadedPaths: string[] = [];

    for (const file of files) {
      const filePath = `${dropboxFolderPath}/${file.originalname}`;
      await dbx.filesUpload({
        path: filePath,
        contents: file.buffer,
        mode: { '.tag': 'overwrite' },
        autorename: false,
        mute: true,
      });
      uploadedPaths.push(filePath.toLowerCase());
      console.log(`   ✓ ${file.originalname}`);
    }

    // 4. Compute folder hash
    const fileList = files.map(f => f.originalname).sort().join('|');
    const folderHash = crypto.createHash('sha256').update(fileList).digest('hex').substring(0, 16);

    // 5. Create show record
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
      throw new Error(`Failed to create show: ${showError?.message}`);
    }

    // 6. Create photo records
    console.log(`💾 Saving ${files.length} photo(s) to database...`);
    const photoInserts = uploadedPaths.map((filePath) => ({
      show_id: show.id,
      filename: path.basename(filePath),
      dropbox_path: filePath,
    }));

    const { error: photosError } = await supabaseAdmin
      .from('photos')
      .insert(photoInserts);

    if (photosError) {
      throw new Error(`Failed to save photos: ${photosError.message}`);
    }

    console.log(`✅ Upload complete!`);
    console.log(`🚀 Starting automated processing...`);

    // 7. Run automated processing pipeline
    try {
      execSync(`npm run build:contact-sheet ${show.id}`, { stdio: 'inherit' });
      execSync(`npm run analyze:contact-sheet ${show.id}`, { stdio: 'inherit' });
      execSync(`npm run gen:post-candidates ${show.id}`, { stdio: 'inherit' });
    } catch (processError) {
      console.error('Processing failed:', processError);
      throw new Error('Upload succeeded but processing failed. Check logs.');
    }

    // 8. Get the created post candidate
    const { data: candidate } = await supabaseAdmin
      .from('post_candidates')
      .select('id')
      .eq('show_id', show.id)
      .single();

    console.log(`🎉 Show uploaded and processed successfully!`);

    res.json({
      success: true,
      showId: show.id,
      candidateId: candidate?.id,
      message: `Show uploaded and processed successfully!`,
    });

  } catch (err: any) {
    console.error('Upload error:', err);
    res.status(500).json({ error: err.message || 'Upload failed' });
  }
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
