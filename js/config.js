// Public configuration. Nothing in here is secret.
// The Spotify Client ID is safe to publish: the app uses the PKCE login flow,
// which does not need (and never uses) a Client Secret.
export const SPOTIFY_CLIENT_ID = '57fa237a1411435283e60af8f8b0cf1b';

// Must match a Redirect URI registered in the Spotify developer dashboard exactly.
// Resolves to https://jamierox.github.io/vibe-finder/ when hosted on GitHub Pages.
export const REDIRECT_URI = new URL('./', location.href).href;

export const SPOTIFY_SCOPES = [
  'user-top-read',
  'user-library-read',
  'user-read-recently-played',
  'playlist-modify-private',
  'playlist-modify-public',
].join(' ');

// How long the microphone listens before sending the clip for recognition.
export const RECORD_SECONDS = 10;
