// The Studio Tool: writes YouTube upload text (titles, description, hashtags)
// for AI songs and short films. Zero dependencies, Node 18+.
const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

// ---- tiny .env loader (no dotenv needed) ----
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch { /* no .env, fine */ }

const PORT = Number(process.env.PORT) || 3000;
const API_KEY = process.env.GEMINI_API_KEY || '';
const DEFAULT_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
// Models the UI may pick from. Override with GEMINI_MODELS=a,b,c
const MODELS = [...new Set([DEFAULT_MODEL, ...(process.env.GEMINI_MODELS ||
  'gemini-3.5-flash,gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-3.6-flash,gemini-3.7-flash,gemini-3.8-flash').split(',').map(m => m.trim()).filter(Boolean)])];
const DISCORD = process.env.DISCORD_WEBHOOK_URL || '';
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const PUBLIC_DIR = path.join(__dirname, 'public');

const LIMITS = { topic: 500, mood: 100, language: 40, url: 200 };
const TYPES = ['song', 'short film'];
const TONES = ['cinematic', 'hype', 'emotional', 'chill'];
const RATE = { windowMs: 60_000, max: 10 };

// ---- helpers ----
const send = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
};
class HttpError extends Error { constructor(status, msg, retryable = false) { super(msg); this.status = status; this.retryable = retryable; } }

const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter(t => now - t < RATE.windowMs);
  recent.push(now);
  hits.set(ip, recent);
  return recent.length > RATE.max;
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, ts] of hits) if (!ts.some(t => now - t < RATE.windowMs)) hits.delete(ip);
}, 60_000).unref();

function clientIp(req) {
  if (TRUST_PROXY) {
    const xf = req.headers['x-forwarded-for'];
    if (xf) return String(xf).split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

function readJson(req, maxBytes = 8 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > maxBytes) { reject(new HttpError(413, 'Request too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { reject(new HttpError(400, 'Body must be valid JSON')); }
    });
    req.on('error', reject);
  });
}

// ---- input validation ----
function clean(v, max, label, required = false) {
  if (v == null || v === '') {
    if (required) throw new HttpError(400, `${label} is required`);
    return '';
  }
  if (typeof v !== 'string') throw new HttpError(400, `${label} must be text`);
  const s = v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (required && !s) throw new HttpError(400, `${label} is required`);
  if (s.length > max) throw new HttpError(400, `${label} is too long (max ${max} characters)`);
  return s;
}

function validateInput(b) {
  const type = clean(b.type, 20, 'Type', true).toLowerCase();
  if (!TYPES.includes(type)) throw new HttpError(400, 'Type must be "song" or "short film"');
  const tone = clean(b.tone, 20, 'Tone').toLowerCase();
  if (tone && !TONES.includes(tone)) throw new HttpError(400, `Tone must be one of: ${TONES.join(', ')}`);
  const model = clean(b.model, 60, 'Model') || DEFAULT_MODEL;
  if (!MODELS.includes(model)) throw new HttpError(400, 'Unknown model');
  return {
    topic: clean(b.topic, LIMITS.topic, 'Topic', true),
    type,
    mood: clean(b.mood, LIMITS.mood, 'Mood'),
    tone,
    language: clean(b.language, LIMITS.language, 'Language') || 'English',
    url: clean(b.url, LIMITS.url, 'YouTube link'),
    model,
  };
}

