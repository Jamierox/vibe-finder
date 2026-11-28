// Recommendation engine: gathers candidates from several free sources, scores how close their
// mood is to the recognised song, then mixes in the listener's taste.
import * as src from './sources.js';

export const MOOD_WORDS = new Set([
  'chill', 'chillout', 'mellow', 'relaxing', 'calm', 'peaceful', 'soothing', 'sad', 'melancholic', 'melancholy', 'melancolia',
  'depressing', 'heartbreak', 'happy', 'upbeat', 'feel good', 'uplifting', 'cheerful', 'fun', 'energetic', 'party', 'dance',
  'dreamy', 'ethereal', 'atmospheric', 'ambient', 'romantic', 'love songs', 'sensual', 'sexy', 'dark', 'moody', 'brooding',
  'aggressive', 'angry', 'intense', 'epic', 'nostalgic', 'summer', 'night', 'late night', 'driving', 'road trip', 'emotional',
  'introspective', 'haunting', 'bittersweet', 'groovy', 'funky', 'smooth', 'sleep', 'rainy day', 'lonely', 'hopeful',
  'euphoric', 'hypnotic', 'psychedelic', 'catchy', 'anthem', 'workout', 'motivational', 'soft', 'warm', 'cozy', 'sunny',
]);

export const norm = (s = '') =>
  s
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]/g, ' ')
    .replace(/\s+-\s+.*$/, ' ')
    .replace(/\b(feat|ft)\.?\s.*$/, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

export const trackKey = (title, artist) => `${norm(title)}|${norm(String(artist).split(/,|&| x | feat/i)[0])}`;

function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (const k in a) {
    na += a[k] * a[k];
    if (k in b) dot += a[k] * b[k];
  }
  for (const k in b) nb += b[k] * b[k];
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

function mergeTags(...weighted) {
  const out = {};
  for (const [tags, w] of weighted) for (const k in tags || {}) out[k] = (out[k] || 0) + tags[k] * w;
  return out;
}

// Moods count a bit more than genres when matching vibe.
function moodWeighted(tags) {
  const out = {};
  for (const k in tags) out[k] = tags[k] * (MOOD_WORDS.has(k) ? 1.6 : 1);
  return out;
}

async function pool(items, size, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        try {
          out[idx] = await fn(items[idx], idx);
        } catch {
          out[idx] = null;
        }
      }
    }),
  );
  return out;
}

// Builds the tag profile of a listener from their favourite artists (used to bias towards their taste).
export async function tasteTags(topArtists, lastfmKey, count = 20) {
  const list = topArtists.slice(0, count);
  const tags = await pool(list, 5, (a) => src.lfmArtistTags(a, lastfmKey));
  const out = {};
  tags.forEach((t, i) => {
    const w = 1 - i / (list.length * 1.5);
    for (const k in t || {}) out[k] = (out[k] || 0) + t[k] * w;
  });
  return out;
}

export function describeVibe(tags, features) {
  const moods = Object.entries(tags)
    .filter(([k]) => MOOD_WORDS.has(k))
    .sort((a, b) => b[1] - a[1])
    .map(([k]) => k);
  const genres = Object.entries(tags)
    .filter(([k]) => !MOOD_WORDS.has(k))
    .sort((a, b) => b[1] - a[1])
    .map(([k]) => k);
  if (features) {
    const { energy, valence, danceability, acousticness } = features;
    if (energy != null && valence != null) {
      const word = energy > 0.65 ? (valence > 0.5 ? 'euphoric' : 'intense') : energy < 0.4 ? (valence > 0.5 ? 'warm' : 'melancholic') : valence > 0.55 ? 'upbeat' : 'moody';
      if (!moods.includes(word)) moods.push(word);
    }
    if (danceability > 0.72 && !moods.includes('groovy')) moods.push('groovy');
    if (acousticness > 0.7 && !genres.includes('acoustic')) genres.unshift('acoustic');
  }
  return { moods: moods.slice(0, 5), genres: genres.slice(0, 5) };
}

/**
 * Finds songs similar in vibe to `seed`.
 * seed: { title, artist, spotifyId?, deezerArtistId? }
 * opts: { lastfmKey, taste, onProgress(text) }
 * Returns { seedTags, features, vibe, candidates } — rank candidates with rank().
 */
