// src/lib/captionGenerator.ts
import OpenAI from 'openai';

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY!,
});

export async function generateCaptionAndHashtags(params: {
  artistName: string;
  venue: string | null;
  showDate: string | null;
  photoCount: number;
  previousCaptions?: string[];
}): Promise<{ caption: string; hashtags: string[] }> {
  const { artistName, venue, showDate, photoCount, previousCaptions } = params;

  const dateString = showDate
    ? new Date(showDate).toLocaleDateString('en-US', {
        month: 'numeric',
        day: 'numeric',
        year: 'numeric',
      })
    : 'recent show';

  // Calculate time context
  const today = new Date();
  const showDateObj = showDate ? new Date(showDate) : null;
  let timeContext = 'recent show';
  let daysAgo = 0;

  if (showDateObj) {
    daysAgo = Math.floor(
      (today.getTime() - showDateObj.getTime()) / (1000 * 60 * 60 * 24)
    );

    if (daysAgo === 0) {
      timeContext = 'tonight';
    } else if (daysAgo === 1) {
      timeContext = 'last night';
    } else if (daysAgo < 7) {
      timeContext = `${daysAgo} days ago`;
    } else if (daysAgo < 30) {
      const weeksAgo = Math.floor(daysAgo / 7);
      timeContext = weeksAgo === 1 ? 'last week' : `${weeksAgo} weeks ago`;
    } else if (daysAgo < 365) {
      const monthsAgo = Math.floor(daysAgo / 30);
      timeContext =
        monthsAgo === 1 ? 'last month' : `${monthsAgo} months ago`;
    } else {
      const yearsAgo = Math.floor(daysAgo / 365);
      timeContext = yearsAgo === 1 ? 'last year' : `${yearsAgo} years ago`;
    }
  }

  const userPrompt = `
You are writing an Instagram carousel caption for a live music photography page called "InYourBones".

Write like a real human who actually went to the show:
- Casual, conversational tone
- 2–4 short sentences max
- You can break into at most 2 paragraphs (1 blank line), but keep it tight
- No cheesy clichés or promo-speak

AVOID phrases like:
- "unforgettable night"
- "raw energy"
- "electric atmosphere"
- "lit up the venue"
- "captured the intensity"
- "vibed hard under the pulse of vivid stage lights"

Instead:
- Sound like a photographer talking to their followers
- It's okay to hint at vibes like singalongs, mosh moments, crowd yelling every word, big drops, etc.
- Keep it specific enough to feel real, but don't invent fake details

Show details:
- Artist: ${artistName}
- Venue: ${venue ?? 'Unknown venue'}
- Date: ${dateString}
- Time context: This show was ${timeContext} (${daysAgo} days ago from today's date)
- Number of photos in the carousel: ${photoCount}

IMPORTANT TIME CONTEXT:
- If the show was more than a week ago, make it clear this is from the archives/throwback
- Use phrases like "throwing it back to...", "digging through the archives...", "back in [month]...", etc.
- If it's recent (within a week), you can be more immediate
- Be accurate about timing - don't say "last night" if it was weeks/months ago

${
  previousCaptions && previousCaptions.length > 0
    ? `PREVIOUS CAPTIONS TO AVOID REPEATING:
The following caption(s) were previously generated but weren't quite right. Generate something DIFFERENT that avoids repeating the same phrases, clichés, or mistakes:

${previousCaptions.map((c, i) => `[Previous attempt ${i + 1}]: ${c}`).join('\n\n')}

Make sure your new caption uses fresh language and different phrasing.
`
    : ''
}
Requirements:
- Do NOT mention the number of photos explicitly.
- Include a short credit like "Photos by @mediabytb" at the end.
- Do NOT use exclamation marks more than once.
- Keep total length under ~60 words.

Hashtags:
- Return 5–10 short hashtags.
- Include at least "#mediabytb" and "#inyourbones" plus relevant artist/venue/genre tags.

Output JSON ONLY in the following format (no backticks, no extra text):

{
  "caption": "your caption text here",
  "hashtags": ["#tag1", "#tag2", "#tag3", ...]
}
  `.trim();

  const completion = await openai.chat.completions.create({
    model: 'gpt-4o-mini',
    response_format: { type: 'json_object' },
    messages: [
      {
        role: 'system',
        content:
          'You are an assistant that writes Instagram captions and hashtags as JSON. The style is casual, concise, and non-cheesy.',
      },
      { role: 'user', content: userPrompt },
    ],
  });

  const content = completion.choices[0].message.content;
  if (!content) {
    throw new Error('OpenAI returned empty content for caption.');
  }

  let parsed: any;
  try {
    parsed = JSON.parse(content);
  } catch (err) {
    console.error('Failed to parse JSON from OpenAI:', content);
    throw err;
  }

  const caption = typeof parsed.caption === 'string' ? parsed.caption : '';
  const hashtags: string[] = Array.isArray(parsed.hashtags)
    ? parsed.hashtags.filter((h: any) => typeof h === 'string')
    : [];

  return { caption, hashtags };
}

