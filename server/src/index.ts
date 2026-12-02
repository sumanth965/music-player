import express, { Request, Response } from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import axios from 'axios';
import { exec } from 'child_process';
import { promisify } from 'util';
import { scraper } from './scraper.js';
import { lyricsCache } from './cache.js';
import multer from 'multer';
import {
  handleSearch,
  handleCollection,
  handleRecommendations,
  handleMood,
  handleTempo,
  handleTranscribe,
} from './catalog.js';

const execAsync = promisify(exec);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config();
dotenv.config({ path: path.resolve(__dirname, '../.env') });
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

const app = express();
const PORT = process.env.PORT || 3001;
const videoSearchCache = new Map<string, { value: any; expiresAt: number }>();

const MAX_VIDEO_CACHE = 500;

const readCache = (key: string) => {
  const cached = videoSearchCache.get(key);
  if (!cached) return null;
  if (cached.expiresAt < Date.now()) {
    videoSearchCache.delete(key);
    return null;
  }
  videoSearchCache.delete(key);
  videoSearchCache.set(key, cached);
  return cached.value;
};

const writeCache = (key: string, value: any, ttlMs = 1000 * 60 * 30) => {
  videoSearchCache.delete(key);
  if (videoSearchCache.size >= MAX_VIDEO_CACHE) {
    const oldest = videoSearchCache.keys().next().value;
    if (oldest !== undefined) videoSearchCache.delete(oldest);
  }
  videoSearchCache.set(key, { value, expiresAt: Date.now() + ttlMs });
};

// ─── Video Query Strategy ─────────────────────────────────────────────────────
// Ordered by reliability: Topic/VEVO channels first (auto-generated official),
// then official audio variants, then broader fallbacks.
const videoQueriesFor = (artist: string, title: string) => {
  const base = `${artist} ${title}`.replace(/\s+/g, ' ').trim();
  const dash = `${artist} - ${title}`.replace(/\s+/g, ' ').trim(); // YouTube standard format
  return [
    // Tier 1: YouTube Music auto-generated (most accurate title+duration)
    `${base} topic`,
    `${dash} topic`,
    `${artist} - topic ${title}`,
    // Tier 2: VEVO (official label channels)
    `${base} vevo`,
    // Tier 3: Official audio (no visuals, exact track)
    `${base} official audio`,
    `${dash} official audio`,
    // Tier 4: Other official formats
    `${base} audio`,
    `${base} visualizer`,
    `${base} official video`,
    // Tier 5: Broad fallbacks
    base,
    dash,
  ];
};

const cleanMatchText = (value: string) => value
  .normalize('NFKD')
  .replace(/[\u0300-\u036f]/g, '')
  .toLowerCase()
  .replace(/&/g, ' and ')
  .replace(/[^\p{L}\p{N} ]/gu, ' ')
  .replace(/\s+/g, ' ')
  .trim();

const tokenize = (value: string) => cleanMatchText(value).split(' ').filter(Boolean);

const tokenOverlap = (a: string, b: string) => {
  const aTokens = new Set(tokenize(a));
  const bTokens = new Set(tokenize(b));
  if (!aTokens.size || !bTokens.size) return 0;
  let hits = 0;
  for (const token of aTokens) if (bTokens.has(token)) hits++;
  return hits / Math.max(aTokens.size, bTokens.size);
};

// Coverage: what fraction of TARGET tokens appear in CANDIDATE
const tokenCoverage = (target: string, candidate: string): number => {
  const targetToks = tokenize(target);
  if (!targetToks.length) return 0;
  const candidateSet = new Set(tokenize(candidate));
  const hits = targetToks.filter(t => candidateSet.has(t)).length;
  return hits / targetToks.length;
};

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

const extractVideoIds = (html: string) => [...new Set(
  [...html.matchAll(/"videoId":"([a-zA-Z0-9_-]{11})"/g)].map((match) => match[1])
)];

const parseDurationText = (value: string) => {
  if (!value) return 0;
  const parts = value.trim().split(':').map((part) => Number(part));
  if (parts.some((part) => Number.isNaN(part))) return 0;
  return parts.reduce((total, part) => total * 60 + part, 0);
};

// ─── IMPROVED: scoreVideoCandidate ───────────────────────────────────────────
// Hard gates prevent wrong-song matches regardless of other scores.
// Duration is weighted heavily when provided (from iTunes).
const HARD_REJECT = -99999;