export async function findSimilar(seed, { lastfmKey, taste, onProgress } = {}) {
  const progress = (t) => onProgress?.(t);
  const hasLfm = !!lastfmKey;

  progress('Reading the vibe…');
  const [trackTags, artistTags, features, dzSeed] = await Promise.all([
    hasLfm ? src.lfmTrackTags(seed.artist, seed.title, lastfmKey) : {},
    hasLfm ? src.lfmArtistTags(seed.artist, lastfmKey) : {},
    seed.spotifyId ? src.rbAudioFeatures(seed.spotifyId) : null,
    seed.deezerArtistId ? { artistId: seed.deezerArtistId } : src.dzSearchTrack(seed.title, seed.artist),
  ]);
  let seedTags = mergeTags([trackTags, 1], [artistTags, Object.keys(trackTags).length ? 0.5 : 1]);
  (seed.genres || []).forEach((g) => (seedTags[g.toLowerCase()] = (seedTags[g.toLowerCase()] || 0) + 0.5));
  const vibe = describeVibe(seedTags, features);

  progress('Finding songs with the same mood…');
  const found = new Map();
  const add = (t, score, source) => {
    if (!t?.title || !t?.artist) return;
    const key = trackKey(t.title, t.artist);
    const cur = found.get(key) || { title: t.title, artist: t.artist, sources: {}, raw: 0 };
    cur.sources[source] = Math.max(cur.sources[source] || 0, score);
    for (const f of ['image', 'preview', 'deezerId', 'spotifyId']) if (t[f] && !cur[f]) cur[f] = t[f];
    found.set(key, cur);
  };

  const topMoodTags = Object.entries(seedTags)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([k]) => k);
  const discoveryTags = [...topMoodTags.filter((t) => MOOD_WORDS.has(t)).slice(0, 1), ...topMoodTags.filter((t) => !MOOD_WORDS.has(t)).slice(0, 1)];

  await Promise.all([
    // Last.fm "people who play this also play" similar tracks.
    hasLfm && src.lfmSimilarTracks(seed.artist, seed.title, lastfmKey).then((list) => list.forEach((t) => add(t, 0.35 + 0.65 * t.score, 'lastfm'))),
    // Last.fm similar artists -> their best songs (adds discovery beyond the exact track).
    hasLfm &&
      src.lfmSimilarArtists(seed.artist, lastfmKey, 18).then((artists) =>
        pool(artists.slice(0, 14), 4, (a, i) =>
          src.lfmArtistTopTracks(a.name, lastfmKey, 3).then((ts) => ts.forEach((t, j) => add(t, (0.25 + 0.45 * a.score) * (1 - j * 0.1), 'similar-artist'))),
        ),
      ),
    // Deezer artist radio + related artists.
    dzSeed?.artistId &&
      src.dzArtistRadio(dzSeed.artistId).then((list) => list.forEach((t, i) => add(t, 0.55 - (i / list.length) * 0.25, 'deezer-radio'))),
    dzSeed?.artistId &&
      src.dzRelatedArtists(dzSeed.artistId).then((artists) =>
        pool(artists.slice(0, 10), 4, (a, i) => src.dzArtistTop(a.id, 2).then((ts) => ts.forEach((t) => add(t, 0.45 - i * 0.02, 'deezer-related')))),
      ),
    // ReccoBeats recommendations (Spotify-ID based, optional).
    seed.spotifyId && src.rbRecommendations(seed.spotifyId).then((list) => list.forEach((t, i) => add(t, 0.55 - (i / list.length) * 0.2, 'reccobeats'))),
    // Mood/genre tag charts for wider discovery.
    hasLfm &&
      Promise.all(discoveryTags.map((tag) => src.lfmTagTopTracks(tag, lastfmKey, 40).then((list) => list.forEach((t, i) => add(t, 0.3 - (i / 40) * 0.15, `tag:${tag}`))))),
  ]);

  // Drop the song itself (and other versions of it).
  const seedKey = trackKey(seed.title, seed.artist);
  const seedTitle = norm(seed.title);
  for (const [k, c] of found) if (k === seedKey || (norm(c.title) === seedTitle && norm(c.artist) === norm(seed.artist))) found.delete(k);

  let candidates = [...found.values()];
  for (const c of candidates) {
    const s = Object.values(c.sources).sort((a, b) => b - a);
    // Best source counts most; agreement between sources adds confidence.
    c.raw = s[0] + s.slice(1).reduce((acc, v) => acc + v * 0.35, 0);
  }
  candidates.sort((a, b) => b.raw - a.raw);
  candidates = candidates.slice(0, 90);

  if (hasLfm) {
    progress('Matching moods…');
    const artists = [...new Set(candidates.map((c) => c.artist))];
    const artistTagMap = new Map();
    await pool(artists, 6, async (a) => artistTagMap.set(a, await src.lfmArtistTags(a, lastfmKey)));
    // Track-level tags for the strongest candidates sharpen the mood match.
    await pool(candidates.slice(0, 35), 6, async (c) => (c.trackTags = await src.lfmTrackTags(c.artist, c.title, lastfmKey)));
    const seedVec = moodWeighted(seedTags);
    const tasteVec = taste?.tags ? moodWeighted(taste.tags) : null;
    for (const c of candidates) {
      const aTags = artistTagMap.get(c.artist) || {};
      c.tags = mergeTags([c.trackTags || {}, 1], [aTags, c.trackTags && Object.keys(c.trackTags).length ? 0.5 : 1]);
      const vec = moodWeighted(c.tags);
      c.mood = cosine(seedVec, vec);
      c.tasteMatch = tasteVec ? cosine(tasteVec, vec) : 0;
      c.sharedTags = Object.keys(c.tags)
        .filter((k) => k in seedTags)
        .sort((x, y) => (MOOD_WORDS.has(y) ? 1 : 0) - (MOOD_WORDS.has(x) ? 1 : 0) || seedTags[y] * c.tags[y] - seedTags[x] * c.tags[x])
        .slice(0, 3);
      delete c.trackTags;
    }
  } else {
    for (const c of candidates) {
      c.mood = 0.5;
      c.tasteMatch = 0;
      c.sharedTags = [];
    }
  }

  const maxRaw = Math.max(...candidates.map((c) => c.raw), 0.01);
  const maxFav = Math.max(...Object.values(taste?.artistWeight || { x: 1 }), 0.01);
  for (const c of candidates) {
    c.sim = c.raw / maxRaw;
    c.fav = (taste?.artistWeight?.[c.artist.toLowerCase()] || 0) / maxFav;
    c.known = !!taste?.knownTracks?.[`${c.title}|${c.artist}`.toLowerCase()];
  }

  return { seedTags, features, vibe, candidates };
}

