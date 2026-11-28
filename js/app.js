import { RECORD_SECONDS } from './config.js';
import { store } from './store.js';
import * as spotify from './spotify.js';
import { recordClip, identify } from './recognize.js';
import * as src from './sources.js';
import { findSimilar, rank, reasonFor, tasteTags, describeVibe, addAudioFeatures, trackKey } from './engine.js';
import * as feedback from './feedback.js';
import { curate, AI_DEFAULTS } from './ai.js';

const $ = (id) => document.getElementById(id);
const esc = (s = '') => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const state = {
  recording: null, // AbortController while listening
  busy: false,
  seed: null,
  candidates: [],
  shown: [],
  runId: 0,
};

// ---------------- settings ----------------
const IS_IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const DEFAULTS = { method: IS_IOS ? 'shortcut' : 'audd', shortcutName: 'Vibe Finder', auddToken: '', lastfmKey: '', lastfmUser: '', aiProvider: 'off', aiKey: '', aiModel: '' };
const settings = () => ({ ...DEFAULTS, ...store.get('settings', {}) });

function toast(msg, ms = 3200) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), ms);
}

function updateBanner() {
  const s = settings();
  const missing = [];
  if (s.method === 'audd' && !s.auddToken) missing.push('an AudD token (to recognise songs)');
  if (s.method === 'shortcut' && !store.get('shortcut_ok')) missing.push('the free Shazam shortcut (to recognise songs)');
  if (!s.lastfmKey) missing.push('a Last.fm key (for mood matching)');
  if (!spotify.isLoggedIn() && !combinedTaste().topArtists.length) missing.push('Spotify (for your taste)');
  const b = $('setupBanner');
  b.hidden = !missing.length;
  if (missing.length) b.innerHTML = `To get started add ${missing.join(', ')}. <button id="openSetup">Open settings</button>`;
  $('openSetup')?.addEventListener('click', openSettings);
}

// ---------------- taste profile ----------------
function normWeights(w = {}) {
  const max = Math.max(...Object.values(w), 0);
  if (!max) return {};
  return Object.fromEntries(Object.entries(w).map(([k, v]) => [k, v / max]));
}

function combinedTaste() {
  const sources = ['taste_spotify', 'taste_lastfm', 'taste_import'].map((k) => store.get(k)).filter(Boolean);
  const artistWeight = {};
  const knownTracks = {};
  const topTracks = [];
  for (const s of sources) {
    (s.topTracks || []).forEach((t) => topTracks.push(t));
    for (const [k, v] of Object.entries(normWeights(s.artistWeight))) artistWeight[k] = (artistWeight[k] || 0) + v;
    Object.assign(knownTracks, s.knownTracks || {});
  }
  const topArtists = Object.entries(artistWeight)
    .sort((a, b) => b[1] - a[1])
    .map(([k]) => k);
  const tagCache = store.get('taste_tags');
  const sig = topArtists.slice(0, 20).join('|');
  return { artistWeight, knownTracks, topTracks, topArtists, tags: tagCache?.sig === sig ? tagCache.tags : null, sig, sources: sources.length };
}

let tagJob = null;
async function ensureTasteTags() {
  const t = combinedTaste();
  const key = settings().lastfmKey;
  if (t.tags || !key || !t.topArtists.length) return t;
  if (!tagJob)
    tagJob = tasteTags(t.topArtists, key)
      .then((tags) => store.set('taste_tags', { sig: t.sig, tags }))
      .catch(() => {})
      .finally(() => (tagJob = null));
  await tagJob;
  return combinedTaste();
}

async function refreshSpotifyTaste(quiet = false) {
  try {
    if (!quiet) toast('Reading your Spotify taste…');
    const taste = await spotify.loadTaste();
    store.set('taste_spotify', taste);
    if (!quiet) toast(`Got it — ${taste.topArtists.length} artists, ${Object.keys(taste.knownTracks).length} songs you know.`);
  } catch (e) {
    if (!quiet) toast(e.message);
  }
  renderSettings();
  updateBanner();
  ensureTasteTags().then(renderSettings);
}

async function refreshLastfmTaste() {
  const { lastfmUser, lastfmKey } = settings();
  if (!lastfmUser || !lastfmKey) return;
  try {
    const [artists, tracks] = await Promise.all([src.lfmUserTopArtists(lastfmUser, lastfmKey), src.lfmUserTopTracks(lastfmUser, lastfmKey)]);
    const artistWeight = {};
    artists.forEach((a) => (artistWeight[a.name.toLowerCase()] = a.plays));
    const knownTracks = {};
    tracks.forEach((t) => (knownTracks[`${t.title}|${t.artist}`.toLowerCase()] = 1));
    store.set('taste_lastfm', { source: 'lastfm', updated: Date.now(), artistWeight, knownTracks, topTracks: tracks.slice(0, 100) });
  } catch (e) {
    toast(`Last.fm user: ${e.message}`);
  }
  renderSettings();
  ensureTasteTags().then(renderSettings);
}