const scoreVideoCandidate = (
  candidateTitle: string,
  candidateChannel: string,
  duration = 0,
  desiredDuration = 0,
  artist = '',
  track = '',
): number => {
  const t = cleanMatchText(candidateTitle);
  const ch = cleanMatchText(candidateChannel);

  const trackTokens = tokenize(track);
  const artistTokens = tokenize(artist);

  // ── HARD GATE 1: Track title must be substantially present ──────────────
  // Every significant track token must appear in the video title.
  const significantTrackToks = trackTokens.filter(tok => tok.length > 2);
  if (significantTrackToks.length > 0) {
    const titleSet = new Set(tokenize(candidateTitle));
    const trackHits = significantTrackToks.filter(tok => titleSet.has(tok)).length;
    const trackCoverage = trackHits / significantTrackToks.length;
    // VERY STRICT GATE: almost the exact match required
    if (trackCoverage < 0.85) return HARD_REJECT;
  }

  // ── SMART DURATION GATE: Adaptive tolerance based on song length ─────────
  if (desiredDuration > 0 && duration > 0) {
    const diff = Math.abs(duration - desiredDuration);
    const ratio = diff / desiredDuration;
    
    if (desiredDuration < 120) {
      // Short songs (< 2min): allow up to 10s difference
      if (diff > 10) return HARD_REJECT;
    } else if (desiredDuration < 300) {
      // Medium songs (2-5min): allow up to 5s or 3% variation
      if (diff > 5 && ratio > 0.03) return HARD_REJECT;
    } else {
      // Long songs (> 5min): allow up to 8s or 2% variation
      if (diff > 8 && ratio > 0.02) return HARD_REJECT;
    }
  }

  // ── HARD GATE 3: Reject known bad content types ──────────────────────────
  if (/\bkaraoke\b|\bnightcore\b|\breaction\b|\bpitch shift\b/.test(t)) return HARD_REJECT;

  // ── Base scoring ─────────────────────────────────────────────────────────
  let score = 0;

  const artistCov = tokenCoverage(artist, candidateTitle);
  const trackCov  = tokenCoverage(track, candidateTitle);

  score += artistCov * 45;
  score += trackCov  * 80;

  // Exact full-string containment bonus
  if (t.includes(cleanMatchText(track))) score += 35;
  if (t.includes(cleanMatchText(artist))) score += 20;

  // ── Channel type bonuses (Topic = auto-generated official YouTube Music) ──
  if (/\btopic\b/.test(ch) || /\btopic\b/.test(t)) score += 50;  // highest priority
  if (/vevo$/.test(ch) || /\bvevo\b/.test(t)) score += 35;       // official label
  if (/\bofficial audio\b/.test(t)) score += 30;
  else if (/\bofficial\b/.test(t) && !/\bmusic video\b/.test(t)) score += 12;
  if (/\baudio\b/.test(t)) score += 18;
  if (/\bvisualizer\b/.test(t)) score += 10;

  // ── Soft penalties ───────────────────────────────────────────────────────
  if (/\blyrics?\b/.test(t)) score -= 12;
  if (/\bmusic video\b/.test(t)) score -= 5;
  if (/\blive\b|\bcover\b|\bsped up\b|\bslowed\b/.test(t)) score -= 50;
  if (/\btranslat/.test(t) || /\bremix\b/.test(t)) score -= 20;

  // ── DURATION SCORING: Primary factor for exact match ─────────────────────
  if (desiredDuration > 0 && duration > 0) {
    const diff = Math.abs(duration - desiredDuration);
    const ratio = diff / desiredDuration;
    
    // Very precise match
    if (diff <= 1 || ratio <= 0.01) score += 120;
    else if (diff <= 2 || ratio <= 0.02) score += 100;
    else if (diff <= 3 || ratio <= 0.03) score += 75;
    else if (diff <= 5 || ratio <= 0.05) score += 50;
    else if (diff <= 8 || ratio <= 0.08) score += 25;
    else score -= 30;
  } else if (desiredDuration > 0 && duration === 0) {
    score -= 20;
  }

  return score;
};

// ─── IMPROVED: toVideoConfidence ─────────────────────────────────────────────
const toVideoConfidence = (
  score: number,
  candidateTitle: string,
  candidateChannel: string,
  artist: string,
  track: string,
  duration = 0,
  desiredDuration = 0,
): number => {
  if (score === HARD_REJECT) return 0;

  let confidence = clamp(score / 300, 0, 1);

  const trackCov   = tokenCoverage(track, candidateTitle);
  const artistCov  = tokenCoverage(artist, candidateTitle);

  // Duration-weighted confidence
  confidence = confidence * 0.30 + trackCov * 0.35 + artistCov * 0.15;

  // Duration match is critical
  if (desiredDuration > 0 && duration > 0) {
    const diff = Math.abs(duration - desiredDuration);
    const ratio = diff / desiredDuration;
    
    if (diff <= 1 || ratio <= 0.01)       confidence += 0.25;
    else if (diff <= 2 || ratio <= 0.02)    confidence += 0.20;
    else if (diff <= 3 || ratio <= 0.03)    confidence += 0.15;
    else if (diff <= 5 || ratio <= 0.05)    confidence += 0.10;
    else if (diff <= 8 || ratio <= 0.08)    confidence += 0.05;
    else                                   confidence -= 0.15;
  } else if (desiredDuration > 0 && duration === 0) {
    confidence -= 0.10;
  }

  // Channel type boosts
  const ch = cleanMatchText(candidateChannel);
  if (/\btopic\b/.test(ch)) confidence += 0.12;
  if (/vevo$/.test(ch))     confidence += 0.08;

  return clamp(confidence, 0, 1);
};