/**
 * Orders candidates. familiarity: 0 = only new discoveries … 1 = lean on artists you already love.
 */
export function rank(candidates, { familiarity = 0.3, seedArtist = '', limit = 30 } = {}) {
  const f = familiarity;
  const scored = candidates.map((c) => {
    let score = 0.42 * c.sim + 0.38 * c.mood + 0.12 * c.tasteMatch + (f - 0.35) * 0.35 * c.fav;
    if (c.known) score *= f < 0.5 ? 0.35 : 0.85;
    return { ...c, score };
  });
  scored.sort((a, b) => b.score - a.score);

  const perArtist = {};
  const out = [];
  const seedA = seedArtist.toLowerCase();
  for (const c of scored) {
    const a = c.artist.toLowerCase();
    const cap = a === seedA ? (f > 0.6 ? 2 : 1) : 2;
    if ((perArtist[a] || 0) >= cap) continue;
    perArtist[a] = (perArtist[a] || 0) + 1;
    out.push(c);
    if (out.length >= limit) break;
  }
  return out;
}

export function reasonFor(c) {
  const bits = [];
  if (c.sharedTags?.length) bits.push(c.sharedTags.join(' · '));
  if (c.fav > 0.25) bits.push('artist you love');
  else if (!c.known && c.fav === 0) bits.push('new to you');
  if (c.known) bits.push('you know this one');
  return bits.join(' — ');
}
