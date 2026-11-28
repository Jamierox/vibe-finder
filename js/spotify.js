// Spotify login (Authorization Code + PKCE, no client secret) and the Web API calls the app uses.
import { SPOTIFY_CLIENT_ID, REDIRECT_URI, SPOTIFY_SCOPES } from './config.js';
import { store } from './store.js';

const AUTH_URL = 'https://accounts.spotify.com/authorize';
const TOKEN_URL = 'https://accounts.spotify.com/api/token';
const API = 'https://api.spotify.com/v1';

function base64url(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomString(len = 64) {
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return base64url(bytes).slice(0, len);
}

export async function login() {
  const verifier = randomString(64);
  const challenge = base64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const state = randomString(16);
  store.set('sp_verifier', verifier);
  store.set('sp_state', state);
  const params = new URLSearchParams({
    client_id: SPOTIFY_CLIENT_ID,
    response_type: 'code',
    redirect_uri: REDIRECT_URI,
    code_challenge_method: 'S256',
    code_challenge: challenge,
    scope: SPOTIFY_SCOPES,
    state,
  });
  location.assign(`${AUTH_URL}?${params}`);
}

export function logout() {
  store.remove('sp_token');
  store.remove('sp_taste');
}

export function isLoggedIn() {
  return !!store.get('sp_token');
}

async function tokenRequest(body) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: SPOTIFY_CLIENT_ID, ...body }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error_description || data.error || `Spotify login failed (${res.status})`);
  const prev = store.get('sp_token') || {};
  const token = {
    access_token: data.access_token,
    refresh_token: data.refresh_token || prev.refresh_token,
    expires_at: Date.now() + (data.expires_in - 60) * 1000,
  };
  store.set('sp_token', token);
  return token;
}

// Call on page load: finishes the login if Spotify just redirected back here.
export async function handleRedirect() {
  const url = new URL(location.href);
  const code = url.searchParams.get('code');
  const error = url.searchParams.get('error');
  if (!code && !error) return null;
  // Remove ?code=… from the address bar.
  history.replaceState(null, '', url.pathname);
  if (error) throw new Error(`Spotify login cancelled (${error})`);
  if (url.searchParams.get('state') !== store.get('sp_state')) throw new Error('Spotify login state mismatch, please try again');
  const verifier = store.get('sp_verifier');
  store.remove('sp_verifier');
  store.remove('sp_state');
  return tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, code_verifier: verifier });
}

async function accessToken() {
  let token = store.get('sp_token');
  if (!token) throw new Error('Not logged in to Spotify');
  if (Date.now() > token.expires_at) {
    try {
      token = await tokenRequest({ grant_type: 'refresh_token', refresh_token: token.refresh_token });
    } catch (e) {
      store.remove('sp_token');
      throw new Error('Spotify session expired, please log in again');
    }
  }
  return token.access_token;
}

export async function api(path, opts = {}) {
  const res = await fetch(path.startsWith('http') ? path : API + path, {
    ...opts,
    headers: { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  if (res.status === 429) {
    const wait = Number(res.headers.get('Retry-After') || 2);
    await new Promise((r) => setTimeout(r, Math.min(wait, 10) * 1000));
    return api(path, opts);
  }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(data?.error?.message || `Spotify error ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

export async function me() {
  return api('/me');
}

// Finds a track on Spotify. Development-mode apps get at most 10 search results.
export async function findTrack(title, artist) {
  const clean = (s) => s.replace(/\s*[\(\[].*?[\)\]]\s*/g, ' ').replace(/\s+-\s+.*$/, '').trim();
  const queries = [`track:${clean(title)} artist:${artist}`, `${clean(title)} ${artist}`];
  for (const q of queries) {
    const data = await api(`/search?${new URLSearchParams({ q, type: 'track', limit: '5' })}`).catch(() => null);
    const items = data?.tracks?.items || [];
    if (!items.length) continue;
    const a = artist.toLowerCase();
    return items.find((t) => t.artists.some((x) => a.includes(x.name.toLowerCase()) || x.name.toLowerCase().includes(a))) || items[0];
  }
  return null;
}

async function safe(p) {
  try {
    return await p;
  } catch {
    return null;
  }
}

// Builds the listener's taste profile: favourite artists, favourite tracks and songs they already know.
export async function loadTaste() {
  const [artistsLong, artistsMid, artistsShort, tracksLong, tracksMid, tracksShort, saved, recent] = await Promise.all([
    safe(api('/me/top/artists?limit=50&time_range=long_term')),
    safe(api('/me/top/artists?limit=50&time_range=medium_term')),
    safe(api('/me/top/artists?limit=50&time_range=short_term')),
    safe(api('/me/top/tracks?limit=50&time_range=long_term')),
    safe(api('/me/top/tracks?limit=50&time_range=medium_term')),
    safe(api('/me/top/tracks?limit=50&time_range=short_term')),
    safe(api('/me/tracks?limit=50')),
    safe(api('/me/player/recently-played?limit=50')),
  ]);

  const artistWeight = {};
  const addArtists = (list, w) =>
    (list?.items || []).forEach((a, i) => {
      const k = a.name.toLowerCase();
      artistWeight[k] = (artistWeight[k] || 0) + w * (1 - i / 60);
    });
  addArtists(artistsLong, 1);
  addArtists(artistsMid, 1);
  addArtists(artistsShort, 1.2);

  const knownTracks = {};
  const topTracks = [];
  const addTracks = (items) =>
    items.forEach((t) => {
      if (!t) return;
      const key = `${t.name}|${t.artists[0]?.name}`.toLowerCase();
      if (!knownTracks[key] && topTracks.length < 200)
        topTracks.push({ title: t.name, artist: t.artists[0]?.name, spotifyId: t.id, image: t.album?.images?.[1]?.url || t.album?.images?.[0]?.url });
      knownTracks[key] = 1;
      const k = t.artists[0]?.name.toLowerCase();
      if (k) artistWeight[k] = (artistWeight[k] || 0) + 0.15;
    });
  addTracks(tracksLong?.items || []);
  addTracks(tracksMid?.items || []);
  addTracks(tracksShort?.items || []);
  addTracks((saved?.items || []).map((x) => x.track));
  addTracks((recent?.items || []).map((x) => x.track));

  const genres = {};
  for (const list of [artistsLong, artistsMid, artistsShort])
    (list?.items || []).forEach((a) => (a.genres || []).forEach((g) => (genres[g] = (genres[g] || 0) + 1)));

  const topArtists = Object.entries(artistWeight)
    .sort((a, b) => b[1] - a[1])
    .map(([name]) => name);

  return {
    source: 'spotify',
    updated: Date.now(),
    artistWeight,
    topArtists,
    knownTracks,
    topTracks,
    genres,
  };
}

// Creates a private playlist with the given Spotify track URIs. Tries the current endpoints first,
// then the older ones in case the account is still on them.
export async function createPlaylist(name, description, uris) {
  let playlist;
  try {
    playlist = await api('/me/playlists', { method: 'POST', body: JSON.stringify({ name, description, public: false }) });
  } catch (e) {
    const user = await me();
    playlist = await api(`/users/${encodeURIComponent(user.id)}/playlists`, {
      method: 'POST',
      body: JSON.stringify({ name, description, public: false }),
    });
  }
  for (let i = 0; i < uris.length; i += 100) {
    const body = JSON.stringify({ uris: uris.slice(i, i + 100) });
    try {
      await api(`/playlists/${playlist.id}/items`, { method: 'POST', body });
    } catch (e) {
      await api(`/playlists/${playlist.id}/tracks`, { method: 'POST', body });
    }
  }
  return playlist;
}
