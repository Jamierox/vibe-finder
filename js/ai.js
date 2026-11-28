// Optional AI curator: a language model re-orders the candidates (and may add a few songs it knows)
// by how well they match the *feeling* of the song — emotion, energy, pace, groove, structure.
// Providers: Google Gemini (free API key) or Anthropic Claude (paid API key). Keys stay on this device.

export const AI_DEFAULTS = {
  gemini: { model: 'gemini-flash-latest', keyUrl: 'https://aistudio.google.com/apikey', label: 'Google Gemini (free key)' },
  claude: { model: 'claude-opus-5-5', keyUrl: 'https://platform.claude.com/settings/keys', label: 'Claude (paid API key)' },
};

const SYSTEM = `You are an expert music curator with deep knowledge of music from every country and language, including Indian film and independent music.
A listener just heard a song and wants more songs that give the SAME FEELING. Judge each song on:
1. Emotion and mood (romantic, longing, joyful, melancholic, defiant, chill, ...)
2. Energy and pace: tempo, intensity, whether it is a dance track or not
3. Groove, instrumentation and song structure (ballad, anthem, qawwali-influenced, acoustic, EDM drop, rap verses, ...)
4. Genre: closely related but not necessarily identical; usually the same language/scene unless the listener's history says otherwise
A shared broad label is NOT enough: a peppy dance banger is a bad match for an upbeat-but-not-dance romantic song even if both are "Bollywood".
Use the measured audio features when given (danceability, energy, valence = happiness, tempo in BPM).
Respect the listener's past ratings: avoid what they disliked and why, lean towards what they liked.
Only name real, released songs, with their exact title and main artist.`;

function buildPrompt({ seed, seedTags, seedFeatures, candidates, taste, feedback, level }) {
  const r = (x) => (typeof x === 'number' ? Math.round(x * 100) / 100 : undefined);
  const feat = (f) => (f ? { dance: r(f.danceability), energy: r(f.energy), happy: r(f.valence), acoustic: r(f.acousticness), bpm: f.tempo ? Math.round(f.tempo) : undefined } : undefined);
  const data = {
    song: {
      title: seed.title,
      artist: seed.artist,
      album: seed.album,
      year: seed.releaseDate ? String(seed.releaseDate).slice(0, 4) : undefined,
      genres: seed.genres,
      tags: Object.keys(seedTags || {}).slice(0, 10),
      sound: feat(seedFeatures),
    },
    familiarity: level,
    listener_top_artists: (taste?.topArtists || []).slice(0, 20),
    listener_ratings: feedback,
    candidates: candidates.map((c, i) => ({
      i,
      title: c.title,
      artist: c.artist,
      tags: Object.keys(c.tags || {}).slice(0, 6),
      sound: feat(c.features),
      known_to_listener: c.known || undefined,
      favourite_artist: c.fav > 0.25 || undefined,
    })),
  };
  return `${JSON.stringify(data)}

Pick the best matches for "${seed.title}" by ${seed.artist}, best first. Use the candidates (by index "i") and, where you know better fits that are missing, add up to 12 other real songs (candidate: -1).
Familiarity "${level}": "New" = mostly songs the listener doesn't know; "Familiar" = favour their favourite artists and songs they know.
Return 30 to 40 picks. For each, "why" is one short phrase (max 8 words) about the shared feeling, e.g. "same longing, mid-tempo acoustic romance".`;
}

const SCHEMA = {
  type: 'object',
  properties: {
    picks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          candidate: { type: 'integer' },
          title: { type: 'string' },
          artist: { type: 'string' },
          why: { type: 'string' },
        },
        required: ['candidate', 'title', 'artist', 'why'],
        additionalProperties: false,
      },
    },
  },
  required: ['picks'],
  additionalProperties: false,
};

async function callGemini(apiKey, model, prompt) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM }] },
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json', temperature: 0.4 },
    }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error?.message || `Gemini error ${res.status}`);
  const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
  return text;
}

let anthropicModule = null;
async function callClaude(apiKey, model, prompt) {
  anthropicModule ||= await import('https://cdn.jsdelivr.net/npm/@anthropic-ai/sdk/+esm');
  const Anthropic = anthropicModule.default;
  const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true });
  const params = {
    model,
    max_tokens: 16000,
    system: SYSTEM,
    messages: [{ role: 'user', content: prompt }],
    output_config: { format: { type: 'json_schema', schema: SCHEMA } },
  };
  let msg;
  try {
    // Server-side fallback: if a safety classifier declines, the API retries on a suitable model.
    msg = await client.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' });
  } catch (e) {
    if (e instanceof Anthropic.BadRequestError) msg = await client.messages.create(params);
    else throw e;
  }
  if (msg.stop_reason === 'refusal') throw new Error('Claude declined this request');
  return msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
}

function parsePicks(text) {
  const json = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
  const data = JSON.parse(json);
  return (data.picks || []).filter((p) => p && p.title && p.artist);
}

/**
 * Returns an ordered list of { candidate: index | -1, title, artist, why }.
 * opts: { provider, apiKey, model, seed, seedTags, seedFeatures, candidates, taste, feedback, level }
 */
export async function curate(opts) {
  const { provider, apiKey } = opts;
  const model = opts.model || AI_DEFAULTS[provider]?.model;
  if (!apiKey) throw new Error('No AI key');
  const prompt = buildPrompt(opts);
  const text = provider === 'claude' ? await callClaude(apiKey, model, prompt) : await callGemini(apiKey, model, prompt);
  return parsePicks(text);
}
