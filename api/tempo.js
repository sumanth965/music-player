import { fetchTempo } from './_lib/tempo.js';
import { videoReplays } from './_lib/youtube.js';

const cache = new Map();
const replayCache = new Map();
const VIDEO_ID = /^[\w-]{11}$/;

const TTL_MS = 86_400_000;

const read = (store, key) => {
  const entry = store.get(key);
  if (!entry) return undefined;
  if (entry.until <= Date.now()) {
    store.delete(key);
    return undefined;
  }
  return entry.value;
};

const remember = (store, key, value, ttlMs = TTL_MS) => {
  store.delete(key);
  if (store.size >= 500) store.delete(store.keys().next().value);
  store.set(key, { value, until: Date.now() + ttlMs });
};

// "Most replayed" for the exact video playing; a video without enough views has none.
async function replaysFor(video) {
  if (!video) return { replays: undefined, ok: true };
  const cached = read(replayCache, video);
  if (cached !== undefined) return { replays: cached, ok: true };
  try {
    const replays = await videoReplays(video, { timeout: 3500 });
    remember(replayCache, video, replays, replays.length ? TTL_MS : 300_000);
    return { replays, ok: true };
  } catch {
    return { replays: [], ok: false };
  }
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    return res.end();
  }
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET, OPTIONS');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const { artist, title, video: rawVideo } = req.query || {};
  if (![artist, title].every(value => typeof value === 'string' && value.trim() && value.length <= 200 && !Array.from(value).some(character => character.charCodeAt(0) < 32))) {
    return res.status(400).json({ error: 'Valid artist and title are required.' });
  }
  const video = typeof rawVideo === 'string' && VIDEO_ID.test(rawVideo) ? rawVideo : null;
  const key = `${artist.trim()}\u0000${title.trim()}`;
  const cachedTempo = read(cache, key);
  const [tempo, replayState] = await Promise.all([
    cachedTempo !== undefined
      ? cachedTempo
      : fetchTempo({ artist: artist.trim(), title: title.trim() }).then(value => {
          remember(cache, key, value, value?.bpm ? TTL_MS : 300_000);
          return value;
        }, () => null),
    replaysFor(video),
  ]);
  const replays = replayState.replays;
  const body = replays === undefined ? tempo : { ...(tempo || { bpm: null }), replays };
  if (!tempo && !replays?.length) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(503).json({ bpm: null, ...(replays ? { replays } : {}), error: 'Tempo metadata is temporarily unavailable.' });
  }
  res.setHeader('Cache-Control', replayState.ok && tempo ? 'public, s-maxage=86400, stale-while-revalidate=604800' : 'public, s-maxage=300');
  return res.json(body);
}