// ---- YouTube oEmbed (host allowlist) ----
const YT_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be']);
async function youtubeContext(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new HttpError(400, 'That YouTube link is not a valid URL'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new HttpError(400, 'Link must be http(s)');
  if (!YT_HOSTS.has(u.hostname.toLowerCase())) throw new HttpError(400, 'Only youtube.com and youtu.be links are allowed');
  const api = 'https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent(u.href);
  try {
    const r = await fetch(api, { signal: AbortSignal.timeout(6000) });
    if (!r.ok) throw new Error('bad status');
    const d = await r.json();
    return { title: String(d.title || '').slice(0, 200), author: String(d.author_name || '').slice(0, 100) };
  } catch {
    throw new HttpError(422, 'Could not read that YouTube video (is it public?)');
  }
}

// ---- prompt + Gemini ----
const SYSTEM = `You are a YouTube growth copywriter for an AI film and music studio.
You write the upload text a creator pastes into YouTube when publishing an AI-made song or short film.
You do NOT find or create videos. Never claim facts about the video that the brief does not give you.
Return ONLY JSON matching the schema. No markdown, no commentary.`;

function buildPrompt(i, ctx) {
  return [
    `Format: ${i.type}`,
    `Topic: ${i.topic}`,
    i.mood && `Mood: ${i.mood}`,
    i.tone && `Tone: ${i.tone}`,
    `Write everything in: ${i.language} (hashtags may stay in English if that is how people search them)`,
    ctx && `Reference video for context only (do not copy its title): "${ctx.title}" by ${ctx.author}`,
    '',
    'Produce:',
    '- titles: exactly 5 YouTube titles, each 100 characters or fewer, SEO-friendly, each in a clearly different style (curiosity, keyword-first, emotional, bold claim, short and punchy). Put the main keyword near the start.',
    '- description: the first 2 lines are a strong hook (that is all that shows before "Show more"), then a short body, then a credits placeholder like "Credits: [Creator] | Music: [Artist] | Tools: [AI tools used]", then a subscribe line. Plain text. Separate the hook, body, credits and subscribe line with blank lines (use two newlines between them).',
    `Rules: this is a ${i.type}, so never call it anything else (a song is not a film, a film is not a song). Do not invent URLs, channel names, links, stats or release dates. Leave credits as placeholders. Titles must be specific to the topic, not generic.`,
    '- hashtags: 10 to 15, each starting with #, no spaces inside, mix of broad and niche.',
  ].filter(x => x !== undefined && x !== false && x !== '').join('\n');
}

const SCHEMA = {
  type: 'OBJECT',
  properties: {
    titles: { type: 'ARRAY', items: { type: 'STRING' } },
    description: { type: 'STRING' },
    hashtags: { type: 'ARRAY', items: { type: 'STRING' } },
  },
  required: ['titles', 'description', 'hashtags'],
};

// Strip code fences / stray text, then parse.
function parseModelJson(text) {
  let t = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { return JSON.parse(t); } catch { /* try to slice the outermost object */ }
  const a = t.indexOf('{'), z = t.lastIndexOf('}');
  if (a >= 0 && z > a) return JSON.parse(t.slice(a, z + 1));
  throw new Error('no JSON found');
}

// Check the shape and tidy it up. Throws if unusable.
function normalize(o) {
  if (!o || typeof o !== 'object') throw new Error('not an object');
  const titles = (Array.isArray(o.titles) ? o.titles : [])
    .filter(t => typeof t === 'string' && t.trim())
    .map(t => t.trim().replace(/^["']|["']$/g, ''))
    .map(t => (t.length > 100 ? t.slice(0, 99).trimEnd() + '…' : t));
  const description = typeof o.description === 'string' ? o.description.trim() : '';
  const seen = new Set();
  const hashtags = (Array.isArray(o.hashtags) ? o.hashtags : [])
    .filter(h => typeof h === 'string')
    .map(h => '#' + h.trim().replace(/^#+/, '').replace(/[\s#]+/g, ''))
    .filter(h => h.length > 1 && h.length <= 60 && !seen.has(h.toLowerCase()) && seen.add(h.toLowerCase()))
    .slice(0, 15);
  if (titles.length < 5) throw new Error('need 5 titles');
  if (!description) throw new Error('missing description');
  if (hashtags.length < 10) throw new Error('need at least 10 hashtags');
  return { titles: titles.slice(0, 5), description, hashtags };
}

async function callGemini(prompt, model) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': API_KEY },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM }] },
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json', responseSchema: SCHEMA, temperature: 0.9 },
    }),
    signal: AbortSignal.timeout(45_000),
  });
  if (!r.ok) {
    const body = await r.text().catch(() => '');
    console.error('Gemini error', model, r.status, body.slice(0, 300));
    if (r.status === 429 || r.status === 503) throw new HttpError(503, 'The AI is busy right now. Try again in a moment.', true);
    if (r.status === 404) throw new HttpError(502, `Model "${model}" is not available for this key.`, true);
    if (r.status === 400 || r.status === 403) throw new HttpError(502, 'The AI rejected the request. Check GEMINI_API_KEY and GEMINI_MODEL on the server.');
    throw new HttpError(502, 'The AI service had a problem. Try again.');
  }
  const d = await r.json();
  const text = (d.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
  if (!text) throw new Error('empty response');
  return text;
}

async function generate(input, ctx) {
  const prompt = buildPrompt(input, ctx);
  // Try the chosen model first; if it is busy or missing, fall back to the others.
  const order = [input.model, ...MODELS.filter(m => m !== input.model)];
  let lastErr;
  for (const model of order) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try { return { ...normalize(parseModelJson(await callGemini(prompt, model))), model }; }
      catch (e) {
        lastErr = e;
        if (e instanceof HttpError) { if (e.retryable) break; throw e; }
        console.warn(`bad output from ${model}, retrying:`, e.message);
      }
    }
  }
  if (lastErr instanceof HttpError) throw lastErr;
  console.error('giving up:', lastErr?.message);
  throw new HttpError(502, 'The AI returned something unusable. Hit regenerate.');
}

