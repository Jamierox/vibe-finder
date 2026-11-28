// Ratings the listener gives to suggestions, and the preferences learned from them.
// Everything stays in this browser (localStorage).
import { store } from './store.js';
import { trackKey } from './engine.js';

export const REASONS = [
  { id: 'dancey', label: 'Too dancey / peppy', dir: { danceability: 'up', energy: 'up' } },
  { id: 'slow', label: 'Too slow / flat', dir: { energy: 'down', tempo: 'down' } },
  { id: 'sad', label: 'Too sad', dir: { valence: 'down' } },
  { id: 'happy', label: 'Too happy', dir: { valence: 'up' } },
  { id: 'genre', label: 'Wrong genre / language', tags: true },
  { id: 'taste', label: 'Not my taste', artist: true },
];

const MAX = 400;

export function allFeedback() {
  return store.get('feedback', []);
}

// rating: 1 (liked) or -1 (disliked). `track` carries title, artist, tags, features; `seed` the song searched.
export function rate(seed, track, rating, reason = null) {
  const list = allFeedback().filter((f) => !(f.key === trackKey(track.title, track.artist) && f.seedKey === trackKey(seed.title, seed.artist)));
  list.push({
    at: Date.now(),
    rating,
    reason,
    key: trackKey(track.title, track.artist),
    title: track.title,
    artist: track.artist,
    tags: Object.keys(track.tags || {}).slice(0, 8),
    features: track.features || null,
    seedKey: trackKey(seed.title, seed.artist),
    seedTitle: seed.title,
    seedArtist: seed.artist,
    seedFeatures: seed.features || null,
  });
  store.set('feedback', list.slice(-MAX));
}

export function setReason(seed, track, reason) {
  const list = allFeedback();
  const k = trackKey(track.title, track.artist);
  const s = trackKey(seed.title, seed.artist);
  const f = list.find((x) => x.key === k && x.seedKey === s);
  if (f) {
    f.reason = reason;
    store.set('feedback', list);
  }
}

export function clearFeedback() {
  store.remove('feedback');
}

/**
 * Turns the ratings into preferences the ranking uses:
 *  - disliked: songs never to suggest again; liked: songs to favour
 *  - artist: per-artist affinity (-1..1)
 *  - tags: per-tag affinity
 *  - dir: how strongly the listener dislikes suggestions that are e.g. more danceable than the song they searched
 */
export function preferences() {
  const fb = allFeedback();
  const prefs = { disliked: new Set(), liked: new Set(), artist: {}, tags: {}, dir: {}, count: fb.length };
  const bump = (obj, k, v, cap = 1.5) => (obj[k] = Math.max(-cap, Math.min(cap, (obj[k] || 0) + v)));
  for (const f of fb) {
    const a = (f.artist || '').toLowerCase();
    if (f.rating > 0) {
      prefs.liked.add(f.key);
      bump(prefs.artist, a, 0.35);
      f.tags.forEach((t) => bump(prefs.tags, t, 0.12));
      continue;
    }
    prefs.disliked.add(f.key);
    const reason = REASONS.find((r) => r.id === f.reason);
    if (!reason || reason.artist) bump(prefs.artist, a, reason ? -0.6 : -0.3);
    if (!reason || reason.tags) f.tags.forEach((t) => bump(prefs.tags, t, reason ? -0.2 : -0.06));
    if (reason?.dir) for (const [feat, way] of Object.entries(reason.dir)) bump(prefs.dir, `${feat}:${way}`, 0.5, 2);
    // Without a stated reason, learn direction from the measured difference.
    if (!reason && f.features && f.seedFeatures)
      for (const feat of ['danceability', 'energy', 'valence']) {
        const d = (f.features[feat] ?? 0) - (f.seedFeatures[feat] ?? 0);
        if (Math.abs(d) > 0.15) bump(prefs.dir, `${feat}:${d > 0 ? 'up' : 'down'}`, 0.2, 2);
      }
  }
  return prefs;
}

// A score adjustment (roughly -0.5..+0.2) for one candidate.
export function adjustment(c, prefs, seedFeatures) {
  if (!prefs?.count) return 0;
  let adj = 0;
  adj += 0.12 * (prefs.artist[c.artist.toLowerCase()] || 0);
  const tags = Object.keys(c.tags || {});
  if (tags.length) adj += (0.1 * tags.reduce((s, t) => s + (prefs.tags[t] || 0), 0)) / Math.sqrt(tags.length);
  if (c.features && seedFeatures) {
    for (const [k, strength] of Object.entries(prefs.dir)) {
      const [feat, way] = k.split(':');
      const scale = feat === 'tempo' ? 60 : 1;
      const a = c.features[feat];
      const b = seedFeatures[feat];
      if (typeof a !== 'number' || typeof b !== 'number') continue;
      const d = (a - b) / scale;
      const over = way === 'up' ? d - 0.05 : -d - 0.05;
      if (over > 0) adj -= strength * over * 0.9;
    }
  }
  if (prefs.liked.has(trackKey(c.title, c.artist))) adj += 0.06;
  return Math.max(-0.6, Math.min(0.25, adj));
}

// Short text the AI curator reads.
export function summaryForAI(limit = 30) {
  return allFeedback()
    .slice(-limit)
    .map((f) => {
      const why = REASONS.find((r) => r.id === f.reason)?.label;
      return `${f.rating > 0 ? 'LIKED' : 'DISLIKED'} "${f.title}" by ${f.artist} as a match for "${f.seedTitle}" by ${f.seedArtist}${why ? ` (${why})` : ''}`;
    });
}