async function importFiles(files) {
  const artistMs = {};
  const knownTracks = {};
  let rows = 0;
  for (const f of files) {
    let data;
    try {
      data = JSON.parse(await f.text());
    } catch {
      continue;
    }
    if (Array.isArray(data)) {
      for (const r of data) {
        // Account data export: { artistName, trackName, msPlayed }
        // Extended history:    { master_metadata_album_artist_name, master_metadata_track_name, ms_played }
        const artist = r.artistName || r.master_metadata_album_artist_name;
        const track = r.trackName || r.master_metadata_track_name;
        const ms = r.msPlayed ?? r.ms_played ?? 0;
        if (!artist || !track) continue;
        rows++;
        artistMs[artist.toLowerCase()] = (artistMs[artist.toLowerCase()] || 0) + ms;
        if (ms > 30000) knownTracks[`${track}|${artist}`.toLowerCase()] = 1;
      }
    } else if (data?.tracks) {
      // YourLibrary.json
      for (const t of data.tracks) {
        if (!t.artist || !t.track) continue;
        rows++;
        artistMs[t.artist.toLowerCase()] = (artistMs[t.artist.toLowerCase()] || 0) + 600000;
        knownTracks[`${t.track}|${t.artist}`.toLowerCase()] = 1;
      }
    }
  }
  if (!rows) {
    $('importStatus').textContent = "Couldn't find listening history in those files.";
    return;
  }
  // Keep the 300 most-played artists so storage stays small.
  const artistWeight = Object.fromEntries(Object.entries(artistMs).sort((a, b) => b[1] - a[1]).slice(0, 300));
  const prev = store.get('taste_import');
  store.set('taste_import', {
    source: 'import',
    updated: Date.now(),
    artistWeight: { ...(prev?.artistWeight || {}), ...artistWeight },
    knownTracks: { ...(prev?.knownTracks || {}), ...knownTracks },
  });
  $('importStatus').textContent = `Imported ${rows.toLocaleString()} plays from ${files.length} file(s).`;
  renderSettings();
  updateBanner();
  ensureTasteTags().then(renderSettings);
}

// ---------------- settings sheet ----------------
function renderSettings() {
  const s = settings();
  $('auddToken').value = s.auddToken || '';
  $('method').value = s.method;
  $('shortcutName').value = s.shortcutName;
  $('aiProvider').value = s.aiProvider;
  $('aiKey').value = s.aiKey || '';
  $('aiModel').value = s.aiModel || '';
  renderAiHelp();
  const n = feedback.allFeedback().length;
  $('feedbackStatus').textContent = n ? `${n} rating${n === 1 ? '' : 's'} saved — they shape every new list.` : 'No ratings yet. Use 👍 / 👎 on suggestions.';
  $('shortcutBox').hidden = s.method !== 'shortcut';
  $('auddBox').hidden = s.method !== 'audd';
  $('lastfmKey').value = s.lastfmKey || '';
  $('lastfmUser').value = s.lastfmUser || '';
  const loggedIn = spotify.isLoggedIn();
  const sp = store.get('taste_spotify');
  $('spotifyStatus').textContent = loggedIn
    ? sp
      ? `Connected. Taste updated ${new Date(sp.updated).toLocaleDateString()}.`
      : 'Connected.'
    : 'Not connected.';
  $('spotifyLogin').hidden = loggedIn;
  $('spotifyRefresh').hidden = !loggedIn;
  $('spotifyLogout').hidden = !loggedIn;

  const t = combinedTaste();
  $('tasteStatus').textContent = t.topArtists.length
    ? `${t.topArtists.length} artists and ${Object.keys(t.knownTracks).length} songs from ${t.sources} source(s). Top artists:`
    : 'No taste data yet — connect Spotify or import your history.';
  const tagChips = t.tags
    ? Object.entries(t.tags)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8)
        .map(([k]) => `<span class="chip mood">${esc(k)}</span>`)
        .join('')
    : '';
  $('tasteChips').innerHTML =
    t.topArtists
      .slice(0, 12)
      .map((a) => `<span class="chip">${esc(a)}</span>`)
      .join('') + tagChips;
}

function renderAiHelp() {
  const p = $('aiProvider').value;
  $('aiFields').hidden = p === 'off';
  const d = AI_DEFAULTS[p];
  if (d) {
    $('aiModel').placeholder = `Model (default ${d.model})`;
    $('aiKeyLink').href = d.keyUrl;
    $('aiKeyLink').textContent = new URL(d.keyUrl).host;
  }
}

function openSettings() {
  renderSettings();
  $('settings').showModal();
}

function saveSettings() {
  const prev = settings();
  const next = {
    method: $('method').value,
    shortcutName: $('shortcutName').value.trim() || DEFAULTS.shortcutName,
    auddToken: $('auddToken').value.trim(),
    aiProvider: $('aiProvider').value,
    aiKey: $('aiKey').value.trim(),
    aiModel: $('aiModel').value.trim(),
    lastfmKey: $('lastfmKey').value.trim(),
    lastfmUser: $('lastfmUser').value.trim(),
  };
  store.set('settings', next);
  updateBanner();
  if (next.lastfmUser && (next.lastfmUser !== prev.lastfmUser || next.lastfmKey !== prev.lastfmKey)) refreshLastfmTaste();
  else if (next.lastfmKey && next.lastfmKey !== prev.lastfmKey) ensureTasteTags().then(renderSettings);
  if (!next.lastfmUser) store.remove('taste_lastfm');
  toast('Settings saved');
}

// ---------------- listening ----------------
function setMicUi(mode, text, hint) {
  const wrap = document.querySelector('.mic-wrap');
  wrap.classList.toggle('listening', mode === 'listening');
  wrap.classList.toggle('working', mode === 'working');
  if (mode !== 'listening') setProgress(0);
  $('micStatus').textContent = text;
  $('micHint').textContent = hint ?? '';
}
function setProgress(p) {
  document.querySelector('.progress circle').style.strokeDashoffset = String(100 - p * 100);
}

