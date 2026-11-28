# Vibe Finder

Tap the mic, let it hear the song that's playing, and get:

- **The song**: title, artist, album, year, length, BPM, label, a short description and a 30-second preview.
- **Its vibe**: mood and genre tags (e.g. *dreamy · chill · psychedelic*), plus energy / happiness / danceability bars when available.
- **Songs with the same vibe, 10 at a time**, best match first, with *Next 10* to see more. A 4-step **New · Mostly new · Mix · Familiar** selector decides whether to lean towards discoveries or songs and artists you already love (it asks before replacing the list).
- **Open in Spotify** for any song, or **Save top 30 to Spotify** as a playlist.

It is a web app (PWA): no App Store, no APK. It works on iPhone and Android.

Live at **https://jamierox.github.io/vibe-finder/**

## Install on your phone

- **iPhone:** open the link in **Safari** → Share → **Add to Home Screen**.
- **Android:** open the link in **Chrome** → ⋮ menu → **Add to Home screen** / **Install app**.

## One-time setup (all free)

Open ⚙️ Settings in the app:

| What | Why | Where to get it |
|---|---|---|
| **Connect Spotify** | Learns your taste from your top artists/tracks, saves playlists | Button in Settings (uses Spotify's own login page) |
| **Shazam shortcut** (iPhone, free) | Recognises the song using the iPhone's built-in Shazam | See below |
| AudD API token *(optional, paid after 300 requests)* | Alternative recogniser that records in the browser | https://dashboard.audd.io/ |
| **Last.fm API key** | Similar songs and mood tags (much better results) | https://www.last.fm/api/account/create |
| Last.fm username *(optional)* | Uses your Last.fm listening history too | your Last.fm profile |
| Spotify data export *(optional)* | Imports your full listening history | Spotify → Account → Privacy → Download your data |

Keys are stored only in your browser on your device (localStorage). Nothing is sent anywhere except to the service each key belongs to.

## Free song recognition on iPhone (Shazam shortcut)

iPhones include Shazam, and the free **Shortcuts** app can use it. Create this shortcut once:

1. Shortcuts app → **+** → name it **Vibe Finder**.
2. Add **Recognize Music**.
3. Add **Text** containing *Shazam Media → Title*, a new line, then *Shazam Media → Artist*.
4. Add **URL Encode**.
5. Add **Open URLs** with `https://jamierox.github.io/vibe-finder/?q=` followed by the *URL Encoded Text* variable.

The app's mic button runs the shortcut. You can also put the shortcut on your Home Screen, the Action Button or Back Tap. Results open in **Safari**, so enter your keys and connect Spotify in Safari: iOS keeps home-screen web apps' storage separate from Safari's.

## Ratings and the AI curator

- **👍 / 👎 on any suggestion.** A 👎 asks what's off (too dancey, too slow, too sad, too happy, wrong genre/language, not my taste). Ratings are stored on your device and shape every later list: disliked songs never come back, and the reasons become rules (e.g. "don't suggest songs much more danceable than the one I searched").
- **AI curator (optional).** In Settings, pick **Google Gemini** (free API key from aistudio.google.com) or **Claude** (paid API key). The model re-orders the list by feeling (emotion, energy, pace, groove, structure), reads your ratings, and may add songs it knows fit better; every added song is checked on Deezer so made-up titles are dropped.

## How the recommendations work

1. **Recognise** with the iPhone's Shazam (via the shortcut) or, optionally, a ~10 s clip sent to AudD.
2. **Gather candidates** from several free sources:
   - Last.fm similar tracks ("people who play this also play")
   - Last.fm similar artists → their best songs
   - Deezer artist radio and related artists
   - ReccoBeats recommendations (when available)
   - Last.fm top songs for the song's main mood and genre tags (for discovery)
3. **Measure the sound**: danceability, energy, happiness, acousticness and tempo for the song and the top candidates (ReccoBeats, via Spotify track IDs), so a dance banger isn't matched to a mid-tempo romantic song.
4. **Score the vibe**: compare the mood/genre tag profile of every candidate with the recognised song (mood words such as *chill, melancholic, euphoric* count more than genres).
5. **Personalise**: build a tag profile from your favourite artists. Candidates that fit your taste get a boost. Songs you already know are pushed down unless you slide towards *Familiar*.
6. **Diversify**: at most two songs per artist.

## Files

```
index.html            page layout
style.css             styling
js/app.js             UI and flow
js/recognize.js       microphone recording + AudD
js/sources.js         Last.fm, Deezer, ReccoBeats clients
js/engine.js          candidate gathering, mood scoring, ranking
js/spotify.js         Spotify login (PKCE, no client secret) + API
js/config.js          Spotify Client ID and redirect URI
sw.js                 offline cache for the app itself
```

## Spotify developer settings

- App type: **Web API**
- Redirect URI: `https://jamierox.github.io/vibe-finder/` (add `http://127.0.0.1:5173/` for local testing)
- Development mode allows up to 5 users. Add each person's Spotify email under **User Management**.

## Run locally

```
python3 -m http.server 5173 --bind 127.0.0.1
```

then open http://127.0.0.1:5173/
