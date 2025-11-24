// src/scripts/syncDropbox.ts
import { dbx } from '../lib/dropboxClient.js';
import { supabaseAdmin } from '../lib/supabaseClient.js';
import crypto from 'crypto';

type ArtistRow = {
  id: string;
  name: string;
  slug: string | null;
};

function slugify(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '') // remove accents
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function parseShowFolderName(folderName: string): {
  showDate: string | null;
  venue: string | null;
} {
  // Expect: "YYYY-MM-DD Venue Name"
  const datePart = folderName.slice(0, 10);
  const rest = folderName.slice(10).trim();

  // crude validation of datePart
  if (!/^\d{4}-\d{2}-\d{2}$/.test(datePart)) {
    return { showDate: null, venue: null };
  }

  return {
    showDate: datePart, // as string "YYYY-MM-DD"
    venue: rest || null
  };
}

async function upsertArtist(name: string): Promise<ArtistRow> {
  const slug = slugify(name);

  const { data, error } = await supabaseAdmin
    .from('artists')
    .upsert(
      { name, slug },
      { onConflict: 'slug' } // expects slug to be unique
    )
    .select('*')
    .eq('slug', slug)
    .single();

  if (error) {
    console.error('Error upserting artist', name, error);
    throw error;
  }

  return data as ArtistRow;
}

async function upsertShow(params: {
  artistId: string;
  showDate: string | null;
  venue: string | null;
  dropboxPath: string;
  folderHash: string;
}) {
  const { artistId, showDate, venue, dropboxPath, folderHash } = params;

  // Try to find existing show by artist + dropbox_path
  const { data: existing, error: existingError } = await supabaseAdmin
    .from('shows')
    .select('*')
    .eq('artist_id', artistId)
    .eq('dropbox_path', dropboxPath)
    .maybeSingle();

  if (existingError && existingError.code !== 'PGRST116') {
    // PGRST116 = no rows found, safe to ignore
    console.error('Error querying existing show', existingError);
    throw existingError;
  }

  if (existing) {
    // Check if folder contents changed
    if (existing.dropbox_folder_hash !== folderHash) {
      console.log(`    ⚠️  Folder contents changed! Clearing processing flags...`);
      // Clear processing markers so show gets re-processed
      const { error: updateError } = await supabaseAdmin
        .from('shows')
        .update({
          dropbox_folder_hash: folderHash,
          contact_sheet_path: null
        })
        .eq('id', existing.id);
      
      if (updateError) {
        console.error('Error updating show hash', updateError);
      }
      
      return { ...existing, dropbox_folder_hash: folderHash, contact_sheet_path: null };
    }
    return existing;
  }

  const { data, error } = await supabaseAdmin
    .from('shows')
    .insert({
      artist_id: artistId,
      show_date: showDate,
      venue,
      dropbox_path: dropboxPath,
      dropbox_folder_hash: folderHash
    })
    .select('*')
    .single();

  if (error) {
    console.error('Error inserting show', error);
    throw error;
  }

  return data;
}

async function ensurePhotoExists(params: {
  showId: string;
  filename: string;
  dropboxPath: string;
}) {
  const { showId, filename, dropboxPath } = params;

  const { data: existing, error: existingError } = await supabaseAdmin
    .from('photos')
    .select('id')
    .eq('dropbox_path', dropboxPath)
    .maybeSingle();

  if (existingError && existingError.code !== 'PGRST116') {
    console.error('Error querying existing photo', existingError);
    throw existingError;
  }

  if (existing) {
    return existing.id;
  }

  const { data, error } = await supabaseAdmin
    .from('photos')
    .insert({
      show_id: showId,
      filename,
      dropbox_path: dropboxPath
    })
    .select('id')
    .single();

  if (error) {
    console.error('Error inserting photo', error);
    throw error;
  }

  return data.id;
}

async function syncDropbox() {
  console.log('--- Starting Dropbox → Supabase sync ---');

  // 1) List artist folders at app root (your root currently has "J.I.D")
  const rootResp = await dbx.filesListFolder({
    path: '', // app root
    recursive: false
  });

  const artistFolders = rootResp.result.entries.filter(
    (e) => e['.tag'] === 'folder'
  );

  console.log(`Found ${artistFolders.length} artist folders under app root.`);

  for (const artistEntry of artistFolders) {
    if (artistEntry['.tag'] !== 'folder') continue;

    const artistName = artistEntry.name;
    const artistPath = artistEntry.path_lower!; // e.g. "/j.i.d"

    console.log(`\nArtist: ${artistName} (${artistPath})`);

    const artistRow = await upsertArtist(artistName);

    // 2) List show folders under each artist
    const showsResp = await dbx.filesListFolder({
      path: artistPath,
      recursive: false
    });

    const showFolders = showsResp.result.entries.filter(
      (e) => e['.tag'] === 'folder'
    );

    console.log(`  Found ${showFolders.length} show folder(s) for ${artistName}.`);

    for (const showEntry of showFolders) {
      if (showEntry['.tag'] !== 'folder') continue;

      const showFolderName = showEntry.name; // "2025-11-13 Fox Theater Oakland"
      const showPath = showEntry.path_lower!;

      const { showDate, venue } = parseShowFolderName(showFolderName);

      if (!showDate || !venue) {
        console.warn(
          `  [WARN] Skipping show folder "${showFolderName}" – expected "YYYY-MM-DD Venue Name" format.`
        );
        continue;
      }

      console.log(
        `  Show: ${showFolderName} → date=${showDate}, venue="${venue}", path=${showPath}`
      );

      // 3) List image files directly inside show folder
      const filesResp = await dbx.filesListFolder({
        path: showPath,
        recursive: false
      });

      const imageFiles = filesResp.result.entries.filter((e) => {
        if (e['.tag'] !== 'file') return false;
        const lowerName = e.name.toLowerCase();
        return (
          lowerName.endsWith('.jpg') ||
          lowerName.endsWith('.jpeg') ||
          lowerName.endsWith('.png')
        );
      });

      console.log(`    Found ${imageFiles.length} image(s) for this show.`);
      
      // Compute folder hash based on sorted list of filenames
      const fileList = imageFiles
        .map(f => f.name)
        .sort()
        .join('|');
      const folderHash = crypto
        .createHash('sha256')
        .update(fileList)
        .digest('hex')
        .substring(0, 16);

      const showRow = await upsertShow({
        artistId: artistRow.id,
        showDate,
        venue,
        dropboxPath: showPath,
        folderHash
      });

      for (const fileEntry of imageFiles) {
        if (fileEntry['.tag'] !== 'file') continue;
        const fileName = fileEntry.name;
        const filePath = fileEntry.path_lower!;

        await ensurePhotoExists({
          showId: showRow.id,
          filename: fileName,
          dropboxPath: filePath
        });

        console.log(`      Synced photo: ${fileName}`);
      }
    }
  }

  console.log('\n--- Sync complete ---');
}

// CLI entrypoint
syncDropbox().catch((err) => {
  console.error('Fatal error during syncDropbox:', err);
  process.exit(1);
});