// ---- mock mode ----
function mockOutput(i, ctx) {
  const topic = i.topic.replace(/\s+/g, ' ').slice(0, 60);
  const T = topic.charAt(0).toUpperCase() + topic.slice(1);
  const film = i.type === 'short film';
  const noun = film ? 'AI Short Film' : 'AI Song';
  const tag = s => '#' + s.replace(/[^\p{L}\p{N}]+/gu, '');
  const words = topic.split(' ').filter(w => w.length > 3).slice(0, 3).map(tag);
  const mood = i.tone || i.mood || (film ? 'cinematic' : 'emotional');
  return {
    titles: [
      `${T} | ${noun} (Official ${film ? 'Short Film' : 'Music Video'})`,
      `${T} - ${mood.charAt(0).toUpperCase() + mood.slice(1)} ${noun} Made Entirely With AI`,
      `I Asked AI To Make ${film ? 'a Film' : 'a Song'} About "${topic}" and This Happened`,
      `${T} (${film ? 'Full AI Short Film' : 'Lyrics + AI Visuals'}) 2026`,
      `This ${noun} About ${topic} Hits Different`,
    ].map(t => (t.length > 100 ? t.slice(0, 99) + '…' : t)),
    description:
      `${T}: ${film ? 'a short film' : 'a song'} dreamed up with AI, ${mood} from the first second.\n` +
      `Watch to the end. ${ctx ? `Inspired by "${ctx.title}". ` : ''}The last moment is the one people replay.\n\n` +
      `${film ? 'Every frame, voice and score cue was shaped with AI tools and a lot of human direction.' : 'The vocals, instruments and visuals were all shaped with AI tools and a lot of human taste.'} ` +
      `Tell us in the comments which part got you.\n\n` +
      `Credits: [Creator] | ${film ? 'Director' : 'Producer'}: [Name] | Music: [Artist] | Tools: [AI tools used]\n\n` +
      `Subscribe for a new AI ${film ? 'film' : 'song'} every week and turn on notifications so you don't miss the next one.`,
    hashtags: [...new Set([
      ...words, tag(noun), '#AIMusic', '#AIFilm', '#AIGenerated', '#AIArt', '#GenerativeAI',
      film ? '#ShortFilm' : '#NewMusic', film ? '#IndieFilm' : '#Songwriting', tag(mood), '#Shorts', '#Cinematic', '#TheMoonDevs',
    ])].slice(0, 15),
  };
}