/**
 * Generate caption for initial post candidate creation with photo details
 */
export async function generateInitialCaption(params: {
  artistName: string;
  venue: string | null;
  city: string | null;
  showDate: string | null;
  selectedPhotos: {
    filename: string;
    shot_type?: string | null;
    subject_summary?: string | null;
  }[];
}): Promise<{ caption: string; hashtags: string }> {
  const { artistName, venue, city, showDate, selectedPhotos } = params;

  const venueText = venue || 'the venue';
  const cityText = city ? ` — ${city}` : '';
  const dateText = showDate || 'a recent night';

  const photoBullets = selectedPhotos
    .map((p) => {
      const shotType = p.shot_type || 'unknown';
      const summary = p.subject_summary || '';
      return `- ${p.filename}: ${summary} (${shotType})`;
    })
    .join('\n');

  const userPrompt = `
Artist: ${artistName}
Venue: ${venueText}${cityText}
Date: ${dateText}

You are writing an Instagram caption for a concert photo carousel for a music photography publication.

Tone:
- relaxed, confident, and observant
- not cheesy or over-hyped
- not self-congratulatory (avoid "caught some moments", "so stoked I got to shoot", etc.)
- write in third person or neutral narrator voice, not "I"

Content:
- Mention the artist, venue, and overall feel of the night.
- Use a couple of concrete details suggested by the photos (for example: a mid-air jump, packed floor, fans up on the balcony, marquee outside, etc.), but do NOT mention filenames.
- 1–2 short paragraphs total (no more than 4–6 lines).
- Always end with a separate final sentence: "Photos by @mediabytb."
- Do NOT put an @ symbol in front of the artist name in the text body. Just use the name itself.

Here are quick notes about the selected photos (filenames + what they show):
${photoBullets}

Hashtags:
- Return 5–8 hashtags in a single string.
- Include the artist, the venue or city, and a couple of scene/genre tags like #LiveMusic or #ConcertPhotography.
- Example style: "#ArtistName #VenueName #City #LiveMusic #ConcertPhotography"

Respond ONLY with valid JSON in this exact shape:

{
  "caption": "your caption here",
  "hashtags": "#tag1 #tag2 #tag3"
}
  `.trim();

  const completion = await openai.chat.completions.create({
    model: 'gpt-4o-mini',
    response_format: { type: 'json_object' },
    messages: [
      {
        role: 'system',
        content:
          'You are a music publication copywriter who writes concise, grounded Instagram captions and hashtag blocks. You always respond with JSON.',
      },
      {
        role: 'user',
        content: userPrompt,
      },
    ],
  });

  const content = completion.choices[0].message.content;
  if (!content) {
    throw new Error('Caption model returned empty content.');
  }

  let parsed: any;
  try {
    parsed = JSON.parse(content);
  } catch (err) {
    console.error('Failed to parse JSON from caption response:\n', content);
    throw err;
  }

  const caption = String(parsed.caption || '').trim();
  const hashtags = String(parsed.hashtags || '').trim();

  return { caption, hashtags };
}