async function onMic() {
  if (state.recording) {
    state.recording.abort(); // stop early, identify what we have
    return;
  }
  if (state.busy) return;
  const { auddToken, method, shortcutName } = settings();
  if (method === 'shortcut') {
    // Runs the iPhone Shortcut, which uses the built-in Shazam and opens this app with the result.
    setMicUi('working', 'Opening Shazam…', 'If nothing happens, set up the shortcut in Settings.');
    setTimeout(() => setMicUi('idle', 'Tap to find the vibe', 'Uses your iPhone\'s built-in Shazam.'), 4000);
    location.href = `shortcuts://run-shortcut?name=${encodeURIComponent(shortcutName)}`;
    return;
  }
  if (!auddToken) {
    toast('Add your free AudD token first');
    openSettings();
    return;
  }
  state.busy = true;
  stopPreview();
  const ctrl = new AbortController();
  state.recording = ctrl;
  try {
    setMicUi('listening', 'Listening…', 'Tap again to stop early.');
    const wrap = document.querySelector('.mic-wrap');
    const blob = await recordClip(RECORD_SECONDS, {
      signal: ctrl.signal,
      onLevel: (l) => wrap.style.setProperty('--level', l.toFixed(3)),
      onTick: setProgress,
    });
    state.recording = null;
    if (!blob || blob.size < 2000 || blob.seconds < 3) {
      setMicUi('idle', 'That was too short', 'Listen for at least 3–4 seconds.');
      return;
    }
    setMicUi('working', 'Recognising…', '');
    const song = await identify(blob, auddToken);
    if (!song) {
      setMicUi('idle', "Couldn't catch that one", 'Try again closer to the music, or type the song instead.');
      return;
    }
    setMicUi('idle', 'Tap to find the vibe', 'Hold your phone near the music for about 10 seconds.');
    showSong(song);
  } catch (e) {
    setMicUi('idle', 'Something went wrong', e.message);
  } finally {
    state.recording = null;
    state.busy = false;
  }
}

async function onTypeSubmit(ev) {
  ev.preventDefault();
  const title = $('typeTitle').value.trim();
  const artist = $('typeArtist').value.trim();
  if (!title || !artist) return;
  showSong({ title, artist, typed: true });
}

// ---------------- result view ----------------
function show(view) {
  if (view === 'home') $('backdrop').classList.remove('on');
  else if (state.seed?.image) $('backdrop').classList.add('on');
  $('home').hidden = view !== 'home';
  $('result').hidden = view !== 'result';
  window.scrollTo({ top: 0 });
  if (view === 'home') renderHistory();
}

const spotifyUrl = (t) =>
  t.spotifyId ? `https://open.spotify.com/track/${t.spotifyId}` : `https://open.spotify.com/search/${encodeURIComponent(`${t.title} ${t.artist}`)}`;

