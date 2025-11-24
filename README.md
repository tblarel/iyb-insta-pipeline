# iyb-insta-pipeline

Automated concert photography pipeline for **InYourBones** — from Dropbox photos to AI-curated Instagram carousel posts.

## 🎯 Overview

This TypeScript pipeline automates the entire workflow of concert photography management:
- 📂 Syncs photos from Dropbox
- 🤖 AI-powered photo scoring using GPT-4 Vision
- 🎨 Smart carousel selection (6-10 photos)
- ✍️ Natural Instagram caption generation
- 📊 Contact sheet workflow for batch processing

## 🛠️ Tech Stack

- **TypeScript** (ES Modules)
- **Supabase** - PostgreSQL database for artists, shows, photos, post candidates
- **Dropbox API** - Photo storage and retrieval
- **OpenAI GPT-4 Vision** - Photo scoring and caption generation
- **Sharp** - Image processing for contact sheets

## 📦 Installation

```bash
npm install
```

## ⚙️ Configuration

Create a `.env` file in the project root:

```env
# Dropbox
DROPBOX_ACCESS_TOKEN=your_dropbox_token_here

# Supabase
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_SERVICE_ROLE_KEY=your_service_role_key_here

# OpenAI
OPENAI_API_KEY=sk-your-openai-key-here
```

### Dropbox Folder Structure

Organize your photos in Dropbox with this structure:
```
/Artist Name/
  └── YYYY-MM-DD Venue Name/
      ├── photo1.jpg
      ├── photo2.jpg
      └── photo3.jpg
```

Example:
```
/J.I.D/
  └── 2025-11-13 Fox Theater Oakland/
      ├── @mediabytb_JID-001.jpg
      ├── @mediabytb_JID-002.jpg
      └── ...
```

### Supabase Schema

Your database should have these tables:

**artists**
- `id` (uuid, primary key)
- `name` (text)
- `slug` (text, unique)
- `instagram_handle` (text, nullable)

**shows**
- `id` (uuid, primary key)
- `artist_id` (uuid, foreign key to artists)
- `show_date` (date, nullable)
- `venue` (text, nullable)
- `city` (text, nullable)
- `dropbox_path` (text)
- `dropbox_folder_hash` (text, nullable) - checksum of folder contents for change detection
- `contact_sheet_path` (text, nullable) - path to generated contact sheet

**photos**
- `id` (uuid, primary key)
- `show_id` (uuid, foreign key to shows)
- `filename` (text)
- `dropbox_path` (text, unique)
- `ai_score` (numeric, nullable) - 0-10 rating
- `scoring_meta` (jsonb, nullable) - shot_type, subject_summary, rank_overall, top_pick_rank

**post_candidates**
- `id` (uuid, primary key)
- `show_id` (uuid, foreign key to shows)
- `status` (text) - e.g., "ready_for_review", "locked"
- `proposed_post_time` (timestamp, nullable)
- `chosen_photo_ids` (uuid[], array of photo IDs)
- `caption_draft` (text)
- `caption_history` (text[], nullable) - previous caption versions
- `hashtags` (text)
- `aspect_ratio` (text, nullable) - "square", "portrait", or "landscape"
- `photo_adjustments` (jsonb, nullable) - per-photo position/zoom data

## 🚀 Usage

### ⚡ Quick Start: Automated Workflow

After uploading new show photos to Dropbox, run:

```bash
npm run process:new-shows
```

This **single command** automatically:
1. ✅ Syncs Dropbox photos
2. ✅ Detects shows without contact sheets
3. ✅ Builds contact sheets for each new show
4. ✅ Analyzes photos with AI vision
5. ✅ Generates Instagram post candidates

**Smart Change Detection:** 
- The sync creates a hash of folder contents (sorted filenames)
- Contact sheet paths are saved to database after processing
- If photos are added/removed/renamed, the hash changes → processing flags cleared → re-analysis triggered
- Unchanged shows are skipped automatically - no wasted API calls!
- Run the command anytime - it only processes what needs processing 

Then review in the dashboard:
```bash
npm run admin
# Visit http://localhost:4000
```

### Manual Workflow (Individual Shows)

If you need to process a specific show manually:

```bash
# 1. Sync photos from Dropbox to Supabase
npm run sync:dropbox

# 2. Build contact sheet for a show
npm run build:contact-sheet <show_id>

# 3. Analyze contact sheet: AI scores, ranks, and selects top photos
npm run analyze:contact-sheet <show_id>

# 4. Generate Instagram post candidate with caption
npm run gen:post-candidates <show_id>

# 5. Launch admin dashboard to review posts
npm run admin
# (Dashboard has a 🔄 refresh button to regenerate captions with AI)
```

