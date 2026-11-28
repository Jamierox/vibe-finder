// Free music-data sources: Last.fm (similar tracks, mood tags), Deezer (artist radio, previews)
// and ReccoBeats (audio features, Spotify-ID based recommendations).

const LASTFM = 'https://ws.audioscrobbler.com/2.0/';
const DEEZER = 'https://api.deezer.com';
const RECCO = 'https://api.reccobeats.com/v1';

const cache = new Map();
async function cached(key, fn) {
  if (cache.has(key)) return cache.get(key);
  const p = fn().catch((e) => {
    cache.delete(key);
    throw e;
  });
  cache.set(key, p);
  return p;
}

function withTimeout(promise, ms = 12000) {
  return Promise.race([promise, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
}

// ---------- Last.fm ----------
export async function lastfm(method, params, key) {
  if (!key) throw new Error('Missing Last.fm API key');
  const qs = new URLSearchParams({ method, api_key: key, format: 'json', autocorrect: '1', ...params });
  return cached(`lfm:${qs}`, async () => {
    const res = await withTimeout(fetch(`${LASTFM}?${qs}`));
    const data = await res.json();
    if (data.error) throw new Error(`Last.fm: ${data.message}`);
    return data;
  });
}

const asArray = (x) => (Array.isArray(x) ? x : x ? [x] : []);

const JUNK_TAGS = new Set([
  'seen live', 'favorites', 'favourite', 'favorite', 'favourites', 'my favorite', 'love', 'loved', 'awesome', 'beautiful',
  'good', 'great', 'best', 'cool', 'amazing', 'spotify', 'albums i own', 'all', 'music', 'under 2000 listeners', 'check out',
  'favorite songs', 'favourite songs', 'favorite artists', 'tracks', 'songs', 'personal favourites', 'top', 'heard on pandora',
  'radio', 'youtube', 'tiktok', 'covers', 'cover', 'live', 'favorite tracks', 'ok', 'want to see live', 'british', 'american',
  'usa', 'uk', 'canadian', 'australian', 'male vocalists', 'female vocalists', 'male vocalist', 'female vocalist', 'singer-songwriter',
]);

// Broad tags that say little about a song's specific vibe; they count less when matching.
export const GENERIC_TAGS = new Set([
  'pop', 'rock', 'electronic', 'dance', 'alternative', 'indie', 'hip-hop', 'hip hop', 'rap', 'rnb', 'r&b', 'soul',
  'singer songwriter', 'acoustic', 'folk', 'jazz', 'classic rock', 'electronica', 'experimental', 'instrumental',
  'oldies', 'world', 'international', 'soundtrack', 'mainstream', 'hits', 'chart', 'top 40',
]);

export function cleanTags(tags, artistName = '') {
  const a = artistName.toLowerCase();
  const out = {};
  for (const t of asArray(tags)) {
    const name = String(t.name || '').toLowerCase().trim();
    const count = Number(t.count ?? 50);
    if (!name || name.length > 30 || JUNK_TAGS.has(name) || name === a || /^\d{2,4}s?$/.test(name) || count < 3) continue;
    out[name] = Math.max(out[name] || 0, count / 100);
  }
  return out;
}

export async function lfmTrackInfo(artist, track, key) {
  const d = await lastfm('track.getInfo', { artist, track }, key);
  return d.track || null;
}

export async function lfmTrackTags(artist, track, key) {
  const d = await lastfm('track.getTopTags', { artist, track }, key).catch(() => null);
  return cleanTags(d?.toptags?.tag, artist);
}

export async function lfmArtistTags(artist, key) {
  const d = await lastfm('artist.getTopTags', { artist }, key).catch(() => null);
  return cleanTags(d?.toptags?.tag, artist);
}

export async function lfmSimilarTracks(artist, track, key, limit = 80) {
  const d = await lastfm('track.getSimilar', { artist, track, limit: String(limit) }, key).catch(() => null);
  return asArray(d?.similartracks?.track).map((t) => ({
    title: t.name,
    artist: t.artist?.name,
    score: Number(t.match) || 0,
  }));
}

export async function lfmSimilarArtists(artist, key, limit = 25) {
  const d = await lastfm('artist.getSimilar', { artist, limit: String(limit) }, key).catch(() => null);
  return asArray(d?.similarartists?.artist).map((a) => ({ name: a.name, score: Number(a.match) || 0 }));
}

export async function lfmArtistTopTracks(artist, key, limit = 5) {
  const d = await lastfm('artist.getTopTracks', { artist, limit: String(limit) }, key).catch(() => null);
  return asArray(d?.toptracks?.track).map((t) => ({ title: t.name, artist: t.artist?.name || artist }));
}

export async function lfmTagTopTracks(tag, key, limit = 50) {
  const d = await lastfm('tag.getTopTracks', { tag, limit: String(limit) }, key).catch(() => null);
  return asArray(d?.tracks?.track).map((t) => ({ title: t.name, artist: t.artist?.name }));
}

export async function lfmUserTopArtists(user, key, period = '12month', limit = 100) {
  const d = await lastfm('user.getTopArtists', { user, period, limit: String(limit) }, key);
  return asArray(d?.topartists?.artist).map((a) => ({ name: a.name, plays: Number(a.playcount) || 0 }));
}

export async function lfmUserTopTracks(user, key, period = '12month', limit = 200) {
  const d = await lastfm('user.getTopTracks', { user, period, limit: String(limit) }, key);
  return asArray(d?.toptracks?.track).map((t) => ({ title: t.name, artist: t.artist?.name }));
}

// ---------- Deezer (no key; the API has no CORS headers, so it is called with JSONP) ----------
let jsonpId = 0;
function jsonp(url, ms = 10000) {
  return new Promise((resolve, reject) => {
    const cb = `__dz${++jsonpId}`;
    const script = document.createElement('script');
    const cleanup = () => {
      delete window[cb];
      script.remove();
      clearTimeout(timer);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Deezer timeout'));
    }, ms);
    window[cb] = (data) => {
      cleanup();
      data?.error ? reject(new Error(data.error.message || 'Deezer error')) : resolve(data);
    };
    script.onerror = () => {
      cleanup();
      reject(new Error('Deezer unreachable'));
    };
    script.src = url.includes('itunes.apple.com') ? `${url}&callback=${cb}` : `${url}${url.includes('?') ? '&' : '?'}output=jsonp&callback=${cb}`;
    document.head.appendChild(script);
  });
}

// Deezer allows about 50 requests per 5 seconds; space calls out and retry when the quota is hit.
let dzNext = 0;
async function dzThrottled(path, tries = 3) {
  const wait = Math.max(0, dzNext - Date.now());
  dzNext = Math.max(dzNext, Date.now()) + 130;
  if (wait) await new Promise((r) => setTimeout(r, wait));
  try {
    return await jsonp(DEEZER + path);
  } catch (e) {
    if (tries > 1 && /quota|timeout/i.test(e.message)) {
      await new Promise((r) => setTimeout(r, 1500));
      return dzThrottled(path, tries - 1);
    }
    throw e;
  }
}
const deezer = (path) => cached(`dz:${path}`, () => dzThrottled(path));

const dzTrack = (t) => ({
  title: t.title_short || t.title,
  artist: t.artist?.name,
  image: t.album?.cover_medium || t.album?.cover || null,
  preview: t.preview || null,
  deezerId: t.id,
  rank: t.rank,
});

export async function dzSearchTrack(title, artist) {
  const q = `artist:"${artist}" track:"${title}"`;
  const a = String(artist).toLowerCase().split(/,|&| feat/)[0].trim();
  const pick = (list = []) => list.find((x) => x.artist?.name?.toLowerCase().includes(a) || a.includes(x.artist?.name?.toLowerCase())) || null;
  const d = await deezer(`/search?q=${encodeURIComponent(q)}&limit=5`).catch(() => null);
  let t = pick(d?.data) || d?.data?.[0];
  if (!t) {
    const d2 = await deezer(`/search?q=${encodeURIComponent(`${title} ${artist}`)}&limit=5`).catch(() => null);
    t = pick(d2?.data);
  }
  return t ? { ...dzTrack(t), artistId: t.artist?.id } : null;
}

export async function dzArtistRadio(artistId) {
  const d = await deezer(`/artist/${artistId}/radio?limit=50`).catch(() => null);
  return (d?.data || []).map(dzTrack);
}

export async function dzRelatedArtists(artistId) {
  const d = await deezer(`/artist/${artistId}/related?limit=20`).catch(() => null);
  return (d?.data || []).map((a) => ({ name: a.name, id: a.id, fans: a.nb_fan }));
}

export async function dzArtistTop(artistId, limit = 5) {
  const d = await deezer(`/artist/${artistId}/top?limit=${limit}`).catch(() => null);
  return (d?.data || []).map(dzTrack);
}

export async function dzTrackDetails(id) {
  return deezer(`/track/${id}`).catch(() => null);
}

// ---------- iTunes Search (free, no key; JSONP) — album, year, genre, artwork, preview ----------
export async function itSearch(title, artist) {
  const term = encodeURIComponent(`${title} ${artist}`);
  const d = await cached(`it:${term}`, () => jsonp(`https://itunes.apple.com/search?term=${term}&entity=song&limit=5`, 8000).catch(() => null));
  const list = d?.results || [];
  const a = artist.toLowerCase();
  const t = list.find((r) => r.artistName?.toLowerCase().includes(a) || a.includes(r.artistName?.toLowerCase())) || list[0];
  if (!t) return null;
  return {
    album: t.collectionName,
    releaseDate: t.releaseDate,
    genre: t.primaryGenreName,
    image: t.artworkUrl100?.replace('100x100bb', '600x600bb'),
    preview: t.previewUrl,
    durationMs: t.trackTimeMillis,
  };
}

// Finds the most likely song for free text such as a title, or "Title by Artist".
export async function itLookup(text) {
  const term = encodeURIComponent(text.replace(/\s+by\s+/i, ' '));
  const d = await jsonp(`https://itunes.apple.com/search?term=${term}&entity=song&limit=1`, 8000).catch(() => null);
  const t = d?.results?.[0];
  if (t) return { title: t.trackName, artist: t.artistName };
  const dz = await deezer(`/search?q=${term}&limit=1`).catch(() => null);
  const x = dz?.data?.[0];
  return x ? { title: x.title_short || x.title, artist: x.artist?.name } : null;
}

// ---------- ReccoBeats (free, no key; optional — everything works without it) ----------
async function recco(path) {
  return cached(`rb:${path}`, async () => {
    const res = await withTimeout(fetch(RECCO + path, { headers: { Accept: 'application/json' } }), 8000);
    if (!res.ok) throw new Error(`ReccoBeats ${res.status}`);
    return res.json();
  });
}

export async function rbAudioFeatures(spotifyId) {
  const d = await recco(`/audio-features?ids=${spotifyId}`).catch(() => null);
  const f = d?.content?.[0];
  if (!f) return null;
  const pick = ['energy', 'valence', 'danceability', 'acousticness', 'instrumentalness', 'tempo', 'loudness', 'speechiness'];
  return Object.fromEntries(pick.filter((k) => typeof f[k] === 'number').map((k) => [k, f[k]]));
}

const FEATURE_KEYS = ['energy', 'valence', 'danceability', 'acousticness', 'instrumentalness', 'tempo', 'loudness', 'speechiness'];
const pickFeatures = (f) => Object.fromEntries(FEATURE_KEYS.filter((k) => typeof f[k] === 'number').map((k) => [k, f[k]]));

// Audio features for many Spotify track IDs at once. Returns { spotifyId: features }.
export async function rbAudioFeaturesMany(spotifyIds) {
  const out = {};
  const ids = [...new Set(spotifyIds.filter(Boolean))];
  for (let i = 0; i < ids.length; i += 40) {
    const chunk = ids.slice(i, i + 40);
    const d = await recco(`/audio-features?ids=${chunk.join(',')}`).catch(() => null);
    const rows = d?.content || [];
    rows.forEach((f, j) => {
      const sid = (f.href || '').match(/track\/([^/?#]+)/)?.[1] || (rows.length === chunk.length ? chunk[j] : null);
      if (sid) out[sid] = pickFeatures(f);
    });
  }
  return out;
}

export async function rbRecommendations(spotifyId, size = 40) {
  const d = await recco(`/track/recommendation?size=${size}&seeds=${spotifyId}`).catch(() => null);
  return (d?.content || [])
    .map((t) => {
      const sid = (t.href || '').match(/track\/([^/?#]+)/)?.[1] || null;
      return {
        title: t.trackTitle || t.title || t.name,
        artist: (t.artists || []).map((a) => a.name).join(', ').split(', ')[0],
        spotifyId: sid,
      };
    })
    .filter((t) => t.title && t.artist);
}
