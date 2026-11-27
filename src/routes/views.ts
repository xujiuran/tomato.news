import { Hono, type Context } from 'hono';
import fs from 'node:fs';
import path from 'node:path';

export const viewsRouter = new Hono();

const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
const VIEWS_FILE = path.join(DATA_DIR, 'views.json');
const VIEWS_TMP_FILE = path.join(DATA_DIR, 'views.json.tmp');

const SLUG_REGEX = /^[a-zA-Z0-9_-]{1,120}$/;
const BOT_UA_REGEX =
  /bot|spider|crawl|slurp|mediapartners|bingpreview|bytespider|gptbot|claudebot|anthropic-ai|petalbot|semrush|ahrefs|mj12bot|dotbot|yandex|baiduspider|sogou|360spider|headlesschrome|lighthouse|wget|curl|python-requests|python-urllib|go-http-client|axios|node-fetch|undici|java\//i;

// Deduplicate repeat POST hits per (IP + slug) within 10 minutes
const IP_COOLDOWN_MS = 10 * 60 * 1000;
const MAX_RECENT_HITS = 5000;
const recentHits = new Map<string, number>();

// In-memory cache for real visitor view counts
let viewsCache: Record<string, number> = {};
let isDirty = false;
let saveTimer: NodeJS.Timeout | null = null;

function loadViewsFromDisk() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    if (fs.existsSync(VIEWS_FILE)) {
      const raw = fs.readFileSync(VIEWS_FILE, 'utf-8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          if (SLUG_REGEX.test(k) && typeof v === 'number' && Number.isFinite(v) && v >= 0) {
            viewsCache[k] = Math.floor(v);
          }
        }
      }
    } else {
      saveViewsToDiskImmediately();
    }
  } catch (err) {
    console.error('[Views] Failed to load views from disk:', err);
  }
}

export function saveViewsToDiskImmediately() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(VIEWS_TMP_FILE, JSON.stringify(viewsCache, null, 2), 'utf-8');
    fs.renameSync(VIEWS_TMP_FILE, VIEWS_FILE);
    isDirty = false;
  } catch (err) {
    console.error('[Views] Failed to save views to disk:', err);
  }
}

export function flushViewsToDisk() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (isDirty) {
    saveViewsToDiskImmediately();
  }
}

function scheduleSave() {
  isDirty = true;
  if (!saveTimer) {
    saveTimer = setTimeout(() => {
      saveTimer = null;
      if (isDirty) {
        saveViewsToDiskImmediately();
      }
    }, 1500);
  }
}

function getClientIp(c: Context): string {
  const cfIp = c.req.header('cf-connecting-ip');
  if (cfIp) return cfIp.trim();
  const xff = c.req.header('x-forwarded-for');
  if (xff) return xff.split(',')[0].trim();
  const realIp = c.req.header('x-real-ip');
  if (realIp) return realIp.trim();
  return 'unknown';
}

function shouldCountHit(c: Context, slug: string): boolean {
  const ua = c.req.header('user-agent') || '';
  if (!ua || BOT_UA_REGEX.test(ua)) {
    return false;
  }

  const now = Date.now();
  const ip = getClientIp(c);
  if (ip === 'unknown') return true;

  const key = `${ip}:${slug}`;
  const lastSeen = recentHits.get(key);
  if (lastSeen && now - lastSeen < IP_COOLDOWN_MS) {
    return false;
  }

  if (recentHits.size >= MAX_RECENT_HITS) {
    for (const [k, ts] of recentHits) {
      if (now - ts >= IP_COOLDOWN_MS) recentHits.delete(k);
    }
    if (recentHits.size >= MAX_RECENT_HITS) {
      const oldestKey = recentHits.keys().next().value;
      if (oldestKey) recentHits.delete(oldestKey);
    }
  }

  recentHits.set(key, now);
  return true;
}

// Load on startup
loadViewsFromDisk();

// 1. GET /api/views - Batch retrieve all article view counts
viewsRouter.get('/', (c) => {
  c.header('Cache-Control', 'no-store');
  return c.json({
    code: 200,
    status: 'success',
    data: viewsCache,
    updatedAt: new Date().toISOString(),
  });
});

// 2. GET /api/views/:slug - Get single article view count
viewsRouter.get('/:slug', (c) => {
  const slug = c.req.param('slug');
  if (!slug || !SLUG_REGEX.test(slug)) {
    return c.json({ code: 400, message: 'Invalid slug parameter' }, 400);
  }

  c.header('Cache-Control', 'no-store');
  const views = viewsCache[slug] || 0;
  return c.json({
    code: 200,
    status: 'success',
    data: {
      slug,
      views,
    },
  });
});

// 3. POST /api/views/:slug - Increment real view count for article
viewsRouter.post('/:slug', (c) => {
  const slug = c.req.param('slug');
  if (!slug || !SLUG_REGEX.test(slug)) {
    return c.json({ code: 400, message: 'Invalid slug parameter' }, 400);
  }

  c.header('Cache-Control', 'no-store');
  const current = viewsCache[slug] || 0;
  const counted = shouldCountHit(c, slug);

  if (!counted) {
    return c.json({
      code: 200,
      status: 'success',
      data: {
        slug,
        views: current,
        counted: false,
      },
    });
  }

  const next = current + 1;
  viewsCache[slug] = next;
  scheduleSave();

  return c.json({
    code: 200,
    status: 'success',
    data: {
      slug,
      views: next,
      counted: true,
    },
  });
});