### Test Connections

```bash
# Test Supabase connection
npm run dev:test-supabase

# Test Dropbox connection
npm run dev:test-dropbox
```

## 📋 Scripts Reference

| Script | Command | Description |
|--------|---------|-------------|
| **🚀 Auto Process** | `npm run process:new-shows` | **One-command workflow: syncs, analyzes & generates posts for all new shows** |
| Admin Dashboard | `npm run admin` | Launch review dashboard (port 4000) |
| Sync Dropbox | `npm run sync:dropbox` | Import photos from Dropbox to DB |
| Build Contact Sheet | `npm run build:contact-sheet <show_id>` | Create visual grid of all photos |
| Analyze Contact Sheet | `npm run analyze:contact-sheet <show_id>` | AI scores, ranks & selects photos |
| Generate Posts | `npm run gen:post-candidates [show_id]` | Create Instagram post candidates |
| Regenerate Caption | `npm run regen:caption <id>` | New caption for existing candidate |

## 🎨 How It Works

### 1. Photo Syncing
- Scans Dropbox for artist folders
- Parses show dates and venues from folder names (format: `YYYY-MM-DD Venue Name`)
- Creates artists, shows, and photo records in Supabase
- Idempotent: safe to run multiple times

### 2. Contact Sheet Analysis
AI vision analyzes all photos at once from a visual grid, evaluating:
- **Subject clarity** - focus and sharpness
- **Energy** - emotional impact and moment
- **Composition** - framing and visual interest
- **Lighting** - quality of light
- **Crowd presence** - live atmosphere
- **Shot type** - tight_artist, full_body, wide_crowd, medium_crowd, detail
- **Overall score** - 0-10 rating (spread across full range)
- **Top picks** - Selects 6-10 best photos for carousel

**Benefits:** Single API call, better context awareness, faster processing

### 3. Smart Carousel Selection
Algorithm picks 6-10 photos ensuring:
- ✅ Hero shot first (preferably tight artist shot)
- ✅ At least one wide crowd/venue shot
- ✅ Variety of shot types
- ✅ Highest scoring images prioritized
- ✅ No near-duplicates

### 4. Caption Generation
AI generates Instagram captions that:
- Sound human and conversational
- Avoid cheesy clichés ("unforgettable night", "electric atmosphere")
- Mention artist, venue, and date
- Include `@mediabytb` credit
- Stay under 60 words
- Provide 5-10 relevant hashtags

## 📊 Database Flow

```
Dropbox → [syncDropbox] → Supabase (artists, shows, photos)
                                ↓
                    [buildContactSheet]
                                ↓
                  contact sheet created
                                ↓
                  [analyzeContactSheet]
                                ↓
       AI scores, ranks & selects top photos
                                ↓
            photos.ai_score + scoring_meta
                                ↓
                [generatePostCandidates]
                                ↓
            post_candidates created
                  (ready for review)
                                ↓
                    [admin dashboard]
                                ↓
               review, edit & approve
```

## 🎯 Why Contact Sheet Analysis?

**Faster and more context-aware:**
- ⚡ Single vision API call vs N individual calls
- 🎨 AI sees all photos together for better comparison
- 🎯 Returns ranked top picks automatically
- 💰 More cost-effective for large shows
- 🧠 Better understanding of variety and duplicates

## 🔧 Development

```bash
# Run TypeScript files directly
npx ts-node --esm src/scripts/<script-name>.ts

# Type check
npx tsc --noEmit
```

## 🗂️ Project Structure

```
src/
├── admin/
│   └── server.ts                         # Express API + dashboard server
├── lib/
│   ├── dropboxClient.ts                  # Dropbox SDK client
│   └── supabaseClient.ts                 # Supabase admin client
├── scripts/
│   ├── syncDropbox.ts                    # Import photos from Dropbox
│   ├── buildContactSheetForShow.ts       # Create visual grid of photos
│   ├── analyzeContactSheet.ts            # AI scoring, ranking & selection
│   ├── generatePostCandidates.ts         # Create IG post candidates
│   └── regenerateCaption.ts              # Update caption for candidate
└── tests/
    ├── testDropbox.ts                    # Test Dropbox connection
    └── testSupabase.ts                   # Test Supabase connection

public/
├── admin.html                            # Dashboard UI
└── admin.js                              # Dashboard client code
```

## 🤝 Contributing

This is a private pipeline for InYourBones concert photography. For questions or issues, contact the maintainer.

## 📝 License

Private project - All rights reserved.

---

**Built for InYourBones** 📸 — Capturing live music moments with AI assistance.