// ---- Discord ----
// Only text this server generated can be posted, once each, so the public
// endpoint can't be used to send arbitrary messages through the webhook.
const issued = new Map();           // hash -> { exp, used }
const ISSUE_TTL = 30 * 60_000;
const digest = r => crypto.createHash('sha256').update(JSON.stringify([r.titles, r.description, r.hashtags])).digest('hex');
function remember(r) {
  const now = Date.now();
  for (const [h, v] of issued) if (v.exp < now) issued.delete(h);
  if (issued.size >= 2000) issued.delete(issued.keys().next().value);
  issued.set(digest(r), { exp: now + ISSUE_TTL, used: false });
}
const discordHits = new Map();
function discordLimited(ip) {
  const now = Date.now();
  const recent = (discordHits.get(ip) || []).filter(t => now - t < 3_600_000);
  if (recent.length >= 5) { discordHits.set(ip, recent); return true; }
  recent.push(now); discordHits.set(ip, recent); return false;
}

async function postDiscord(b, ip) {
  if (!DISCORD) throw new HttpError(404, 'Discord is not configured');
  const rec = issued.get(digest({ titles: b.titles, description: b.description, hashtags: b.hashtags }));
  if (!rec || rec.exp < Date.now()) throw new HttpError(400, 'This result has expired. Generate it again, then post.');
  if (rec.used) throw new HttpError(409, 'Already posted to Discord.');
  if (discordLimited(ip)) throw new HttpError(429, 'Discord post limit reached (5 per hour).');
  const titles = Array.isArray(b.titles) ? b.titles.slice(0, 5).map(t => String(t).slice(0, 100)) : [];
  if (!titles.length) throw new HttpError(400, 'Nothing to post');
  const desc = String(b.description || '').slice(0, 1500);
  const tags = Array.isArray(b.hashtags) ? b.hashtags.slice(0, 15).map(t => String(t).slice(0, 60)).join(' ') : '';
  const content = `**New upload text**\n${titles.map((t, n) => `${n + 1}. ${t}`).join('\n')}\n\n${desc}\n\n${tags}`.slice(0, 1900);
  const r = await fetch(DISCORD, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw new HttpError(502, 'Discord rejected the post');
  rec.used = true;
}

// ---- static files ----
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
function serveStatic(req, res) {
  const p = new URL(req.url, 'http://x').pathname;
  const rel = p === '/' ? 'index.html' : decodeURIComponent(p).replace(/^\/+/, '');
  const file = path.join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 403, { error: 'Forbidden' });
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, { error: 'Not found' });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff' });
    res.end(data);
  });
}

// ---- router ----
const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://x').pathname;
  try {
    if (pathname === '/api/config' && req.method === 'GET') {
      return send(res, 200, { demo: !API_KEY, discord: !!DISCORD, titleLimit: 100, limits: LIMITS, models: MODELS, defaultModel: DEFAULT_MODEL });
    }
    if (pathname === '/api/generate' || pathname === '/api/discord') {
      if (req.method !== 'POST') throw new HttpError(405, 'Use POST');
      if (rateLimited(clientIp(req))) {
        res.setHeader('Retry-After', '60');
        throw new HttpError(429, 'Slow down a little. Try again in a minute.');
      }
      const body = await readJson(req, pathname === '/api/discord' ? 16 * 1024 : 8 * 1024);
      if (pathname === '/api/discord') { await postDiscord(body, clientIp(req)); return send(res, 200, { ok: true }); }
      const input = validateInput(body);
      const ctx = input.url ? await youtubeContext(input.url) : null;
      const result = API_KEY ? await generate(input, ctx) : mockOutput(input, ctx);
      remember(result);
      return send(res, 200, { ...result, demo: !API_KEY, context: ctx });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    serveStatic(req, res);
  } catch (e) {
    if (!(e instanceof HttpError)) console.error(e);
    send(res, e.status || 500, { error: e instanceof HttpError ? e.message : 'Something went wrong on our side.' });
  }
});

server.listen(PORT, () => console.log(`Studio Tool on http://localhost:${PORT}  [${API_KEY ? 'Gemini: ' + MODELS.join(', ') : 'DEMO MODE'}]`));