// ─── HTML extraction helpers ─────────────────────────────────────────────────
const extractTitleMap = (html: string): Map<string, string> => {
  const map = new Map<string, string>();
  // Pattern 1: videoId near title runs
  for (const m of html.matchAll(/"videoId":"([a-zA-Z0-9_-]{11})"[\s\S]{0,800}?"title":\{"runs":\[\{"text":"([^"]+)"/g)) {
    if (!map.has(m[1])) map.set(m[1], m[2]);
  }
  // Pattern 2: title before videoId (alternate JSON ordering)
  for (const m of html.matchAll(/"title":\{"runs":\[\{"text":"([^"]+)"[\s\S]{0,200}?"videoId":"([a-zA-Z0-9_-]{11})"/g)) {
    if (!map.has(m[2])) map.set(m[2], m[1]);
  }
  return map;
};

const extractDurationMap = (html: string): Map<string, number> => {
  const map = new Map<string, number>();
  for (const m of html.matchAll(/"videoId":"([a-zA-Z0-9_-]{11})"[\s\S]{0,1200}?"lengthText":\{"simpleText":"([0-9:]+)"/g)) {
    if (!map.has(m[1])) map.set(m[1], parseDurationText(m[2]));
  }
  // Also try accessibility label format: "3 minutes, 45 seconds"
  for (const m of html.matchAll(/"videoId":"([a-zA-Z0-9_-]{11})"[\s\S]{0,1200}?"accessibilityData":\{"label":"([^"]*\d+ (?:minute|second)[^"]*)"/g)) {
    if (map.has(m[1])) continue;
    const label = m[2];
    const min = label.match(/(\d+) minute/)?.[1] ?? '0';
    const sec = label.match(/(\d+) second/)?.[1] ?? '0';
    map.set(m[1], Number(min) * 60 + Number(sec));
  }
  return map;
};

const extractChannelMap = (html: string): Map<string, string> => {
  const map = new Map<string, string>();
  // Channel name appears near videoId in JSON blob
  for (const m of html.matchAll(/"videoId":"([a-zA-Z0-9_-]{11})"[\s\S]{0,1500}?"ownerText":\{"runs":\[\{"text":"([^"]+)"/g)) {
    if (!map.has(m[1])) map.set(m[1], m[2]);
  }
  for (const m of html.matchAll(/"videoId":"([a-zA-Z0-9_-]{11})"[\s\S]{0,1500}?"longBylineText":\{"runs":\[\{"text":"([^"]+)"/g)) {
    if (!map.has(m[1])) map.set(m[1], m[2]);
  }
  return map;
};

// Configure production CORS
const allowedOrigins = process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN.split(',').map((o) => o.trim())
  : '*';

app.use(
  cors({
    origin: (
      origin: string | undefined,
      callback: (err: Error | null, allow?: boolean) => void
    ) => {
      if (!origin) return callback(null, true);
      if (
        allowedOrigins === '*' ||
        (Array.isArray(allowedOrigins) &&
          (allowedOrigins.includes('*') || allowedOrigins.includes(origin)))
      ) {
        return callback(null, true);
      }
      // Allow Render static site domains (*.onrender.com)
      if (/^https:\/\/[a-z0-9-]+\.onrender\.com$/i.test(origin)) {
        return callback(null, true);
      }
      // Allow local development
      if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
        return callback(null, true);
      }
      return callback(null, false);
    },
    credentials: allowedOrigins !== '*',
    methods: ['GET', 'POST', 'HEAD', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Range'],
    exposedHeaders: ['Content-Range', 'Accept-Ranges', 'Content-Length'],
  })
);
app.use(express.json());

// Memory storage for audio file transcription (25MB limit)
const upload = multer({
  limits: { fileSize: 25 * 1024 * 1024 },
  storage: multer.memoryStorage(),
});

// ─── Catalogue, Search & Discovery Routes ─────────────────────────────────────
app.get('/api/search', handleSearch);
app.get('/api/collection', handleCollection);
app.get('/api/recommendations', handleRecommendations);
app.get('/api/mood', handleMood);
app.get('/api/tempo', handleTempo);

// ─── Secure AI Whisper Audio Transcription ────────────────────────────────────
app.post(
  '/api/transcribe',
  (req: Request, res: Response, next: express.NextFunction) => {
    upload.single('file')(req, res, (err: any) => {
      if (err) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(413).json({
            error: 'Audio file exceeds 25MB limit. Please downsample or trim before transcribing.',
          });
        }
        return res.status(400).json({ error: err.message || 'Audio upload error.' });
      }
      next();
    });
  },
  handleTranscribe
);

// ─── Root Status & Welcome Page ──────────────────────────────────────────────
app.get('/', (req: Request, res: Response) => {
  if (req.accepts('html')) {
    res.type('html').send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Swar Audio Engine & API</title>
  <style>
    :root {
      --bg: #140d07;
      --card-bg: rgba(43, 27, 17, 0.85);
      --border: rgba(234, 88, 12, 0.3);
      --accent: #ea580c;
      --accent-hover: #f97316;
      --text: #FDFBF7;
      --muted: #d4cdc3;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", sans-serif;
      background: radial-gradient(circle at 50% 20%, #2b1b11 0%, #140d07 100%);
      color: var(--text);
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
    }
    .card {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 20px;
      padding: 36px;
      max-width: 560px;
      width: 100%;
      box-shadow: 0 20px 50px rgba(0,0,0,0.6);
      backdrop-filter: blur(12px);
    }
    .logo-row {
      display: flex;
      align-items: center;
      gap: 12px;
      margin-bottom: 16px;
    }
    .logo-icon {
      font-size: 30px;
    }
    h1 {
      font-size: 24px;
      font-weight: 700;
      letter-spacing: -0.02em;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      background: rgba(34, 197, 94, 0.15);
      border: 1px solid rgba(34, 197, 94, 0.4);
      color: #4ade80;
      font-size: 12px;
      font-weight: 600;
      padding: 4px 10px;
      border-radius: 9999px;
      margin-bottom: 16px;
    }
    .pulse-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #4ade80;
      box-shadow: 0 0 8px #4ade80;
    }
    p {
      color: var(--muted);
      line-height: 1.6;
      font-size: 15px;
      margin-bottom: 24px;
    }
    .cta-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      background: var(--accent);
      color: #fff;
      font-weight: 600;
      font-size: 15px;
      padding: 12px 24px;
      border-radius: 9999px;
      text-decoration: none;
      transition: all 0.2s ease;
      box-shadow: 0 4px 14px rgba(234, 88, 12, 0.35);
    }
    .cta-btn:hover {
      background: var(--accent-hover);
      transform: translateY(-1px);
    }
    .endpoints {
      margin-top: 28px;
      padding-top: 20px;
      border-top: 1px solid rgba(255,255,255,0.08);
    }
    .endpoints h3 {
      font-size: 12px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--muted);
      margin-bottom: 10px;
    }
    .endpoint-tag {
      display: inline-block;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      background: rgba(0,0,0,0.35);
      border: 1px solid rgba(255,255,255,0.06);
      padding: 4px 8px;
      border-radius: 6px;
      margin: 3px 4px 3px 0;
      color: #fed7aa;
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="logo-row">
      <img src="https://swar-xdx8.onrender.com/swar_mark_transparent.svg" width="40" height="40" alt="Swar" style="object-fit: contain; filter: drop-shadow(0 0 10px rgba(234, 88, 12, 0.5));" />
      <h1>Swar Audio & API Engine</h1>
    </div>
    <div class="badge">
      <span class="pulse-dot"></span>
      Backend Service Operational (v3.2.0)
    </div>
    <p>
      This is the dedicated REST API and streaming backend for <strong>Swar Music Player</strong>.
      To listen to music, view synchronized lyrics, or practice singing, open the Swar Web Player:
    </p>
    <a href="https://swar-xdx8.onrender.com" class="cta-btn">
      Open Swar Web Player &rarr;
    </a>
    <div class="endpoints">
      <h3>Active API Endpoints</h3>
      <span class="endpoint-tag">GET /api/health</span>
      <span class="endpoint-tag">GET /api/status</span>
      <span class="endpoint-tag">GET /api/music/search</span>
      <span class="endpoint-tag">GET /api/lyrics/structured</span>
      <span class="endpoint-tag">POST /api/transcribe</span>
      <span class="endpoint-tag">GET /api/stream</span>
    </div>
  </div>
</body>
</html>`);
    return;
  }
  res.json({
    status: 'online',
    app: 'Swar Music Player API',
    version: '3.2.0',
    frontend: 'https://swar-xdx8.onrender.com',
    health: '/api/health',
  });
});

// ─── Health Check ─────────────────────────────────────────────────────────────
app.get('/api/health', (req: Request, res: Response) => {
  res.json({
    status: 'Swar Backend Operational',
    version: '3.2.0',
    cache: { size: lyricsCache.size },
    lrclib: 'primary',
    rapidapi: !!process.env.RAPIDAPI_KEY,
    timestamp: new Date().toISOString(),
  });
});

// /api/status alias — used by prewarm() in the frontend
app.get('/api/status', (_req: Request, res: Response) => {
  res.json({ status: 'ok', app: 'Swar Music Player' });
});

// ─── Search (Genius API → AJAX → LRCLib) with seamless fallbacks ─────────────
app.get('/api/genius/search', async (req: Request, res: Response) => {
  const query = req.query.q as string;
  if (!query) return res.status(400).json({ error: 'Missing query parameter' });

  try {
    const results = await scraper.search(query);
    // Return results even if empty — frontend handles empty state gracefully
    res.json(results);
  } catch (error: any) {
    // Log but don't fail — return empty array for seamless UX
    console.log(`[SEARCH] Error: ${error.message}`);
    res.json([]);
  }
});

// ─── IMPROVED: Video Search ────────────────────────────────────────────────────
// Key improvements:
//   1. Hard gates: wrong title/duration → immediate reject (HARD_REJECT score)
//   2. Channel extraction: Topic/VEVO channels get substantial bonus
//   3. Early exit: if confidence > 0.82 after first few queries, stop searching
//   4. Duration enforcement: ±1s = +100pts, >25s = HARD_REJECT
app.get('/api/video/search', async (req: Request, res: Response) => {
  const artist = String(req.query.artist || '').trim();
  const title  = String(req.query.title  || '').trim();
  const desiredDuration = Number(req.query.duration || 0);
  const exclude = String(req.query.exclude || '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);

  if (!artist || !title) return res.status(400).json({ error: 'Missing artist or title' });

  const cacheKey = `${artist}::${title}::${desiredDuration || 0}::${exclude.join(',')}`;
  const cached = readCache(cacheKey);
  if (cached) return res.json(cached);

  const seen = new Set(exclude);
  const queries = videoQueriesFor(artist, title);

  type Candidate = {
    videoId: string;
    title: string;
    channel: string;
    duration: number;
    score: number;
    confidence: number;
    query: string;
  };

  const allCandidates: Candidate[] = [];
  // Track the global best so we can exit early
  let bestConfidenceSoFar = 0;

  try {
    for (let qi = 0; qi < queries.length; qi++) {
      const query = queries[qi];

      // ── Early exit: if we already have a very confident match, stop ──────
      // Tier-1 queries (Topic/VEVO) are first — if one of those returns a
      // great match quickly, no need to run 8 more queries.
      if (qi >= 3 && bestConfidenceSoFar >= 0.82) {
        console.log(`[VIDEO] Early exit at query ${qi} — confidence ${bestConfidenceSoFar.toFixed(2)}`);
        break;
      }
      // After tier-2 (6 queries), exit if reasonable confidence found
      if (qi >= 6 && bestConfidenceSoFar >= 0.65) {
        console.log(`[VIDEO] Early exit at query ${qi} — confidence ${bestConfidenceSoFar.toFixed(2)}`);
        break;
      }

      const searchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;
      let html = '';
      try {
        const page = await axios.get(searchUrl, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
            'Accept-Language': 'en-US,en;q=0.9',
          },
          timeout: 10000,
        });
        html = typeof page.data === 'string' ? page.data : '';
      } catch {
        continue;
      }

      const ids         = extractVideoIds(html);
      if (ids.length === 0) continue;

      const titleMap    = extractTitleMap(html);
      const durationMap = extractDurationMap(html);
      const channelMap  = extractChannelMap(html);

      const ranked: Candidate[] = ids
        .filter((id) => !seen.has(id))
        .map((id) => {
          const vTitle   = titleMap.get(id) || '';
          if (!vTitle) return null;
          const vChannel = channelMap.get(id) || '';
          const vDur     = durationMap.get(id) || 0;
          const sc       = scoreVideoCandidate(vTitle, vChannel, vDur, desiredDuration, artist, title);
          const conf     = sc === HARD_REJECT ? 0 : toVideoConfidence(sc, vTitle, vChannel, artist, title, vDur, desiredDuration);
          return { videoId: id, title: vTitle, channel: vChannel, duration: vDur, score: sc, confidence: conf, query };
        })
        .filter((c): c is Candidate => c !== null && c.score !== HARD_REJECT && c.confidence >= 0.18)
        .sort((a, b) => b.score - a.score)
        .slice(0, 5);

      allCandidates.push(...ranked);

      // Update best confidence for early-exit logic
      for (const c of ranked) {
        if (c.confidence > bestConfidenceSoFar) bestConfidenceSoFar = c.confidence;
      }

      console.log(`[VIDEO] Query "${query}" → ${ranked.length} valid candidates (best conf: ${bestConfidenceSoFar.toFixed(2)})`);
    }

    // ── Deduplicate: keep highest-scoring entry per videoId ────────────────
    const deduped = Array.from(
      allCandidates
        .sort((a, b) => b.score - a.score)
        .reduce((map, c) => {
          const existing = map.get(c.videoId);
          if (!existing || c.score > existing.score) map.set(c.videoId, c);
          return map;
        }, new Map<string, Candidate>())
        .values(),
    )
      .sort((a, b) => {
        if (b.confidence !== a.confidence) return b.confidence - a.confidence;
        return b.score - a.score;
      })
      .slice(0, 8);

    const best = deduped[0];

    if (best?.videoId) {
      const payload = {
        videoId:    best.videoId,
        source:     'youtube-search',
        query:      best.query,
        duration:   best.duration || null,
        title:      best.title,
        channel:    best.channel,
        confidence: best.confidence,
        candidates: deduped,
      };

      // Cache good results; cache short-lived if confidence is marginal
      if (best.confidence >= 0.50) {
        writeCache(cacheKey, payload);                     // 30 min
      } else if (best.confidence >= 0.30) {
        writeCache(cacheKey, payload, 1000 * 60 * 10);    // 10 min
      }

      console.log(`[VIDEO] Best match: "${best.title}" (ch: "${best.channel}", conf: ${best.confidence.toFixed(2)}, dur: ${best.duration}s)`);
      return res.json(payload);
    }

    // No valid candidates found
    const payload = { videoId: null, source: 'youtube-search', query: queries[0], confidence: 0, candidates: [] };
    writeCache(cacheKey, payload, 1000 * 60 * 5);
    return res.json(payload);

  } catch (error: any) {
    return res.status(500).json({ error: error.message || 'Video search failed' });
  }
});

// Helper to parse LRC timestamp strings into timed lines
function parseLrcToLines(lrc: string): Array<{ time: number; text: string }> {
  const lines: Array<{ time: number; text: string }> = [];
  const regex = /\[(\d{2}):(\d{2})(?:\.(\d{2,3}))?\](.*)/;
  for (const rawLine of lrc.split(/\r?\n/)) {
    const match = rawLine.match(regex);
    if (match) {
      const min = parseInt(match[1], 10);
      const sec = parseInt(match[2], 10);
      const ms = match[3] ? parseFloat(`0.${match[3]}`) : 0;
      const text = match[4]?.trim();
      if (text) {
        lines.push({ time: min * 60 + sec + ms, text });
      }
    }
  }
  return lines.sort((a, b) => a.time - b.time);
}

// ─── Structured Lyrics (Unified Multi-Provider + Scraper Fallback) ────────────
app.get('/api/lyrics/structured', async (req: Request, res: Response) => {
  const artist = String(req.query.artist || '').trim();
  const title  = String(req.query.title || req.query.track || '').trim();
  if (!artist || !title) return res.status(400).json({ error: 'Missing artist or title' });

  // 1. In-memory cache hit (only if valid lines present)
  const cached: any = lyricsCache.get(artist, title);
  if (cached && Array.isArray(cached.lines) && cached.lines.length > 0) {
    console.log(`[CACHE] HIT for "${artist} - ${title}"`);
    return res.json(cached);
  }

  // 2. Primary: Multi-provider lyrics engine (KuGou word sync, NetEase, LRCLib, YouTube captions)
  try {
    const apiPath = new URL('../../api/lyrics/structured.js', import.meta.url).href;
    const mod = await import(apiPath);
    const handler = mod.default || mod;

    let interceptedData: any = null;
    let interceptedStatus = 200;

    const fakeRes: any = {
      statusCode: 200,
      setHeader: () => {},
      status(code: number) {
        interceptedStatus = code;
        return this;
      },
      json(data: any) {
        interceptedData = data;
        return this;
      },
      end() {
        return this;
      },
    };

    await handler(req, fakeRes);

    if (interceptedData && Array.isArray(interceptedData.lines) && interceptedData.lines.length > 0) {
      lyricsCache.set(artist, title, interceptedData);
      console.log(`[LYRICS] Primary provider hit: ${interceptedData.source} (${interceptedData.sync}) - ${interceptedData.lines.length} lines`);
      return res.status(interceptedStatus).json(interceptedData);
    }
  } catch (err: any) {
    console.warn('[LYRICS] Primary multi-provider engine failed, falling back to scraper:', err.message);
  }

  // 3. Secondary Fallback: Multi-layer Genius / Musixmatch / Web Scraper
  try {
    const { lyrics } = await scraper.fetchLyrics(artist, title);
    if (lyrics) {
      let lines: Array<{ time?: number; text: string }> = [];
      let sync: 'word' | 'line' | 'plain' = 'plain';

      if (lyrics.syncedLrc) {
        const parsed = parseLrcToLines(lyrics.syncedLrc);
        if (parsed.length > 0) {
          lines = parsed;
          sync = 'line';
        }
      }

      if (!lines.length && lyrics.rawText) {
        lines = lyrics.rawText
          .split(/\r?\n/)
          .filter((l: string) => l.trim())
          .map((text: string) => ({ text }));
        sync = 'plain';
      }

      const formatted = {
        source: lyrics.source,
        sync,
        plainLyrics: lyrics.rawText,
        lines,
        sections: lyrics.sections,
      };

      if (lines.length > 0) {
        lyricsCache.set(artist, title, formatted as any);
        console.log(`[LYRICS] Scraper fallback hit: ${formatted.source} - ${formatted.lines.length} lines`);
      }
      return res.json(formatted);
    }
  } catch (err: any) {
    console.error('[LYRICS] Scraper fallback error:', err.message);
  }

  // 4. Return clean empty response if neither engine found lyrics
  return res.json({ source: null, sync: 'plain', lines: [] });
});

// ─── Legacy: Genius HTML Scraper (backward compat) ───────────────────────────
app.get('/api/genius/lyrics', async (req: Request, res: Response) => {
  const artist  = typeof req.query.artist === 'string' ? req.query.artist.trim() : '';
  const title   = typeof req.query.title === 'string' ? req.query.title.trim() : '';
  const songUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';

  if (artist && title) {
    try {
      const cached: any = lyricsCache.get(artist, title);
      if (cached) {
        const secs = Array.isArray(cached.sections) ? cached.sections : [];
        return res.json({
          lyrics: cached.rawText || (Array.isArray(cached.lines) ? cached.lines.map((l: any) => l.text).join('\n') : ''),
          sections: secs.map((s: any) => s?.label).filter(Boolean),
          structured: secs,
        });
      }
      const { lyrics } = await scraper.fetchLyrics(artist, title);
      if (lyrics) {
        lyricsCache.set(artist, title, lyrics);
        const secs = Array.isArray(lyrics.sections) ? lyrics.sections : [];
        return res.json({
          lyrics: lyrics.rawText,
          sections: secs.map((s: any) => s?.label).filter(Boolean),
          structured: secs,
        });
      }
      return res.status(404).json({ error: 'Lyrics not found' });
    } catch {
      return res.status(502).json({ error: 'Failed to fetch lyrics' });
    }
  }

  if (!songUrl) return res.status(400).json({ error: 'Missing url or artist+title parameters' });

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(songUrl);
  } catch {
    return res.status(400).json({ error: 'Invalid url parameter' });
  }
  if (
    parsedUrl.protocol !== 'https:' ||
    (parsedUrl.hostname !== 'genius.com' && !parsedUrl.hostname.endsWith('.genius.com'))
  ) {
    return res.status(400).json({ error: 'URL must be an HTTPS genius.com page' });
  }

  try {
    const axiosLib  = (await import('axios')).default;
    const cheerio   = await import('cheerio');
    const pageRes   = await axiosLib.get(parsedUrl.toString(), {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36' },
      timeout: 8000,
    });
    const $           = cheerio.load(pageRes.data);
    const extractText = (el: any): string => {
      let result = '';
      $(el).contents().each((_: number, node: any) => {
        if (node.type === 'tag' && node.name === 'br') result += '\n';
        else if (node.type === 'text') result += $(node).text();
        else if (node.type === 'tag') result += extractText(node);
      });
      return result;
    };

    let fullText = '';
    $('[class^="Lyrics__Container"]').each((_: number, el: any) => { fullText += extractText(el) + '\n'; });

    let plainLyrics = fullText
      .replace(/\r/g, '').replace(/\n{3,}/g, '\n\n')
      .replace(/&amp;/g, '&').replace(/&#x27;/g, "'").replace(/&quot;/g, '"')
      .trim();

    const firstHeaderIdx = plainLyrics.search(/^\[[A-Z][^\]]*\]/m);
    if (firstHeaderIdx > 0) plainLyrics = plainLyrics.substring(firstHeaderIdx).trim();

    const sections: string[] = [];
    for (const line of plainLyrics.split('\n')) {
      const m = line.trim().match(/^\[([^\]]+)\]$/);
      if (m) sections.push(m[1]);
    }

    const { parseSections } = await import('./scraper.js');
    const structured = parseSections(plainLyrics);
    res.json({ lyrics: plainLyrics, sections, structured });
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to scrape lyrics' });
  }
});

// ─── Audio Stream via yt-dlp ──────────────────────────────────────────────────
// Selects the best available audio format (Opus WebM ≈160 kbps or AAC M4A ≈256 kbps),
// fetches the raw CDN URL server-side, caches it for 5 h, then proxies the byte
// stream (with Range support for seeking) back to the browser.
//
// Requirements: `yt-dlp` must be installed and on $PATH.
// Graceful degradation: if yt-dlp is absent the endpoint returns 503 so the
// frontend can fall back to the YouTube IFrame player.

// Cache: videoId → { url, contentType, expiresAt }
const audioUrlCache = new Map<string, { url: string; contentType: string; expiresAt: number }>();

// Probe yt-dlp availability once, then cache the result
let ytDlpAvailable: boolean | null = null;
async function checkYtDlp(): Promise<boolean> {
  if (ytDlpAvailable !== null) return ytDlpAvailable;
  try {
    await execAsync('yt-dlp --version', { timeout: 5000 });
    ytDlpAvailable = true;
    console.log('[AUDIO] yt-dlp detected ✓');
  } catch {
    ytDlpAvailable = false;
    console.log('[AUDIO] yt-dlp not found — /api/stream will return 503');
  }
  return ytDlpAvailable;
}

// Resolve the best direct audio URL for a YouTube video ID.
// Format priority: m4a (AAC 256 kbps from YT Music / VEVO) → webm (Opus ~160 kbps) → any best audio
async function resolveAudioUrl(videoId: string): Promise<{ url: string; contentType: string } | null> {
  const cached = audioUrlCache.get(videoId);
  if (cached && cached.expiresAt > Date.now()) return { url: cached.url, contentType: cached.contentType };

  const formatSelector = 'bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio';
  try {
    const { stdout } = await execAsync(
      `yt-dlp -f "${formatSelector}" --get-url "https://www.youtube.com/watch?v=${videoId}"`,
      { timeout: 25000 },
    );
    const url = stdout.trim().split('\n')[0];
    if (!url?.startsWith('http')) return null;

    // Detect format from URL query params (mime=audio%2Fmp4 → m4a, mime=audio%2Fwebm → webm)
    const lowerUrl = url.toLowerCase();
    const contentType =
      lowerUrl.includes('mime=audio%2fmp4') || lowerUrl.includes('.m4a')
        ? 'audio/mp4'
        : 'audio/webm';

    // Cache for 5 hours (YouTube CDN URLs expire after ~6 h)
    audioUrlCache.delete(videoId);
    if (audioUrlCache.size >= 200) {
      const oldest = audioUrlCache.keys().next().value;
      if (oldest !== undefined) audioUrlCache.delete(oldest);
    }
    audioUrlCache.set(videoId, { url, contentType, expiresAt: Date.now() + 5 * 60 * 60 * 1000 });
    console.log(`[AUDIO] Resolved ${videoId} → ${contentType}`);
    return { url, contentType };
  } catch (err: any) {
    console.log(`[AUDIO] yt-dlp resolve failed for ${videoId}: ${err.message}`);
    return null;
  }
}

app.get('/api/stream', async (req: Request, res: Response) => {
  const videoId = req.query.v as string;

  // Validate videoId
  if (!videoId || !/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
    return res.status(400).json({ error: 'Invalid or missing video ID' });
  }

  if (!(await checkYtDlp())) {
    return res.status(503).json({ error: 'yt-dlp not available — install it to enable high-quality streaming' });
  }

  const audioInfo = await resolveAudioUrl(videoId);
  if (!audioInfo) {
    // Clear stale cache entry if present
    audioUrlCache.delete(videoId);
    return res.status(502).json({ error: 'Failed to resolve audio URL' });
  }

  // Forward Range header so the browser can seek (partial content)
  const upstreamHeaders: Record<string, string> = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    'Accept': '*/*',
  };
  if (req.headers.range) upstreamHeaders['Range'] = req.headers.range;

  try {
    const upstream = await axios.get(audioInfo.url, {
      responseType: 'stream',
      headers: upstreamHeaders,
      validateStatus: () => true, // forward non-200 status codes too
      timeout: 15000,
    });

    if (upstream.status >= 400) {
      audioUrlCache.delete(videoId);
    }

    // Copy status + relevant headers
    res.status(upstream.status);
    res.setHeader('Content-Type', String(upstream.headers['content-type'] || audioInfo.contentType));
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'no-store'); // don't let Express cache partial responses
    if (upstream.headers['content-length']) res.setHeader('Content-Length', String(upstream.headers['content-length']));
    if (upstream.headers['content-range']) res.setHeader('Content-Range', upstream.headers['content-range']);

    // Pipe stream; abort upstream if client disconnects or stream errors
    upstream.data.on('error', () => {
      audioUrlCache.delete(videoId);
      if (!res.headersSent) res.status(502).end();
      else res.end();
    });
    upstream.data.pipe(res);
    req.on('close', () => {
      try { upstream.data.destroy(); } catch { /* ignore */ }
    });
  } catch (err: any) {
    // URL may have expired — evict cache so next request re-resolves
    audioUrlCache.delete(videoId);
    if (!res.headersSent) res.status(502).json({ error: 'Stream proxy failed' });
  }
});

// ─── Audio URL check (HEAD endpoint for capability detection) ─────────────────
// The frontend calls this once after resolving a videoId to decide whether to
// use native <audio> streaming or fall back to the YouTube IFrame.
app.head('/api/stream', async (req: Request, res: Response) => {
  const videoId = req.query.v as string;
  if (!videoId || !/^[a-zA-Z0-9_-]{11}$/.test(videoId)) return res.status(400).end();
  const available = await checkYtDlp();
  res.status(available ? 200 : 503).end();
});

import http from 'http';

const server = http.createServer(app);
const portNum = Number(PORT) || 3001;
server.listen(portNum, '0.0.0.0', () => {
  console.log(`[SWAR] Backend v3.2 running on http://0.0.0.0:${portNum}`);
  console.log(`[SWAR] Video matching: Strict title+duration gates | Topic/VEVO priority | Early-exit enabled`);
  if (process.env.RAPIDAPI_KEY) {
    console.log(`[SWAR] RapidAPI Key: ✓ detected`);
  } else {
    console.log(`[SWAR] RapidAPI Key: ✗ missing`);
  }
  if (process.env.GENIUS_ACCESS_TOKEN) {
    console.log(`[SWAR] Genius API Token: ✓ detected`);
  } else {
    console.log(`[SWAR] Genius API Token: ✗ missing`);
  }
});