function fmtDuration(ms) {
  if (!ms) return '';
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function renderNow(seed) {
  $('nowTitle').textContent = seed.title;
  $('nowArtist').textContent = seed.artist;
  const img = $('nowImg');
  if (seed.image) img.src = seed.image;
  else img.removeAttribute('src');
  $('backdrop').style.backgroundImage = seed.image ? `url("${seed.image.replace(/"/g, '%22')}")` : '';
  $('backdrop').classList.toggle('on', !!seed.image);
  const year = seed.releaseDate ? String(seed.releaseDate).slice(0, 4) : '';
  const meta = [seed.album, year, fmtDuration(seed.durationMs), seed.bpm ? `${Math.round(seed.bpm)} BPM` : '', seed.label].filter(Boolean);
  $('nowMeta').textContent = meta.join(' · ');
  $('nowSpotify').href = spotifyUrl(seed);
  $('nowPreview').hidden = !seed.preview;
}

function renderVibe(vibe, features, about) {
  $('vibeChips').innerHTML =
    vibe.moods.map((m) => `<span class="chip mood">${esc(m)}</span>`).join('') + vibe.genres.map((g) => `<span class="chip">${esc(g)}</span>`).join('');
  const f = features || {};
  const bars = [
    ['Energy', f.energy],
    ['Happiness', f.valence],
    ['Danceability', f.danceability],
    ['Acoustic', f.acousticness],
  ].filter(([, v]) => typeof v === 'number');
  $('features').innerHTML = bars
    .map(([n, v]) => `<div class="feat">${n}<div class="bar"><i style="width:${Math.round(v * 100)}%"></i></div></div>`)
    .join('');
  if (typeof f.tempo === 'number' && state.seed && !state.seed.bpm) {
    state.seed.bpm = f.tempo;
    renderNow(state.seed);
  }
  $('about').hidden = !about;
  $('about').textContent = about || '';
}

function pushHistory(seed) {
  const list = store.get('history', []).filter((h) => !(h.title === seed.title && h.artist === seed.artist));
  list.unshift({ title: seed.title, artist: seed.artist, image: seed.image, spotifyId: seed.spotifyId, at: Date.now() });
  store.set('history', list.slice(0, 20));
}

function renderHistory() {
  const list = store.get('history', []);
  $('historyWrap').hidden = !list.length;
  $('history').innerHTML = list
    .slice(0, 8)
    .map(
      (h, i) => `<button class="hist-item" data-i="${i}">
        ${h.image ? `<img src="${esc(h.image)}" alt="" loading="lazy" onerror="this.remove()">` : '<span class="art-ph"></span>'}
        <span><div class="t">${esc(h.title)}</div><div class="a">${esc(h.artist)}</div></span>
      </button>`,
    )
    .join('');
}

async function showSong(song) {
  const run = ++state.runId;
  const seed = { ...song };
  state.seed = seed;
  state.candidates = [];
  $('list').innerHTML = '';
  $('vibeChips').innerHTML = '';
  $('features').innerHTML = '';
  $('about').hidden = true;
  $('saveBtn').hidden = true;
  $('saveBtn').onclick = null;
  $('saveBtn').disabled = false;
  $('saveBtn').textContent = 'Save top 30 to Spotify';
  $('listCount').textContent = '';
  $('pager').hidden = true;
  $('regen').hidden = true;
  state.ranked = [];
  state.ai = null;
  setAiStatus(null);
  renderLevels();
  setLoading('Getting song details…');
  renderNow(seed);
  show('result');

  const { lastfmKey } = settings();
  const loggedIn = spotify.isLoggedIn();

  // Fill in details: Spotify (id, art, album), Deezer (preview, BPM), Last.fm (about).
  const [sp, dz, info, it] = await Promise.all([
    loggedIn && !seed.spotifyId ? spotify.findTrack(seed.title, seed.artist).catch(() => null) : null,
    !seed.preview || !seed.image || !seed.deezerArtistId ? src.dzSearchTrack(seed.title, seed.artist) : null,
    lastfmKey ? src.lfmTrackInfo(seed.artist, seed.title, lastfmKey).catch(() => null) : null,
    !seed.album || !seed.image ? src.itSearch(seed.title, seed.artist).catch(() => null) : null,
  ]);
  if (run !== state.runId) return;
  if (sp) {
    seed.spotifyId = sp.id;
    seed.image ||= sp.album?.images?.[0]?.url;
    seed.album ||= sp.album?.name;
    seed.releaseDate ||= sp.album?.release_date;
    seed.durationMs ||= sp.duration_ms;
    if (seed.typed) {
      seed.title = sp.name;
      seed.artist = sp.artists[0]?.name || seed.artist;
    }
  }
  if (dz) {
    seed.image ||= dz.image;
    seed.preview ||= dz.preview;
    seed.deezerId ||= dz.deezerId;
    seed.deezerArtistId ||= dz.artistId;
    if (seed.typed && !sp) {
      seed.title = dz.title;
      seed.artist = dz.artist;
    }
  }
  if (seed.deezerId && !seed.bpm) {
    const d = await src.dzTrackDetails(seed.deezerId);
    if (d?.bpm > 0) seed.bpm = d.bpm;
    seed.releaseDate ||= d?.release_date;
    seed.album ||= d?.album?.title;
    seed.durationMs ||= d?.duration ? d.duration * 1000 : null;
  }
  if (it) {
    seed.image ||= it.image;
    seed.album ||= it.album;
    seed.releaseDate ||= it.releaseDate;
    seed.durationMs ||= it.durationMs;
    seed.preview ||= it.preview;
    if (it.genre && !(seed.genres || []).length) seed.genres = [it.genre];
  }
  if (info) {
    seed.album ||= info.album?.title;
    seed.durationMs ||= Number(info.duration) || null;
  }
  const listeners = info?.listeners ? `${Number(info.listeners).toLocaleString()} listeners on Last.fm` : '';
  const wiki = (info?.wiki?.summary || '').replace(/<a .*?<\/a>\.?/g, '').replace(/<[^>]+>/g, '').trim();
  const about = [wiki, listeners].filter(Boolean).join(' — ');
  renderNow(seed);
  pushHistory(seed);

  try {
    const taste = await ensureTasteTags();
    if (run !== state.runId) return;
    const res = await findSimilar(seed, { lastfmKey, taste, onProgress: (t) => run === state.runId && setLoading(t) });
    if (run !== state.runId) return;
    renderVibe(res.vibe.moods.length || res.vibe.genres.length ? res.vibe : describeVibe(res.seedTags, res.features), res.features, about);
    seed.features = res.features || null;
    state.seedTags = res.seedTags;
    state.candidates = res.candidates;
    state.ai = null;
    // Measure how the candidates actually sound (needs Spotify for track IDs).
    if (spotify.isLoggedIn()) {
      await addAudioFeatures(res.candidates, {
        findSpotifyId: cachedSpotifyId,
        onProgress: (t) => run === state.runId && setLoading(t),
      });
      if (run !== state.runId) return;
    }
    rankAll();
    renderPage(0);
    if (aiEnabled()) runAI(run);
    setLoading(null);
    if (!res.candidates.length) {
      $('list').innerHTML = `<li class="muted">No similar songs found${lastfmKey ? '' : ' — adding a free Last.fm key in Settings gives much better results'}.</li>`;
    }
    $('saveBtn').hidden = !(spotify.isLoggedIn() && res.candidates.length);
  } catch (e) {
    setLoading(null);
    $('list').innerHTML = `<li class="muted">Couldn't load similar songs: ${esc(e.message)}</li>`;
  }
}

function setLoading(text) {
  $('loading').hidden = !text;
  if (text) $('loadingText').textContent = text;
}

const PAGE = 10;
const LEVELS = [
  { label: 'New', f: 0 },
  { label: 'Mostly new', f: 0.33 },
  { label: 'Mix', f: 0.66 },
  { label: 'Familiar', f: 1 },
];

function currentLevel() {
  const v = Number(store.get('level', 1));
  return Number.isInteger(v) && v >= 0 && v < LEVELS.length ? v : 1;
}

function renderLevels(selected = currentLevel()) {
  $('levels').innerHTML = LEVELS.map(
    (l, i) => `<button type="button" role="radio" aria-checked="${i === selected}" data-level="${i}" class="${i === selected ? 'on' : ''}">${l.label}</button>`,
  ).join('');
  $('levels').style.setProperty('--sel', selected);
}

// Picking a level while a list is showing asks before replacing the list.
function onLevelPick(i) {
  if (!state.candidates.length) {
    store.set('level', i);
    renderLevels(i);
    return;
  }
  renderLevels(i);
  if (i === currentLevel()) {
    $('regen').hidden = true;
    return;
  }
  $('regenText').textContent = `Make a new list leaning “${LEVELS[i].label}”?`;
  $('regen').dataset.level = i;
  $('regen').hidden = false;
}

function confirmRegen(yes) {
  const i = Number($('regen').dataset.level);
  $('regen').hidden = true;
  if (!yes) {
    renderLevels(currentLevel());
    return;
  }
  store.set('level', i);
  renderLevels(i);
  stopPreview();
  state.ai = null;
  rankAll();
  renderPage(0);
  if (aiEnabled()) runAI(state.runId);
}

function rankAll() {
  const prefs = feedback.preferences();
  state.engineRanked = rank(state.candidates, {
    familiarity: LEVELS[currentLevel()].f,
    seedArtist: state.seed.artist,
    limit: 60,
    seedFeatures: state.seed.features,
    prefs,
  });
  if (!state.ai) {
    state.ranked = state.engineRanked;
    return;
  }
  // AI order first, then the rest of the engine's list.
  const seen = new Set();
  const list = [];
  for (const t of state.ai) {
    const k = trackKey(t.title, t.artist);
    if (seen.has(k) || prefs.disliked.has(k)) continue;
    seen.add(k);
    list.push(t);
  }
  for (const t of state.engineRanked) {
    const k = trackKey(t.title, t.artist);
    if (!seen.has(k)) {
      seen.add(k);
      list.push(t);
    }
  }
  state.ranked = list.slice(0, 60);
}

// Spotify track IDs are remembered so repeat searches are fast.
async function cachedSpotifyId(title, artist) {
  const ids = store.get('sp_ids', {});
  const k = trackKey(title, artist);
  if (k in ids) return ids[k] || null;
  const t = await spotify.findTrack(title, artist).catch(() => undefined);
  if (t === undefined) return null; // network error: don't cache
  const fresh = store.get('sp_ids', {});
  fresh[k] = t?.id || '';
  const keys = Object.keys(fresh);
  if (keys.length > 3000) keys.slice(0, 500).forEach((x) => delete fresh[x]);
  store.set('sp_ids', fresh);
  return t?.id || null;
}

const aiEnabled = () => {
  const s = settings();
  return s.aiProvider !== 'off' && !!s.aiKey;
};

async function runAI(run) {
  const s = settings();
  setAiStatus('working', 'AI curator is listening for the feeling…');
  try {
    const pool = state.engineRanked.slice(0, 45);
    const picks = await curate({
      provider: s.aiProvider,
      apiKey: s.aiKey,
      model: s.aiModel,
      seed: state.seed,
      seedTags: state.seedTags,
      seedFeatures: state.seed.features,
      candidates: pool,
      taste: combinedTaste(),
      feedback: feedback.summaryForAI(),
      level: LEVELS[currentLevel()].label,
    });
    if (run !== state.runId) return;
    // New songs the AI suggested must exist: confirm each on Deezer (also gives cover + preview).
    const extras = picks.filter((p) => p.candidate < 0 || !pool[p.candidate]).slice(0, 12);
    const verified = new Map();
    await Promise.all(
      extras.map(async (p) => {
        const dz = await src.dzSearchTrack(p.title, p.artist).catch(() => null);
        const a = p.artist.toLowerCase();
        if (dz && (dz.artist?.toLowerCase().includes(a) || a.includes(dz.artist?.toLowerCase())))
          verified.set(p, { title: dz.title, artist: dz.artist, image: dz.image, preview: dz.preview, deezerId: dz.deezerId, sources: { ai: 1 }, tags: {}, why: p.why, aiPick: true });
      }),
    );
    if (run !== state.runId) return;
    state.ai = picks
      .map((p) => (p.candidate >= 0 && pool[p.candidate] ? { ...pool[p.candidate], why: p.why, aiPick: true } : verified.get(p)))
      .filter(Boolean);
    if (!state.ai.length) throw new Error('the AI returned no usable songs');
    rankAll();
    renderPage(0);
    setAiStatus('done', `✦ Curated by ${s.aiProvider === 'claude' ? 'Claude' : 'Gemini'}`);
  } catch (e) {
    if (run !== state.runId) return;
    setAiStatus('error', `AI curator unavailable (${e.message}). Showing the standard list.`);
  }
}

function setAiStatus(kind, text) {
  const el = $('aiStatus');
  el.hidden = !kind;
  el.className = `ai-status ${kind || ''}`;
  el.textContent = text || '';
}

function rated(t) {
  const k = trackKey(t.title, t.artist);
  const s = trackKey(state.seed.title, state.seed.artist);
  return feedback.allFeedback().find((f) => f.key === k && f.seedKey === s)?.rating || 0;
}

function onRate(li, t, rating) {
  feedback.rate(state.seed, t, rating);
  li.querySelectorAll('.rate button').forEach((b) => b.classList.toggle('on', (b.dataset.act === 'up') === rating > 0));
  li.nextElementSibling?.classList.contains('reasons') && li.nextElementSibling.remove();
  if (rating > 0) {
    toast('Noted — more like this');
    return;
  }
  li.insertAdjacentHTML(
    'afterend',
    `<li class="reasons" data-for="${li.dataset.n}"><span>What's off?</span>${feedback.REASONS.map((r) => `<button type="button" data-reason="${r.id}">${r.label}</button>`).join('')}<button type="button" data-reason="" class="skip">Skip</button></li>`,
  );
}

function onReason(row, reason) {
  const n = Number(row.dataset.for);
  const t = state.ranked[n];
  if (reason) feedback.setReason(state.seed, t, reason);
  const li = document.querySelector(`.track[data-n="${n}"]`);
  row.remove();
  li?.classList.add('leaving');
  setTimeout(() => {
    state.ranked.splice(n, 1);
    renderPage(state.page);
  }, 380);
  toast('Got it — your next lists will avoid this');
}

const trackRow = (t, n) => `<li class="track" data-n="${n}" style="--i:${n % PAGE}">
    <span class="num">${n + 1}</span>
    <button class="art" data-act="play" aria-label="Play preview of ${esc(t.title)}">
      ${t.image ? `<img src="${esc(t.image)}" alt="" loading="lazy" onerror="this.remove()">` : ''}
      <span class="play">${t.preview ? '<svg viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M8 5.5v13a1 1 0 0 0 1.5.9l10.4-6.5a1 1 0 0 0 0-1.8L9.5 4.6A1 1 0 0 0 8 5.5Z"/></svg>' : ''}</span>
      <span class="eq" aria-hidden="true"><i></i><i></i><i></i></span>
    </button>
    <div class="info">
      <div class="t">${esc(t.title)}</div>
      <div class="a">${esc(t.artist)}</div>
      <div class="why">${esc(reasonFor(t))}</div>
    </div>
    <div class="rate">
      <button type="button" data-act="up" class="${rated(t) > 0 ? 'on' : ''}" aria-label="Good match"><svg viewBox="0 0 24 24" width="17" height="17"><path fill="currentColor" d="M2 21h4V9H2v12Zm20-11a2 2 0 0 0-2-2h-6.3l1-4.6v-.3c0-.4-.2-.8-.4-1.1L13.2 1 6.6 7.6c-.4.4-.6.9-.6 1.4v10a2 2 0 0 0 2 2h9c.8 0 1.5-.5 1.8-1.2l3-7.1c.1-.2.2-.5.2-.7v-2Z"/></svg></button>
      <button type="button" data-act="down" class="${rated(t) < 0 ? 'on' : ''}" aria-label="Not a match"><svg viewBox="0 0 24 24" width="17" height="17"><path fill="currentColor" d="M22 3h-4v12h4V3ZM2 14a2 2 0 0 0 2 2h6.3l-1 4.6v.3c0 .4.2.8.4 1.1l1.1 1 6.6-6.6c.4-.4.6-.9.6-1.4V5a2 2 0 0 0-2-2H7c-.8 0-1.5.5-1.8 1.2l-3 7.1c-.1.2-.2.5-.2.7v2Z"/></svg></button>
    </div>
    <a class="open" href="${esc(spotifyUrl(t))}" target="_blank" rel="noopener" aria-label="Open ${esc(t.title)} in Spotify">
      <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm4.6 14.4a.6.6 0 0 1-.9.2c-2.4-1.5-5.4-1.8-8.9-1a.6.6 0 1 1-.3-1.2c3.8-.9 7.2-.5 9.9 1.1.3.2.4.6.2.9Zm1.2-2.7a.8.8 0 0 1-1.1.3c-2.7-1.7-6.9-2.2-10.2-1.2a.8.8 0 1 1-.4-1.5c3.7-1.1 8.4-.6 11.5 1.3.4.3.5.8.2 1.1Zm.1-2.8C14.7 9 9.4 8.8 6.3 9.7a1 1 0 1 1-.6-1.8c3.5-1.1 9.4-.9 13.1 1.3a1 1 0 0 1-.9 1.7Z"/></svg>
    </a>
  </li>`;

function renderPage(page) {
  const total = state.ranked.length;
  const pages = Math.max(1, Math.ceil(total / PAGE));
  state.page = Math.min(Math.max(0, page), pages - 1);
  const from = state.page * PAGE;
  state.shown = state.ranked.slice(from, from + PAGE);
  $('listCount').textContent = total ? `${from + 1}–${from + state.shown.length} of ${total}` : '';
  const list = $('list');
  list.classList.remove('enter');
  list.innerHTML = state.shown.map((t, i) => trackRow(t, from + i)).join('');
  void list.offsetWidth; // restart the entrance animation
  list.classList.add('enter');
  $('pager').hidden = pages <= 1;
  $('prevPage').disabled = state.page === 0;
  $('nextPage').disabled = state.page >= pages - 1;
  $('nextPage').textContent = state.page >= pages - 1 ? 'That’s all' : `Next ${Math.min(PAGE, total - from - PAGE)}`;
  enrichShown();
}

function goPage(delta) {
  stopPreview();
  renderPage(state.page + delta);
  $('listHead').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// Fetch cover art + 30-second previews for the songs on screen: Deezer first, then Apple's iTunes.
let enrichRun = 0;
async function enrichShown() {
  const run = ++enrichRun;
  const todo = state.shown.filter((t) => (!t.image || !t.preview) && !t.enriched);
  let i = 0;
  const paint = (t) => {
    const n = state.ranked.indexOf(t);
    const art = document.querySelector(`.track[data-n="${n}"] .art`);
    if (!art || run !== enrichRun) return;
    if (t.image && !art.querySelector('img')) art.insertAdjacentHTML('afterbegin', `<img src="${esc(t.image)}" alt="" class="fade-in" onerror="this.remove()">`);
    if (t.preview && !art.querySelector('.play svg'))
      art.querySelector('.play').innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M8 5.5v13a1 1 0 0 0 1.5.9l10.4-6.5a1 1 0 0 0 0-1.8L9.5 4.6A1 1 0 0 0 8 5.5Z"/></svg>';
  };
  const worker = async () => {
    while (i < todo.length && run === enrichRun) {
      const t = todo[i++];
      t.enriched = true;
      const dz = await src.dzSearchTrack(t.title, t.artist).catch(() => null);
      if (dz) {
        t.image ||= dz.image;
        t.preview ||= dz.preview;
      }
      if (!t.image) {
        const it = await src.itSearch(t.title, t.artist).catch(() => null);
        if (it) {
          t.image ||= it.image?.replace('600x600bb', '200x200bb');
          t.preview ||= it.preview;
        }
      }
      const orig = state.candidates.find((c) => c.title === t.title && c.artist === t.artist);
      if (orig) Object.assign(orig, { image: t.image, preview: t.preview, enriched: true });
      paint(t);
    }
  };
  await Promise.all([worker(), worker(), worker()]);
}

// ---------------- previews ----------------
function stopPreview() {
  const p = $('player');
  p.pause();
  document.querySelectorAll('.track.playing').forEach((el) => el.classList.remove('playing'));
  $('nowPreview').classList.remove('playing');
  $('nowPreview').querySelector('span').textContent = 'Preview';
}

function playPreview(url, el, label) {
  const p = $('player');
  const same = p.src === url && !p.paused;
  stopPreview();
  if (same) return;
  p.src = url;
  p.play().catch(() => toast("Couldn't play the preview"));
  el?.classList.add('playing');
  if (label) {
    label.classList.add('playing');
    label.querySelector('span').textContent = 'Pause';
  }
}

// ---------------- playlist ----------------
async function savePlaylist() {
  const btn = $('saveBtn');
  btn.disabled = true;
  try {
    const tracks = state.ranked.slice(0, 30);
    const uris = [];
    if (state.seed.spotifyId) uris.push(`spotify:track:${state.seed.spotifyId}`);
    let done = 0;
    let i = 0;
    const worker = async () => {
      while (i < tracks.length) {
        const t = tracks[i++];
        if (!t.spotifyId) {
          const found = await spotify.findTrack(t.title, t.artist).catch(() => null);
          if (found) t.spotifyId = found.id;
        }
        btn.textContent = `Finding songs on Spotify… ${++done}/${tracks.length}`;
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    tracks.forEach((t) => t.spotifyId && uris.push(`spotify:track:${t.spotifyId}`));
    btn.textContent = 'Creating playlist…';
    const pl = await spotify.createPlaylist(
      `Vibe: ${state.seed.title}`,
      `Songs with the same vibe as ${state.seed.title} by ${state.seed.artist}. Made with Vibe Finder.`,
      [...new Set(uris)],
    );
    toast(`Playlist saved with ${new Set(uris).size} songs`);
    btn.textContent = 'Open playlist in Spotify';
    btn.disabled = false;
    btn.onclick = () => window.open(pl.external_urls?.spotify || `https://open.spotify.com/playlist/${pl.id}`, '_blank');
    return;
  } catch (e) {
    toast(`Couldn't save the playlist: ${e.message}`, 5000);
  }
  btn.disabled = false;
  btn.textContent = 'Save top 30 to Spotify';
}

// ---------------- wiring ----------------
function wire() {
  $('micBtn').addEventListener('click', onMic);
  $('settingsBtn').addEventListener('click', openSettings);
  $('homeBtn').addEventListener('click', () => {
    stopPreview();
    show('home');
  });
  $('againBtn').addEventListener('click', () => {
    stopPreview();
    show('home');
    onMic();
  });
  $('typeBtn').addEventListener('click', () => {
    $('typeForm').hidden = !$('typeForm').hidden;
    if (!$('typeForm').hidden) $('typeTitle').focus();
  });
  $('typeForm').addEventListener('submit', onTypeSubmit);
  $('history').addEventListener('click', (e) => {
    const b = e.target.closest('.hist-item');
    if (!b) return;
    const h = store.get('history', [])[Number(b.dataset.i)];
    if (h) showSong({ title: h.title, artist: h.artist, image: h.image, spotifyId: h.spotifyId });
  });
  $('levels').addEventListener('click', (e) => {
    const b = e.target.closest('[data-level]');
    if (b) onLevelPick(Number(b.dataset.level));
  });
  $('regenYes').addEventListener('click', () => confirmRegen(true));
  $('regenNo').addEventListener('click', () => confirmRegen(false));
  $('prevPage').addEventListener('click', () => goPage(-1));
  $('nextPage').addEventListener('click', () => goPage(1));
  $('list').addEventListener('click', (e) => {
    const reasonBtn = e.target.closest('[data-reason]');
    if (reasonBtn) return onReason(reasonBtn.closest('.reasons'), reasonBtn.dataset.reason);
    const rateBtn = e.target.closest('[data-act="up"], [data-act="down"]');
    if (rateBtn) {
      const li = rateBtn.closest('.track');
      const t = state.ranked[Number(li.dataset.n)];
      if (t) onRate(li, t, rateBtn.dataset.act === 'up' ? 1 : -1);
      return;
    }
    const btn = e.target.closest('[data-act="play"]');
    if (!btn) return;
    const li = btn.closest('.track');
    const t = state.ranked[Number(li.dataset.n)];
    if (t?.preview) playPreview(t.preview, li);
    else toast('No preview for this one — open it in Spotify');
  });
  $('nowPreview').addEventListener('click', () => state.seed?.preview && playPreview(state.seed.preview, null, $('nowPreview')));
  $('player').addEventListener('ended', stopPreview);
  $('saveBtn').addEventListener('click', () => {
    if (!$('saveBtn').onclick) savePlaylist();
  });

  $('settingsForm').addEventListener('submit', (e) => {
    if (e.submitter?.value === 'save') saveSettings();
  });
  $('closeSettings').addEventListener('click', () => $('settings').close());
  $('spotifyLogin').addEventListener('click', () => {
    saveSettings();
    spotify.login().catch((e) => toast(e.message));
  });
  $('spotifyRefresh').addEventListener('click', () => refreshSpotifyTaste());
  $('spotifyLogout').addEventListener('click', () => {
    spotify.logout();
    store.remove('taste_spotify');
    renderSettings();
    updateBanner();
  });
  $('aiProvider').addEventListener('change', renderAiHelp);
  $('clearFeedback').addEventListener('click', () => {
    if (!confirm('Forget all your ratings?')) return;
    feedback.clearFeedback();
    renderSettings();
  });
  $('method').addEventListener('change', () => {
    $('shortcutBox').hidden = $('method').value !== 'shortcut';
    $('auddBox').hidden = $('method').value !== 'audd';
  });
  $('testShortcut').addEventListener('click', () => {
    saveSettings();
    location.href = `shortcuts://run-shortcut?name=${encodeURIComponent(settings().shortcutName)}`;
  });
  $('importFiles').addEventListener('change', (e) => e.target.files.length && importFiles([...e.target.files]));
  $('clearData').addEventListener('click', () => {
    if (!confirm('Clear keys, Spotify connection, taste profile and history from this device?')) return;
    try {
      Object.keys(localStorage)
        .filter((k) => k.startsWith('vf_'))
        .forEach((k) => localStorage.removeItem(k));
    } catch {}
    location.reload();
  });
}

// Only a song name arrived (e.g. the shortcut sent no artist): look the song up to find the artist.
async function resolveAndShow(text) {
  setMicUi('working', 'Looking up the song…', text);
  const hit = await src.itLookup(text).catch(() => null);
  setMicUi('idle', 'Tap to find the vibe', '');
  if (hit) showSong(hit);
  else toast(`Couldn't find "${text}" — try typing the song instead`, 5000);
}

// Reads a song handed over by the Shazam shortcut. Accepts ?q=Title%0AArtist, ?title=…&artist=…,
// a bare ?Title%0AArtist, or the same in the #hash.
function readSongFromUrl() {
  const decode = (x) => {
    try {
      return decodeURIComponent(x.replace(/\+/g, ' '));
    } catch {
      return x;
    }
  };
  const rawSearch = location.search.replace(/^\?/, '');
  const rawHash = location.hash.replace(/^#/, '');
  if (!rawSearch && !rawHash) return null;
  if (/(^|&)(code|error|state)=/.test(rawSearch)) return null; // Spotify login redirect
  const params = new URLSearchParams(rawSearch || rawHash);
  let title = params.get('title');
  let artist = params.get('artist');
  let text = params.get('q') ?? params.get('song') ?? params.get('text');
  if (!title && text == null) text = decode(rawSearch || rawHash).replace(/^(q|song|text)=/, '');
  if (!title && text) {
    // Some versions of Shortcuts encode twice; undo the extra layer.
    if (/%[0-9a-f]{2}/i.test(text)) text = decode(text);
    const parts = text.split(/\r?\n|\r/).map((x) => x.trim()).filter(Boolean);
    if (parts.length >= 2) [title, artist] = parts;
    else {
      const m = parts[0]?.split(/\s+[—–-]\s+|\s+by\s+/i) || [];
      [title, artist] = m.length >= 2 ? m : [parts[0], ''];
    }
  }
  return { title: (title || '').trim(), artist: (artist || '').trim(), raw: decode(rawSearch || rawHash) };
}

async function init() {
  wire();
  renderLevels();
  renderHistory();
  try {
    const token = await spotify.handleRedirect();
    if (token) {
      toast('Spotify connected');
      refreshSpotifyTaste(true).then(() => toast('Your Spotify taste is loaded'));
    }
  } catch (e) {
    toast(e.message, 5000);
  }
  // Refresh the Spotify taste profile every few days.
  const sp = store.get('taste_spotify');
  if (spotify.isLoggedIn() && (!sp || !sp.topTracks || Date.now() - sp.updated > 3 * 864e5)) refreshSpotifyTaste(true);
  // A song handed over by the Shazam shortcut: ?q=Title%0AArtist  (or ?title=…&artist=…)
  const received = readSongFromUrl();
  if (received) {
    history.replaceState(null, '', location.pathname);
    store.set('shortcut_ok', true);
    const { title, artist, raw } = received;
    if (title && artist) showSong({ title, artist });
    else if (title || artist) resolveAndShow(title || artist);
    else toast(`The shortcut opened the app but sent no song (got: "${raw || 'nothing'}")`, 9000);
  }
  updateBanner();
  const s = settings();
  if (s.method === 'shortcut') $('micHint').textContent = 'Uses your iPhone\'s built-in Shazam.';
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}

init();
