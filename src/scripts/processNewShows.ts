// src/scripts/processNewShows.ts
// Runs the full pipeline for ALL new shows:
// 1. Sync Dropbox to get new photos
// 2. Find shows without contact sheets
// 3. For each new show:
//    - Build contact sheet
//    - Analyze photos with vision API
//    - Generate post candidates

import { execSync } from 'child_process';
import { supabaseAdmin } from '../lib/supabaseClient.js';
import 'dotenv/config';

function runCommand(command: string, description: string) {
  console.log(`\n📦 ${description}...`);
  console.log(`   Running: ${command}`);
  try {
    execSync(command, { stdio: 'inherit' });
    console.log(`✅ ${description} completed`);
  } catch (error) {
    console.error(`❌ ${description} failed`);
    throw error;
  }
}

async function findShowsWithoutContactSheets(): Promise<Array<{id: string, artist: string, date: string, venue: string, photoCount: number}>> {
  // Get all shows that have photos but no contact sheet
  const { data: shows, error } = await supabaseAdmin
    .from('shows')
    .select(`
      id,
      show_date,
      venue,
      contact_sheet_path,
      photos (id),
      artist:artist_id (
        name
      )
    `)
    .is('contact_sheet_path', null)
    .order('show_date', { ascending: false });

  if (error) {
    console.error('Error fetching shows:', error);
    return [];
  }

  // Filter to only shows with photos and return with metadata
  return (shows || [])
    .filter(s => s.photos && s.photos.length > 0)
    .map(s => ({
      id: s.id,
      artist: (s.artist as any)?.name || 'Unknown Artist',
      date: s.show_date,
      venue: s.venue,
      photoCount: s.photos.length
    }));
}

async function main() {
  console.log('🚀 Starting automated pipeline for new shows');
  console.log('━'.repeat(60));

  try {
    // Step 1: Sync Dropbox
    runCommand('npm run sync:dropbox', 'Step 1: Syncing Dropbox');
    
    // Step 2: Find new shows
    console.log('\n🔍 Finding shows without contact sheets...');
    const newShows = await findShowsWithoutContactSheets();
    
    if (newShows.length === 0) {
      console.log('✨ No new shows found! All shows are already processed.');
      console.log('━'.repeat(60));
      return;
    }
    
    console.log(`📸 Found ${newShows.length} new show(s) to process:`);
    newShows.forEach((show, i) => {
      console.log(`   ${i+1}. ${show.artist} @ ${show.venue} (${show.date}) - ${show.photoCount} photos`);
    });
    
    // Step 3-5: Process each show
    for (let i = 0; i < newShows.length; i++) {
      const show = newShows[i];
      const showNum = i + 1;
      
      console.log('\n' + '═'.repeat(60));
      console.log(`🎵 Processing show ${showNum}/${newShows.length}: ${show.artist} @ ${show.venue}`);
      console.log(`   Date: ${show.date} | Photos: ${show.photoCount}`);
      console.log('═'.repeat(60));
      
      try {
        // Build contact sheet
        runCommand(
          `npm run build:contact-sheet ${show.id}`,
          `Building contact sheet for show ${showNum}`
        );
        
        // Analyze with vision API
        runCommand(
          `npm run analyze:contact-sheet ${show.id}`,
          `Analyzing photos for show ${showNum}`
        );
        
        // Generate post candidates
        runCommand(
          `npm run gen:post-candidates ${show.id}`,
          `Generating post candidates for show ${showNum}`
        );
        
        console.log(`✅ Show ${showNum}/${newShows.length} completed successfully!`);
      } catch (error) {
        console.error(`❌ Show ${showNum}/${newShows.length} failed, continuing to next...`);
      }
    }
    
    console.log('\n' + '━'.repeat(60));
    console.log(`🎉 Pipeline completed! Processed ${newShows.length} show(s)`);
    console.log('📊 Visit http://localhost:4000 to review post candidates');
    console.log('━'.repeat(60));
  } catch (error) {
    console.log('\n' + '━'.repeat(60));
    console.error('💥 Pipeline failed. Check the error above.');
    console.log('━'.repeat(60));
    process.exit(1);
  }
}

main();
