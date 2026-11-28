// Records a short clip from the microphone and identifies it with the AudD API.

function pickMime() {
  if (typeof MediaRecorder === 'undefined') return null;
  const options = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/aac'];
  return options.find((m) => MediaRecorder.isTypeSupported?.(m)) || '';
}

// Records `seconds` of audio. `onLevel(0..1)` is called while recording to drive the animation.
// Aborting `signal` stops early; whatever was recorded so far is still returned.
export async function recordClip(seconds, { onLevel, onTick, signal } = {}) {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('This browser cannot use the microphone. On iPhone, open the app in Safari.');
  const mime = pickMime();
  if (mime === null) throw new Error('Recording is not supported in this browser.');

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
  } catch (e) {
    throw new Error(e.name === 'NotAllowedError' ? 'Microphone permission was denied. Allow it in your browser settings and try again.' : `Could not open the microphone (${e.message})`);
  }

  let ctx, raf;
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    ctx = new AC();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    ctx.createMediaStreamSource(stream).connect(analyser);
    const buf = new Uint8Array(analyser.fftSize);
    const loop = () => {
      analyser.getByteTimeDomainData(buf);
      let sum = 0;
      for (const v of buf) sum += ((v - 128) / 128) ** 2;
      onLevel?.(Math.min(1, Math.sqrt(sum / buf.length) * 4));
      raf = requestAnimationFrame(loop);
    };
    loop();
  } catch {}

  const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  const chunks = [];
  recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);

  const done = new Promise((resolve) => (recorder.onstop = resolve));
  recorder.start(250);
  const started = Date.now();
  const timer = setInterval(() => {
    const elapsed = (Date.now() - started) / 1000;
    onTick?.(Math.min(1, elapsed / seconds));
    if (elapsed >= seconds && recorder.state === 'recording') recorder.stop();
  }, 100);
  signal?.addEventListener('abort', () => recorder.state === 'recording' && recorder.stop());

  await done;
  clearInterval(timer);
  cancelAnimationFrame(raf);
  stream.getTracks().forEach((t) => t.stop());
  ctx?.close().catch(() => {});
  onLevel?.(0);
  const type = recorder.mimeType || mime || 'audio/webm';
  const blob = new Blob(chunks, { type });
  blob.seconds = (Date.now() - started) / 1000;
  return blob;
}

// Sends the clip to AudD. Returns null when no song was recognised.
export async function identify(blob, token) {
  if (!token) throw new Error('Add your AudD API token in Settings first (free at audd.io).');
  const ext = blob.type.includes('mp4') || blob.type.includes('aac') ? 'm4a' : blob.type.includes('ogg') ? 'ogg' : 'webm';
  const form = new FormData();
  form.append('api_token', token);
  form.append('file', blob, `clip.${ext}`);
  form.append('return', 'spotify,deezer,apple_music');

  const res = await fetch('https://api.audd.io/', { method: 'POST', body: form });
  const data = await res.json().catch(() => null);
  if (!data) throw new Error(`Recognition service error (${res.status})`);
  if (data.status === 'error') {
    const msg = data.error?.error_message || 'Recognition failed';
    throw new Error(/token|limit|subscription/i.test(msg) ? `AudD: ${msg}. Check your token in Settings.` : `AudD: ${msg}`);
  }
  const r = data.result;
  if (!r) return null;

  const spotifyImg = r.spotify?.album?.images?.[0]?.url;
  const appleImg = r.apple_music?.artwork?.url?.replace('{w}', '600').replace('{h}', '600');
  return {
    title: r.title,
    artist: r.artist,
    album: r.album || r.spotify?.album?.name,
    releaseDate: r.release_date || r.spotify?.album?.release_date,
    label: r.label,
    image: spotifyImg || r.deezer?.album?.cover_big || appleImg || null,
    genres: r.apple_music?.genreNames?.filter((g) => g !== 'Music') || [],
    durationMs: r.spotify?.duration_ms || (r.deezer?.duration ? r.deezer.duration * 1000 : null),
    spotifyId: r.spotify?.id || null,
    spotifyUri: r.spotify?.uri || null,
    deezerId: r.deezer?.id || null,
    deezerArtistId: r.deezer?.artist?.id || null,
    preview: r.deezer?.preview || r.apple_music?.previews?.[0]?.url || null,
    songLink: r.song_link || null,
  };
}
