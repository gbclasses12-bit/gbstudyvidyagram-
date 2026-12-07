import 'dotenv/config';
import express, {type NextFunction, type Request, type Response} from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {Readable} from 'node:stream';

const PORT = Number(process.env.PORT) || 3000;

// Hardcoded upstream allowlist — prevents open proxy / SSRF
const PORTAL_ORIGIN = 'https://bat.unuverse.workers.dev';
const VG_ORIGIN = 'https://bat.vidya1.workers.dev';
const VG_API_ORIGIN = 'https://batvidyagram.lovable.app';
const VG_DIRECT_API = 'https://backend.vidyagramar.com/api';
const VG_ROTATION_ORIGINS = [
  'https://bat.vidya1.workers.dev',
  'https://bat.unuverse.workers.dev',
  'https://batvidyagram.lovable.app',
];
const ICON_SOURCE_URL = 'https://i.ibb.co/Q3g9fGSt/1791541921524.png';
const BRAND_NAME = 'GB STUDY';
const ICON_PATH = '/gb-study-icon.png';

const CACHE_DIR = path.resolve(process.cwd(), '.cache');
const CACHE_FILE = path.join(CACHE_DIR, 'gb-study-cache.json');
const MAX_CACHE_ENTRIES = 15000;
const VG_COOKIE_NAME = 'gb_vg_sid';

const STRIPPED_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-encoding',
  'content-length',
  'x-frame-options',
  'content-security-policy',
  'content-security-policy-report-only',
  'cross-origin-embedder-policy',
  'cross-origin-opener-policy',
  'cross-origin-resource-policy',
]);

interface CachedIcon {
  buffer: Buffer;
  contentType: string;
  fetchedAt: number;
}

interface CacheEntry {
  status: number;
  contentType: string;
  body: string;
  storedAt: number;
  softTtlMs: number;
  expiresAt?: number;
}

let iconCache: CachedIcon | null = null;
let iconFetchInFlight: Promise<CachedIcon> | null = null;

const apiCache = new Map<string, CacheEntry>();
const inFlightRequests = new Map<string, Promise<CacheEntry | null>>();
let cacheFlushTimer: ReturnType<typeof setTimeout> | null = null;

// Circuit breaker per upstream origin when rate-limited / down
const upstreamCooldownUntil = new Map<string, number>();

interface VgSession {
  token: string;
  userId: string;
  name: string;
  createdAt: number;
}

const vgSessions = new Map<string, VgSession>();

function parseCookie(req: Request, name: string): string {
  const raw = req.headers.cookie;
  if (!raw) return '';
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return part.slice(idx + 1).trim();
      }
    }
  }
  return '';
}

function getVgSession(req: Request): VgSession | null {
  const sid = parseCookie(req, VG_COOKIE_NAME);
  if (!sid) return null;
  const sess = vgSessions.get(sid);
  if (!sess) return null;
  if (Date.now() - sess.createdAt > 7 * 24 * 60 * 60 * 1000) {
    vgSessions.delete(sid);
    return null;
  }
  return sess;
}

function getVgTokenForReq(req: Request): string {
  const headerTok = typeof req.headers['x-vg-token'] === 'string' ? req.headers['x-vg-token'].trim() : '';
  if (headerTok) return headerTok;
  return getVgSession(req)?.token || '';
}

function setVgSessionCookie(res: Response, sid: string): void {
  res.setHeader(
    'Set-Cookie',
    `${VG_COOKIE_NAME}=${encodeURIComponent(sid)}; Path=/; Max-Age=${7 * 24 * 60 * 60}; HttpOnly; Secure; SameSite=None; Partitioned`
  );
}

function clearVgSessionCookie(res: Response): void {
  res.setHeader(
    'Set-Cookie',
    `${VG_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=None; Partitioned`
  );
}

function isSafeSameOriginMutation(req: Request): boolean {
  if (req.headers['x-requested-with'] === 'XMLHttpRequest') return true;
  const origin = req.get('origin');
  const host = (req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
  if (!origin || !host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function loadDiskCache(): void {
  try {
    if (!fs.existsSync(CACHE_FILE)) return;
    const raw = fs.readFileSync(CACHE_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, CacheEntry>;
    if (!parsed || typeof parsed !== 'object') return;
    for (const [k, v] of Object.entries(parsed)) {
      if (v && typeof v.body === 'string' && typeof v.storedAt === 'number') {
        apiCache.set(k, v);
      }
    }
  } catch {
    // ignore corrupt cache file
  }
}

function scheduleDiskFlush(): void {
  if (cacheFlushTimer) return;
  cacheFlushTimer = setTimeout(() => {
    cacheFlushTimer = null;
    try {
      fs.mkdirSync(CACHE_DIR, {recursive: true});
      // Trim oldest entries if over limit
      if (apiCache.size > MAX_CACHE_ENTRIES) {
        const sorted = [...apiCache.entries()].sort((a, b) => a[1].storedAt - b[1].storedAt);
        const removeCount = apiCache.size - MAX_CACHE_ENTRIES;
        for (let i = 0; i < removeCount; i += 1) {
          apiCache.delete(sorted[i][0]);
        }
      }
      const obj: Record<string, CacheEntry> = {};
      for (const [k, v] of apiCache.entries()) {
        // Persist non-ephemeral catalog/hierarchy data (skip short-lived auth tokens)
        if (!k.startsWith('auth:')) {
          obj[k] = v;
        }
      }
      fs.writeFileSync(CACHE_FILE, JSON.stringify(obj), 'utf8');
    } catch {
      // non-fatal
    }
  }, 1200);
}

loadDiskCache();

async function getBrandIcon(): Promise<CachedIcon> {
  const now = Date.now();
  if (iconCache && now - iconCache.fetchedAt < 24 * 60 * 60 * 1000) {
    return iconCache;
  }
  if (iconFetchInFlight) {
    return iconFetchInFlight;
  }
  iconFetchInFlight = (async () => {
    const res = await fetch(ICON_SOURCE_URL, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; GBStudyProxy/1.0)',
        Accept: 'image/png,image/*;q=0.8',
      },
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch brand icon: ${res.status}`);
    }
    const arrayBuffer = await res.arrayBuffer();
    const cached: CachedIcon = {
      buffer: Buffer.from(arrayBuffer),
      contentType: res.headers.get('content-type') || 'image/png',
      fetchedAt: Date.now(),
    };
    iconCache = cached;
    return cached;
  })().finally(() => {
    iconFetchInFlight = null;
  });
  return iconFetchInFlight;
}

function buildSafeUpstreamUrl(baseOrigin: string, rawPathAndQuery: string): URL {
  const normalizedPath = rawPathAndQuery.startsWith('/') ? rawPathAndQuery : `/${rawPathAndQuery}`;
  const target = new URL(normalizedPath, baseOrigin);
  if (target.origin !== baseOrigin) {
    throw new Error('Disallowed upstream origin');
  }
  return target;
}

function isDisallowedHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) {
    return true;
  }
  const ipVer = net.isIP(h);
  if (ipVer === 4) {
    const parts = h.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  } else if (ipVer === 6) {
    if (h.startsWith('::ffff:')) {
      const mapped = h.slice('::ffff:'.length);
      if (net.isIP(mapped) === 4) {
        return isDisallowedHost(mapped);
      }
      return true;
    }
    if (
      h === '::1' ||
      h === '::' ||
      h.startsWith('fe80:') ||
      h.startsWith('fc') ||
      h.startsWith('fd') ||
      h.startsWith('ff')
    ) {
      return true;
    }
  }
  return false;
}

function parseSafeExternalUrl(raw: string): URL {
  const parsed = new URL(raw);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Disallowed URL scheme');
  }
  if (isDisallowedHost(parsed.hostname)) {
    throw new Error('Disallowed internal host');
  }
  return parsed;
}

function decodeMediaTargetFromReq(req: Request): {targetUrl: string; dk: string} {
  const dk = typeof req.query.dk === 'string' ? req.query.dk : '';
  const rawUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';
  if (rawUrl) {
    return {targetUrl: rawUrl, dk};
  }
  const u = typeof req.query.u === 'string' ? req.query.u.trim() : '';
  if (u) {
    const b64 = u.replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64.padEnd(b64.length + ((4 - (b64.length % 4)) % 4), '=');
    const decoded = Buffer.from(padded, 'base64').toString('utf8').trim();
    return {targetUrl: decoded, dk};
  }
  return {targetUrl: '', dk};
}

function encodeBase64Url(input: string): string {
  return Buffer.from(input, 'utf8')
    .toString('base64')
    .replace(/=+$/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function resolvePlaylistUri(uri: string, playlistUrl: URL): string {
  const resolved = new URL(uri, playlistUrl);
  // Preserve BunnyCDN / signed query params when relative playlist entries omit them
  if (!resolved.search && playlistUrl.search) {
    resolved.search = playlistUrl.search;
  }
  return `/api/media-proxy?u=${encodeBase64Url(resolved.toString())}`;
}

function rewriteM3u8Manifest(manifest: string, playlistUrl: URL): string {
  return manifest
    .split('\n')
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        // Rewrite URI="..." inside #EXT-X-KEY, #EXT-X-MEDIA, #EXT-X-MAP, etc.
        return line.replace(/URI="([^"]+)"/gi, (_m, uri: string) => {
          try {
            return `URI="${resolvePlaylistUri(uri, playlistUrl)}"`;
          } catch {
            return `URI="${uri}"`;
          }
        });
      }
      try {
        return resolvePlaylistUri(trimmed, playlistUrl);
      } catch {
        return line;
      }
    })
    .join('\n');
}

async function fetchWithSafeRedirects(
  initialUrl: URL,
  headers: Headers,
  maxRedirects = 5
): Promise<{response: globalThis.Response; finalUrl: URL}> {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (isDisallowedHost(currentUrl.hostname)) {
      throw new Error('Blocked redirect host');
    }
    const res = await fetch(currentUrl, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) return {response: res, finalUrl: currentUrl};
      currentUrl = parseSafeExternalUrl(new URL(loc, currentUrl).toString());
      continue;
    }
    return {response: res, finalUrl: currentUrl};
  }
  throw new Error('Too many redirects');
}

function copySafeHeaders(upstream: globalThis.Response, res: Response, preserveLength = false): void {
  upstream.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (STRIPPED_RESPONSE_HEADERS.has(lower)) {
      if (preserveLength && lower === 'content-length') {
        res.setHeader(key, value);
      }
      return;
    }
    if (lower === 'set-cookie') {
      return;
    }
    res.setHeader(key, value);
  });
}

function getForwardedHeaders(req: Request, spoofOrigin?: string, spoofReferer?: string): Headers {
  const headers = new Headers();
  const forwardKeys = [
    'accept',
    'accept-language',
    'content-type',
    'range',
    'if-range',
    'if-none-match',
    'if-modified-since',
    'x-gb-token',
    'x-vg-token',
    'x-vg-key',
    'x-tsr-serverfn',
    'authorization',
    'apikey',
  ];
  for (const key of forwardKeys) {
    const val = req.headers[key];
    if (typeof val === 'string' && val.length > 0) {
      headers.set(key, val);
    }
  }
  headers.set('accept-encoding', 'identity');
  headers.set('user-agent', req.get('user-agent') || 'Mozilla/5.0');
  if (spoofOrigin) {
    headers.set('origin', spoofOrigin);
  }
  if (spoofReferer) {
    headers.set('referer', spoofReferer);
  }
  return headers;
}

function rewritePortalHtml(html: string): string {
  let out = html;
  out = out.replace(/(["'`])\/assets\//g, '$1/_portal/assets/');
  out = out.replace(/\/favicon\.png/g, ICON_PATH);
  out = out.replace(/<title>[^<]*<\/title>/gi, `<title>${BRAND_NAME}</title>`);
  out = out.replace(/BAT UNIVERSE/gi, BRAND_NAME);
  out = out.replace(/VIDYAGRAM/gi, BRAND_NAME);
  out = out.replace(/https:\/\/batuniverse\.lovable\.app/gi, '');
  return out;
}

function rewritePortalJs(js: string, filename: string): string {
  let out = js;
  out = out.replace(/H=function\(e\)\{return`\/`\+e\}/g, 'H=function(e){return`/_portal/`+e}');
  out = out.replace(/H=function\(e\)\{return"\/"\+e\}/g, 'H=function(e){return"/_portal/"+e}');
  out = out.replace(/(["'`])\/assets\//g, '$1/_portal/assets/');
  out = out.replace(/\/__l5e\/assets-v1\/[^`"')]+bat-universe-red-logo\.gif/g, ICON_PATH);
  out = out.replace(/\/favicon\.png/g, ICON_PATH);
  out = out.replace(/w=a\(o\.url\)/g, `w=\`${ICON_PATH}\``);
  out = out.replace(/G=ie\(he\.url\)/g, `G=\`${ICON_PATH}\``);

  if (filename.includes('app._appId')) {
    out = out.replace(
      /src:p,title:t\.name/g,
      `src:(/^https:\\/\\/bat\\.(vidya1|vg\\d+)\\.workers\\.dev/i.test(p)?\`/_vg/\`:p),title:\`${BRAND_NAME}\``
    );
    out = out.replace(/`\$\{t\.name\} — BAT UNIVERSE`/g, `\`${BRAND_NAME}\``);
    out = out.replace(/`\$\{n\} — Open on BAT UNIVERSE`/g, `\`${BRAND_NAME}\``);
    out = out.replace(/Open a Study App — BAT UNIVERSE/g, BRAND_NAME);
    out = out.replace(/\[t\.name,` on BAT UNIVERSE`\]/g, `[\`${BRAND_NAME}\`]`);
  }

  out = out.replace(/BAT UNIVERSE/g, BRAND_NAME);
  out = out.replace(/alt:`VIDYAGRAM`/g, `alt:\`${BRAND_NAME}\``);
  out = out.replace(/alt:"VIDYAGRAM"/g, `alt:"${BRAND_NAME}"`);
  out = out.replace(/https:\/\/batuniverse\.lovable\.app/g, '');
  return out;
}

function rewritePortalCss(css: string): string {
  return css.replace(/url\((["']?)\/assets\//g, 'url($1/_portal/assets/');
}

function rewriteVgHtml(html: string): string {
  let out = html;
  out = out.replace(/(["'`])\/assets\//g, '$1/_vg/assets/');
  out = out.replace(/\/vidyagram-logo\.png/g, ICON_PATH);
  out = out.replace(/\/manifest\.webmanifest/g, '/_vg/manifest.webmanifest');
  out = out.replace(/<title>[^<]*<\/title>/gi, `<title>${BRAND_NAME}</title>`);
  out = out.replace(/BAT UNIVERSE VIDYAGRAM/gi, BRAND_NAME);
  out = out.replace(/BAT VIDYAGRAM/gi, BRAND_NAME);
  out = out.replace(/BAT UNIVERSE/gi, BRAND_NAME);
  out = out.replace(/VIDYAGRAM FREE/gi, BRAND_NAME);
  out = out.replace(/Vidyagram added batches/gi, `${BRAND_NAME} added batches`);
  out = out.replace(
    /<head>/i,
    '<head><script>(function(){var o=Document.prototype.createElement;Document.prototype.createElement=function(t,a){var e=o.call(this,t,a);if(typeof t==="string"&&t.toLowerCase()==="img")try{e.referrerPolicy="no-referrer"}catch(x){}return e}})();</script>'
  );
  return out;
}

function rewriteVgJs(js: string, filename: string): string {
  let out = js;
  if (filename.includes('preload-helper')) {
    out = out.replace(/function\(e\)\{return`\/`\+e\}/g, 'function(e){return`/_vg/`+e}');
    out = out.replace(/function\(e\)\{return"\/"\+e\}/g, 'function(e){return"/_vg/"+e}');
  }
  if (filename.includes('site-logo-cover')) {
    out = out.replace(/\/assets\/site-logo-cover-[^`"')]+/g, ICON_PATH);
  }
  if (filename.includes('index-')) {
    out = out.replace(/TSS_ROUTER_BASEPATH:``/g, 'TSS_ROUTER_BASEPATH:`/_vg`');
    out = out.replace(/TSS_ROUTER_BASEPATH:""/g, 'TSS_ROUTER_BASEPATH:"/_vg"');
    out = out.replace(/e\.update\(\{basepath:``,/g, 'e.update({basepath:`/_vg`,');
    out = out.replace(/e\.update\(\{basepath:"",/g, 'e.update({basepath:"/_vg",');
    out = out.replace(/function Xd\(\)\{/g, 'function Xd(){return!0;');
    out = out.replace(
      /Jd=\[`https:\/\/bat\.unuverse\.workers\.dev`\]/g,
      'Jd=[`https://bat.unuverse.workers.dev`,typeof window<`u`?window.location.origin:``]'
    );
    out = out.replace(/navigator\.serviceWorker\.register\(`\/sw\.js`\)/g, 'Promise.resolve()');
    out = out.replace(/var \$d=`data:image\/webp;base64,[^`]+`/g, `var $d=\`${ICON_PATH}\``);
    out = out.replace(/`\/assets\/styles-([^`]+)\.css`/g, '`/_vg/assets/styles-$1.css`');
    out = out.replace(/`\/vidyagram-logo\.png`/g, `\`${ICON_PATH}\``);
    out = out.replace(/`\/manifest\.webmanifest`/g, '`/_vg/manifest.webmanifest`');
    out = out.replace(/`\/assets\/site-logo-cover-[^`]+`/g, `\`${ICON_PATH}\``);
    out = out.replace(/VIDYAGRAM LOGIN/g, `${BRAND_NAME} LOGIN`);
  }
  if (filename.includes('routes-')) {
    out = out.replace(/window\.localStorage\.getItem\(`site_settings_cache`\)/g, 'null');
    out = out.replace(
      /\{title:`𝐁𝐀𝐓 𝐔𝐍𝐈𝐕𝐄𝐑𝐒𝐄`,subtitle:`𝗩𝗜𝗗𝗬𝗔𝗚𝗥𝗔𝗠`,logo_url:``\}/g,
      `{title:\`${BRAND_NAME}\`,subtitle:\`${BRAND_NAME}\`,logo_url:\`${ICON_PATH}\`}`
    );
    out = out.replace(
      /\{title:e\.title\|\|`𝐁𝐀𝐓 𝐔𝐍𝐈𝐕𝐄𝐑𝐒𝐄`,subtitle:e\.subtitle\|\|`𝗩𝗜𝗗𝗬𝗔𝗚𝗥𝗔𝗠`,logo_url:e\.logo_url\|\|``\}/g,
      `{title:\`${BRAND_NAME}\`,subtitle:\`${BRAND_NAME}\`,logo_url:\`${ICON_PATH}\`}`
    );
    out = out.replace(/href:`https:\/\/bat\.unuverse\.workers\.dev\/`/g, 'href:`/_vg/`');
    out = out.replace(/© 𝟮𝟬𝟮𝟲 𝗕𝗔𝗧 𝗨𝗡𝐈𝐕𝐄𝐑𝐒𝐄 \. 𝗣𝗢𝗪𝗘𝗥𝗘𝗗 𝗕𝗬 𝗗𝗜𝗣𝗔𝗞 ✧/g, `© 2026 ${BRAND_NAME}`);
    out = out.replace(/`\/assets\/site-logo-cover-[^`]+`/g, `\`${ICON_PATH}\``);
  }
  out = out.replace(/BAT UNIVERSE VIDYAGRAM/g, BRAND_NAME);
  out = out.replace(/BAT VIDYAGRAM/g, BRAND_NAME);
  out = out.replace(/BAT VG Vidyagram/g, BRAND_NAME);
  out = out.replace(/BAT UNIVERSE/g, BRAND_NAME);
  out = out.replace(/VIDYAGRAM User/g, `${BRAND_NAME} User`);
  out = out.replace(/Verified via VIDYAGRAM/g, `Verified via ${BRAND_NAME}`);
  out = out.replace(/\| VIDYAGRAM/g, `| ${BRAND_NAME}`);
  out = out.replace(/by VIDYAGRAM\./g, `by ${BRAND_NAME}.`);
  out = out.replace(/alt:`VIDYAGRAM`/g, `alt:\`${BRAND_NAME}\``);
  out = out.replace(/alt:"VIDYAGRAM"/g, `alt:"${BRAND_NAME}"`);
  out = out.replace(/title:`VIDYAGRAM`/g, `title:\`${BRAND_NAME}\``);
  out = out.replace(/`VIDYAGRAM FREE`/g, `\`${BRAND_NAME}\``);
  out = out.replace(/`\/vidyagram-logo\.png`/g, `\`${ICON_PATH}\``);
  out = out.replace(/`\/assets\/site-logo-cover-[^`]+`/g, `\`${ICON_PATH}\``);
  return out;
}

function rewriteVgCss(css: string): string {
  return css.replace(/url\((["']?)\/assets\//g, 'url($1/_vg/assets/');
}

function rewriteApiText(body: string, contentType: string): string {
  if (contentType.includes('application/json')) {
    return body
      .replace(/https:\\\/\\\/batvidyagram\.lovable\.app\\\/api\\\//gi, '\\/api\\/')
      .replace(/https:\/\/batvidyagram\.lovable\.app\/api\//gi, '/api/');
  }
  return body.replace(/https:\/\/batvidyagram\.lovable\.app\/api\//gi, '/api/');
}

function getCacheConfig(cleanUrl: string, req: Request): {cacheKey: string; softTtlMs: number} | null {
  const pathOnly = cleanUrl.split('?')[0].toLowerCase();
  if (pathOnly === '/api/public/gb-auth') {
    return {cacheKey: 'auth:gb-auth', softTtlMs: 3 * 60 * 1000};
  }
  if (pathOnly === '/api/public/vg-login' && req.method.toUpperCase() === 'POST') {
    try {
      const bodyStr = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
      const parsed = JSON.parse(bodyStr);
      if (parsed?.action === 'shared') {
        return {cacheKey: 'vg-login:shared', softTtlMs: 5 * 60 * 1000};
      }
    } catch {
      return null;
    }
    return null;
  }
  if (req.method.toUpperCase() !== 'GET') return null;

  if (pathOnly === '/api/public/cds/batches') {
    return {cacheKey: 'cds:batches', softTtlMs: 5 * 60 * 1000};
  }
  if (pathOnly === '/api/public/cds/subjects') {
    const batchId = String(req.query.batch_id || '');
    if (!batchId) return null;
    return {cacheKey: `cds:subjects:${batchId}`, softTtlMs: 10 * 60 * 1000};
  }
  if (pathOnly === '/api/public/cds/chapters') {
    const batchId = String(req.query.batch_id || '');
    const subjectId = String(req.query.subject_id || '');
    if (!batchId || !subjectId) return null;
    return {cacheKey: `cds:chapters:${batchId}:${subjectId}`, softTtlMs: 10 * 60 * 1000};
  }
  if (pathOnly === '/api/public/cds/lectures') {
    const batchId = String(req.query.batch_id || '');
    const subjectId = String(req.query.subject_id || '');
    const chapterId = String(req.query.chapter_id || '');
    if (!batchId || !chapterId) return null;
    return {cacheKey: `cds:lectures:${batchId}:${subjectId}:${chapterId}`, softTtlMs: 5 * 60 * 1000};
  }
  if (pathOnly === '/api/public/cds/pdf') {
    const batchId = String(req.query.batch_id || '');
    const pdfId = String(req.query.pdf_id || '');
    if (!batchId || !pdfId) return null;
    return {cacheKey: `cds:pdf:${batchId}:${pdfId}`, softTtlMs: 30 * 60 * 1000};
  }
  if (pathOnly === '/api/public/cds/video') {
    const batchId = String(req.query.batch_id || '');
    const videoId = String(req.query.video_id || '');
    if (!batchId || !videoId) return null;
    // Short soft TTL because CDN stream signatures expire quickly, while keeping stale emergency fallback
    return {cacheKey: `cds:video:${batchId}:${videoId}`, softTtlMs: 25 * 1000};
  }
  return null;
}

function isHealthyJsonPayload(cleanUrl: string, body: string): boolean {
  try {
    const data = JSON.parse(body);
    if (!data || typeof data !== 'object') return false;
    if (data.status === false) return false;
    if (cleanUrl.includes('/cds/batches') && !Array.isArray(data.batches) && !Array.isArray(data.data?.batches)) {
      return false;
    }
    if (cleanUrl.includes('/vg-login') && !Array.isArray(data.batches)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function makeDirectJsonEntry(payload: unknown, softTtlMs: number): CacheEntry {
  return {
    status: 200,
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify(payload),
    storedAt: Date.now(),
    softTtlMs,
  };
}

async function fetchDirectVidyagramBatches(): Promise<CacheEntry | null> {
  try {
    const page1Res = await fetch(`${VG_DIRECT_API}/courses/search?page=1&limit=100`, {
      headers: {Accept: 'application/json'},
      signal: AbortSignal.timeout(12_000),
    });
    if (!page1Res.ok) return null;
    const page1 = (await page1Res.json().catch(() => null)) as {
      data?: {courses?: Array<Record<string, unknown>>; pagination?: {totalPages?: number}};
    } | null;
    const courses = [...(page1?.data?.courses || [])];
    const totalPages = Math.min(Number(page1?.data?.pagination?.totalPages || 1), 4);
    for (let p = 2; p <= totalPages; p += 1) {
      const pRes = await fetch(`${VG_DIRECT_API}/courses/search?page=${p}&limit=100`, {
        headers: {Accept: 'application/json'},
        signal: AbortSignal.timeout(10_000),
      }).catch(() => null);
      if (pRes?.ok) {
        const pj = (await pRes.json().catch(() => null)) as {
          data?: {courses?: Array<Record<string, unknown>>};
        } | null;
        if (Array.isArray(pj?.data?.courses)) courses.push(...pj.data.courses);
      }
    }
    if (courses.length === 0) return null;
    const mapped = courses
      .map((c) => ({
        id: String(c.id || c._id || '').trim(),
        name: String(c.title || 'Study Batch').trim(),
        previewImage: c.banner || c.bannerWebsite || undefined,
        image: c.banner || c.bannerWebsite || undefined,
        price: c.discountPrice ?? c.price ?? 0,
        is_free: Boolean(c.isFree),
      }))
      .filter((c) => c.id.length > 0);
    return makeDirectJsonEntry(
      {
        status: true,
        source: 'vidyagram-direct',
        total: mapped.length,
        batches: mapped,
      },
      5 * 60 * 1000
    );
  } catch {
    return null;
  }
}

async function syncCourseClassesDirect(batchId: string): Promise<boolean> {
  if (!/^[a-f0-9]{24}$/i.test(batchId)) return false;
  try {
    const res = await fetch(`${VG_DIRECT_API}/courses/${encodeURIComponent(batchId)}/classes`, {
      headers: {Accept: 'application/json'},
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return false;
    const json = (await res.json().catch(() => null)) as {
      data?: {classes?: Array<Record<string, unknown>>};
    } | null;
    const groups = Array.isArray(json?.data?.classes) ? json.data.classes : [];
    if (groups.length === 0) return false;

    const subjectMap = new Map<
      string,
      {
        subject_id: string;
        subject_name: string;
        chapters: Map<string, {chapter_id: string; chapter_name: string; lectures: Array<Record<string, unknown>>}>;
      }
    >();

    for (const grp of groups) {
      const grpTopicId = String(grp.topicId || '').trim();
      const grpTopicName = String(grp.topicName || 'General').trim();
      const classList = Array.isArray(grp.classes) ? (grp.classes as Array<Record<string, unknown>>) : [];

      for (const cls of classList) {
        const sec = (cls.section || {}) as Record<string, unknown>;
        const top = (cls.topic || {}) as Record<string, unknown>;
        const subjectId = String(sec._id || sec.id || 'general').trim() || 'general';
        const subjectName = String(sec.sectionName || 'All Content').trim() || 'All Content';
        const chapterId = String(top._id || top.id || grpTopicId || subjectId).trim() || subjectId;
        const chapterName = String(top.topicName || grpTopicName || 'General').trim() || 'General';

        let subEntry = subjectMap.get(subjectId);
        if (!subEntry) {
          subEntry = {subject_id: subjectId, subject_name: subjectName, chapters: new Map()};
          subjectMap.set(subjectId, subEntry);
        }
        let chEntry = subEntry.chapters.get(chapterId);
        if (!chEntry) {
          chEntry = {chapter_id: chapterId, chapter_name: chapterName, lectures: []};
          subEntry.chapters.set(chapterId, chEntry);
        }

        const pdfList = Array.isArray(cls.classPdf)
          ? (cls.classPdf as Array<Record<string, unknown>>).map((p, idx) => ({
              pdf_id: String(p.id || p._id || `${cls.classId || cls._id}-pdf-${idx}`),
              pdf_title: String(p.title || 'Notes PDF').trim(),
              pdf_url: String(p.link || p.url || '').trim(),
              date: p.createdAt ? String(p.createdAt) : undefined,
            }))
          : [];

        chEntry.lectures.push({
          lecture_id: String(cls.classId || cls._id || '').trim(),
          lecture_title: String(cls.title || 'Lecture').trim(),
          image: cls.image ? String(cls.image) : undefined,
          date_time: cls.classCreatedAt ? String(cls.classCreatedAt) : undefined,
          duration: cls.duration,
          has_video: true,
          pdfs: pdfList,
        });
      }
    }

    const subjectsPayload = {
      status: true,
      batch_id: batchId,
      source: 'vidyagram-direct',
      subjects: [...subjectMap.values()].map((s) => ({
        subject_id: s.subject_id,
        subject_name: s.subject_name,
        chapter_count: s.chapters.size,
      })),
    };
    apiCache.set(`cds:subjects:${batchId}`, makeDirectJsonEntry(subjectsPayload, 10 * 60 * 1000));

    for (const sub of subjectMap.values()) {
      const chaptersPayload = {
        status: true,
        batch_id: batchId,
        subject_id: sub.subject_id,
        source: 'vidyagram-direct',
        chapters: [...sub.chapters.values()].map((c) => ({
          chapter_id: c.chapter_id,
          chapter_name: c.chapter_name,
        })),
      };
      apiCache.set(
        `cds:chapters:${batchId}:${sub.subject_id}`,
        makeDirectJsonEntry(chaptersPayload, 10 * 60 * 1000)
      );

      for (const ch of sub.chapters.values()) {
        const lecturesPayload = {
          status: true,
          batch_id: batchId,
          subject_id: sub.subject_id,
          chapter_id: ch.chapter_id,
          source: 'vidyagram-direct',
          lectures: ch.lectures,
        };
        apiCache.set(
          `cds:lectures:${batchId}:${sub.subject_id}:${ch.chapter_id}`,
          makeDirectJsonEntry(lecturesPayload, 5 * 60 * 1000)
        );
      }
    }
    scheduleDiskFlush();
    return true;
  } catch {
    return false;
  }
}

async function fetchDirectVidyagramFallback(
  req: Request,
  cleanUrl: string,
  vgToken: string
): Promise<CacheEntry | null> {
  const pathOnly = cleanUrl.split('?')[0].toLowerCase();

  if (pathOnly === '/api/public/gb-auth') {
    return makeDirectJsonEntry(
      {
        token: 'gb-local-session',
        expires_at: Date.now() + 30 * 60 * 1000,
        local: true,
      },
      3 * 60 * 1000
    );
  }

  if (pathOnly === '/api/public/cds/batches') {
    return fetchDirectVidyagramBatches();
  }

  if (pathOnly === '/api/public/vg-login' && req.method.toUpperCase() === 'POST') {
    const direct = await fetchDirectVidyagramBatches();
    if (!direct) return null;
    try {
      const parsed = JSON.parse(direct.body) as {batches?: Array<Record<string, unknown>>};
      const batches = (parsed.batches || []).map((b) => ({
        id: b.id,
        name: b.name,
        image: b.previewImage || b.image,
      }));
      return makeDirectJsonEntry({ok: true, batches}, 5 * 60 * 1000);
    } catch {
      return null;
    }
  }

  if (pathOnly === '/api/public/cds/subjects') {
    const batchId = String(req.query.batch_id || '');
    if (await syncCourseClassesDirect(batchId)) {
      return apiCache.get(`cds:subjects:${batchId}`) || null;
    }
    return null;
  }

  if (pathOnly === '/api/public/cds/chapters') {
    const batchId = String(req.query.batch_id || '');
    const subjectId = String(req.query.subject_id || '');
    if (await syncCourseClassesDirect(batchId)) {
      return apiCache.get(`cds:chapters:${batchId}:${subjectId}`) || null;
    }
    return null;
  }

  if (pathOnly === '/api/public/cds/lectures') {
    const batchId = String(req.query.batch_id || '');
    const subjectId = String(req.query.subject_id || '');
    const chapterId = String(req.query.chapter_id || '');
    if (await syncCourseClassesDirect(batchId)) {
      return apiCache.get(`cds:lectures:${batchId}:${subjectId}:${chapterId}`) || null;
    }
    return null;
  }

  if (pathOnly === '/api/public/cds/video') {
    const batchId = String(req.query.batch_id || '');
    const videoId = String(req.query.video_id || '');
    if (!/^[a-f0-9]{24}$/i.test(videoId)) return null;
    try {
      const headers: Record<string, string> = {Accept: 'application/json'};
      if (vgToken) headers.Authorization = `Bearer ${vgToken}`;
      const r = await fetch(`${VG_DIRECT_API}/classes/${encodeURIComponent(videoId)}`, {
        headers,
        signal: AbortSignal.timeout(12_000),
      });
      const json = (await r.json().catch(() => null)) as {data?: Record<string, unknown>} | null;
      const d = json?.data;
      const link = String(d?.class_link || d?.video_url || d?.url || '').trim();
      if (r.ok && link) {
        return makeDirectJsonEntry(
          {
            status: true,
            batch_id: batchId,
            video_id: videoId,
            video_url: link,
            video_urls: [link],
            source: 'vidyagram-direct',
          },
          25 * 1000
        );
      }
    } catch {
      // ignore
    }
    return null;
  }

  if (pathOnly === '/api/public/cds/pdf') {
    const pdfId = String(req.query.pdf_id || '');
    if (!/^[a-f0-9]{24}$/i.test(pdfId) || !vgToken) return null;
    try {
      const r = await fetch(`${VG_DIRECT_API}/pdfs/${encodeURIComponent(pdfId)}`, {
        headers: {Accept: 'application/json', Authorization: `Bearer ${vgToken}`},
        signal: AbortSignal.timeout(12_000),
      });
      const json = (await r.json().catch(() => null)) as {data?: Record<string, unknown>} | null;
      const d = json?.data;
      const pdfUrl = String(d?.link || d?.pdf_url || d?.url || '').trim();
      if (r.ok && pdfUrl) {
        return makeDirectJsonEntry({status: true, pdf_url: pdfUrl, source: 'vidyagram-direct'}, 30 * 60 * 1000);
      }
    } catch {
      // ignore
    }
    return null;
  }

  return null;
}

async function fetchUpstreamWithRotation(
  req: Request,
  cleanUrl: string
): Promise<CacheEntry | null> {
  const upstreamUrl = buildSafeUpstreamUrl(VG_API_ORIGIN, cleanUrl);
  const method = req.method.toUpperCase();
  const hasBody = method !== 'GET' && method !== 'HEAD';
  const bodyBuffer =
    hasBody && Buffer.isBuffer(req.body) && req.body.length > 0 ? req.body : undefined;
  const vgToken = getVgTokenForReq(req);

  const now = Date.now();
  const originsToTry = VG_ROTATION_ORIGINS.filter(
    (origin) => (upstreamCooldownUntil.get(origin) || 0) <= now
  );
  const candidates = originsToTry.length > 0 ? originsToTry : VG_ROTATION_ORIGINS;

  let sawAuthRequiredBody: string | null = null;

  for (const origin of candidates) {
    try {
      const headers = getForwardedHeaders(req, origin, `${origin}/`);
      if (vgToken && !headers.has('x-vg-token')) {
        headers.set('x-vg-token', vgToken);
      }
      // Attach cached gb-auth token if caller didn't supply one
      if (!headers.has('x-gb-token') && !cleanUrl.includes('/gb-auth')) {
        const authCached = apiCache.get('auth:gb-auth');
        if (authCached) {
          try {
            const parsed = JSON.parse(authCached.body);
            if (parsed?.token && parsed.token !== 'gb-local-session') {
              headers.set('x-gb-token', String(parsed.token));
            }
          } catch {
            // ignore
          }
        }
      }

      const upstreamRes = await fetch(upstreamUrl, {
        method,
        headers,
        body: bodyBuffer ? new Uint8Array(bodyBuffer) : undefined,
        redirect: 'follow',
        signal: AbortSignal.timeout(15_000),
      });

      // Rate-limited, forbidden source limit, or server error -> mark origin cooldown & try next origin
      if (upstreamRes.status === 429 || upstreamRes.status === 403 || upstreamRes.status >= 500) {
        upstreamCooldownUntil.set(origin, Date.now() + 20_000);
        continue;
      }

      if (upstreamRes.status === 401 && !cleanUrl.includes('/gb-auth')) {
        const raw401 = await upstreamRes.text().catch(() => '');
        try {
          const parsed401 = JSON.parse(raw401) as {auth_required?: boolean};
          if (parsed401?.auth_required) {
            sawAuthRequiredBody = raw401;
            break;
          }
        } catch {
          // not auth_required JSON — fall through to gb-auth refresh
        }

        // Refresh gb-auth token and retry once on same origin
        apiCache.delete('auth:gb-auth');
        const authRes = await fetch(buildSafeUpstreamUrl(VG_API_ORIGIN, '/api/public/gb-auth'), {
          headers: {origin, referer: `${origin}/`, Accept: 'application/json'},
          signal: AbortSignal.timeout(10_000),
        }).catch(() => null);
        if (authRes?.ok) {
          const authText = await authRes.text();
          try {
            const parsed = JSON.parse(authText);
            if (parsed?.token) {
              apiCache.set('auth:gb-auth', {
                status: 200,
                contentType: 'application/json; charset=utf-8',
                body: authText,
                storedAt: Date.now(),
                softTtlMs: 3 * 60 * 1000,
              });
              headers.set('x-gb-token', String(parsed.token));
              const retryRes = await fetch(upstreamUrl, {
                method,
                headers,
                body: bodyBuffer ? new Uint8Array(bodyBuffer) : undefined,
                redirect: 'follow',
                signal: AbortSignal.timeout(15_000),
              });
              if (retryRes.ok) {
                const retryCt = (retryRes.headers.get('content-type') || 'application/json').toLowerCase();
                const retryBody = rewriteApiText(await retryRes.text(), retryCt);
                if (!retryCt.includes('json') || isHealthyJsonPayload(cleanUrl, retryBody)) {
                  return {
                    status: retryRes.status,
                    contentType: retryCt,
                    body: retryBody,
                    storedAt: Date.now(),
                    softTtlMs: 0,
                  };
                }
              } else if (retryRes.status === 401) {
                const retry401 = await retryRes.text().catch(() => '');
                try {
                  if ((JSON.parse(retry401) as {auth_required?: boolean})?.auth_required) {
                    sawAuthRequiredBody = retry401;
                    break;
                  }
                } catch {
                  // ignore
                }
              }
            }
          } catch {
            // ignore
          }
        }
        continue;
      }

      if (!upstreamRes.ok) {
        continue;
      }

      const ct = (upstreamRes.headers.get('content-type') || 'application/json; charset=utf-8').toLowerCase();
      const rawText = await upstreamRes.text();
      const rewritten = rewriteApiText(rawText, ct);

      if (ct.includes('json') && !isHealthyJsonPayload(cleanUrl, rewritten)) {
        continue;
      }

      return {
        status: upstreamRes.status,
        contentType: ct,
        body: rewritten,
        storedAt: Date.now(),
        softTtlMs: 0,
      };
    } catch {
      upstreamCooldownUntil.set(origin, Date.now() + 15_000);
    }
  }

  // Fallback directly to backend.vidyagramar.com/api (works even if old website is shut down or IP blocked)
  const direct = await fetchDirectVidyagramFallback(req, cleanUrl, vgToken);
  if (direct) return direct;

  if (sawAuthRequiredBody) {
    return {
      status: 401,
      contentType: 'application/json; charset=utf-8',
      body: sawAuthRequiredBody,
      storedAt: Date.now(),
      softTtlMs: 0,
    };
  }

  return null;
}

async function handleCachedApiRequest(req: Request, res: Response, cleanUrl: string): Promise<boolean> {
  const cfg = getCacheConfig(cleanUrl, req);
  if (!cfg) return false;

  const forceRefresh = Boolean(req.query._r);
  const vgToken = getVgTokenForReq(req);
  const existing = apiCache.get(cfg.cacheKey);
  const now = Date.now();

  if (existing && !forceRefresh && now - existing.storedAt < cfg.softTtlMs && !vgToken) {
    res.status(existing.status);
    res.setHeader('content-type', existing.contentType || 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.send(existing.body);
    return true;
  }

  // User-specific Vidyagram token fetches bypass shared in-flight deduplication to avoid cross-user bleed
  const flightKey = vgToken ? `${cfg.cacheKey}:vg:${vgToken.slice(-8)}` : cfg.cacheKey;
  let promise = inFlightRequests.get(flightKey);
  if (!promise) {
    promise = fetchUpstreamWithRotation(req, cleanUrl)
      .then((fresh) => {
        if (fresh) {
          if (fresh.status === 401) {
            return fresh;
          }
          const entry: CacheEntry = {...fresh, softTtlMs: cfg.softTtlMs};
          if (!vgToken || (!cfg.cacheKey.startsWith('cds:video:') && !cfg.cacheKey.startsWith('cds:pdf:'))) {
            apiCache.set(cfg.cacheKey, entry);
            if (!cfg.cacheKey.startsWith('auth:')) {
              scheduleDiskFlush();
            }
          }
          return entry;
        }
        return null;
      })
      .finally(() => {
        inFlightRequests.delete(flightKey);
      });
    inFlightRequests.set(flightKey, promise);
  }

  // If stale catalog data already exists, cap wait at 2.5s so upstream slowdowns never stall UI
  const shouldCapWait = Boolean(existing) && !forceRefresh && !cfg.cacheKey.startsWith('cds:video:') && !vgToken;
  const fresh = shouldCapWait
    ? await Promise.race([
        promise,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 2500)),
      ])
    : await promise;
  const chosen = fresh || existing;
  if (chosen) {
    res.status(chosen.status);
    res.setHeader('content-type', chosen.contentType || 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.send(chosen.body);
    return true;
  }

  // Upstream failed across all origins and no cache entry exists yet
  res.status(503).json({status: false, error: 'Upstream temporarily unavailable'});
  return true;
}

async function handleDirectMediaProxy(req: Request, res: Response): Promise<void> {
  const {targetUrl, dk} = decodeMediaTargetFromReq(req);
  if (!targetUrl) {
    res.status(400).send('Missing target media URL');
    return;
  }

  // Encrypted dk= Appx streams fall back to upstream media-proxy
  if (dk) {
    const upstreamUrl = buildSafeUpstreamUrl(VG_API_ORIGIN, req.originalUrl.replace(/^\/_vg/, ''));
    await proxyRequest(req, res, upstreamUrl, {
      spoofOrigin: VG_ORIGIN,
      spoofReferer: `${VG_ORIGIN}/`,
      transformText: (body, ct) => rewriteApiText(body, ct),
    });
    return;
  }

  let parsedTarget: URL;
  try {
    parsedTarget = parseSafeExternalUrl(targetUrl);
  } catch {
    res.status(400).send('Invalid or disallowed media URL');
    return;
  }

  const forwardHeaders = new Headers();
  forwardHeaders.set('User-Agent', req.get('user-agent') || 'Mozilla/5.0');
  forwardHeaders.set('Accept', req.get('accept') || '*/*');
  forwardHeaders.set('Accept-Encoding', 'identity');
  const rangeHeader = req.headers.range;
  if (typeof rangeHeader === 'string' && rangeHeader.length > 0) {
    forwardHeaders.set('Range', rangeHeader);
  }

  try {
    let {response: upstreamRes, finalUrl} = await fetchWithSafeRedirects(parsedTarget, forwardHeaders);

    // Retry with vidyagramar Referer if CDN rejects empty referer
    if (upstreamRes.status === 403 || upstreamRes.status === 401) {
      const retryHeaders = new Headers(forwardHeaders);
      retryHeaders.set('Referer', 'https://vidyagramar.com/');
      retryHeaders.set('Origin', 'https://vidyagramar.com');
      const retry = await fetchWithSafeRedirects(parsedTarget, retryHeaders);
      if (retry.response.ok || retry.response.status === 206) {
        upstreamRes = retry.response;
        finalUrl = retry.finalUrl;
      }
    }

    // Last-resort fallback to upstream media-proxy only if direct CDN still rejects
    if ((upstreamRes.status === 403 || upstreamRes.status === 401) && (upstreamCooldownUntil.get(VG_API_ORIGIN) || 0) <= Date.now()) {
      const upstreamUrl = buildSafeUpstreamUrl(VG_API_ORIGIN, req.originalUrl.replace(/^\/_vg/, ''));
      await proxyRequest(req, res, upstreamUrl, {
        spoofOrigin: VG_ORIGIN,
        spoofReferer: `${VG_ORIGIN}/`,
        transformText: (body, ct) => rewriteApiText(body, ct),
      });
      return;
    }

    const contentType = (upstreamRes.headers.get('content-type') || '').toLowerCase();
    const isPlaylist =
      contentType.includes('mpegurl') || /\.m3u8(?:$|\?)/i.test(finalUrl.pathname + finalUrl.search);

    if (upstreamRes.ok && isPlaylist) {
      const text = await upstreamRes.text();
      const rewritten = rewriteM3u8Manifest(text, finalUrl);
      res.status(upstreamRes.status);
      res.setHeader('content-type', 'application/vnd.apple.mpegurl; charset=utf-8');
      res.setHeader('access-control-allow-origin', '*');
      res.setHeader('cache-control', 'no-store');
      res.send(rewritten);
      return;
    }

    res.status(upstreamRes.status);
    copySafeHeaders(upstreamRes, res, true);
    res.setHeader('access-control-allow-origin', '*');
    if (!upstreamRes.body || req.method.toUpperCase() === 'HEAD') {
      res.end();
      return;
    }
    const nodeStream = Readable.fromWeb(
      upstreamRes.body as unknown as Parameters<typeof Readable.fromWeb>[0]
    );
    nodeStream.on('error', () => {
      if (!res.headersSent) res.status(502).end();
      else res.end();
    });
    nodeStream.pipe(res);
  } catch {
    res.status(502).send('Media unavailable');
  }
}

async function proxyRequest(
  req: Request,
  res: Response,
  upstreamUrl: URL,
  options: {
    spoofOrigin?: string;
    spoofReferer?: string;
    transformText?: (body: string, contentType: string) => string;
  } = {}
): Promise<void> {
  const method = req.method.toUpperCase();
  const hasBody = method !== 'GET' && method !== 'HEAD';
  const bodyBuffer =
    hasBody && Buffer.isBuffer(req.body) && req.body.length > 0 ? req.body : undefined;

  const upstreamRes = await fetch(upstreamUrl, {
    method,
    headers: getForwardedHeaders(req, options.spoofOrigin, options.spoofReferer),
    body: bodyBuffer ? new Uint8Array(bodyBuffer) : undefined,
    redirect: 'follow',
    signal: AbortSignal.timeout(20_000),
  });

  const contentType = (upstreamRes.headers.get('content-type') || '').toLowerCase();
  const shouldTransform =
    Boolean(options.transformText) &&
    upstreamRes.status < 300 &&
    (contentType.includes('text/html') ||
      contentType.includes('javascript') ||
      contentType.includes('text/css') ||
      contentType.includes('ecmascript') ||
      contentType.includes('mpegurl') ||
      contentType.includes('application/json') ||
      contentType.includes('text/plain'));

  if (shouldTransform && options.transformText) {
    const rawText = await upstreamRes.text();
    const rewritten = options.transformText(rawText, contentType);
    res.status(upstreamRes.status);
    copySafeHeaders(upstreamRes, res, false);
    if (contentType.includes('javascript') || contentType.includes('ecmascript')) {
      res.setHeader('content-type', 'application/javascript; charset=utf-8');
    } else if (contentType.includes('text/css')) {
      res.setHeader('content-type', 'text/css; charset=utf-8');
    } else if (contentType.includes('text/html')) {
      res.setHeader('content-type', 'text/html; charset=utf-8');
    }
    res.send(rewritten);
    return;
  }

  res.status(upstreamRes.status);
  copySafeHeaders(upstreamRes, res, true);
  if (!upstreamRes.body || method === 'HEAD') {
    res.end();
    return;
  }
  const nodeStream = Readable.fromWeb(
    upstreamRes.body as unknown as Parameters<typeof Readable.fromWeb>[0]
  );
  nodeStream.on('error', () => {
    if (!res.headersSent) {
      res.status(502).end();
    } else {
      res.end();
    }
  });
  nodeStream.pipe(res);
}

async function warmInitialBatches(): Promise<void> {
  try {
    // 1. Ensure batch catalog is populated (upstream OR direct Vidyagram backend)
    if (!apiCache.has('cds:batches')) {
      const directBatches = await fetchDirectVidyagramBatches();
      if (directBatches) {
        apiCache.set('cds:batches', directBatches);
      }
    }

    if (!apiCache.has('vg-login:shared')) {
      const authRes = await fetch(buildSafeUpstreamUrl(VG_API_ORIGIN, '/api/public/gb-auth'), {
        headers: {origin: VG_ORIGIN, referer: `${VG_ORIGIN}/`, Accept: 'application/json'},
        signal: AbortSignal.timeout(10_000),
      }).catch(() => null);
      if (authRes?.ok) {
        const authText = await authRes.text();
        const authJson = JSON.parse(authText);
        if (authJson?.token) {
          apiCache.set('auth:gb-auth', {
            status: 200,
            contentType: 'application/json; charset=utf-8',
            body: authText,
            storedAt: Date.now(),
            softTtlMs: 3 * 60 * 1000,
          });
          const hdrs = {
            origin: VG_ORIGIN,
            referer: `${VG_ORIGIN}/`,
            'x-gb-token': String(authJson.token),
            'content-type': 'application/json',
            accept: 'application/json',
          };
          const sharedRes = await fetch(buildSafeUpstreamUrl(VG_API_ORIGIN, '/api/public/vg-login'), {
            method: 'POST',
            headers: hdrs,
            body: JSON.stringify({action: 'shared'}),
            signal: AbortSignal.timeout(12_000),
          }).catch(() => null);
          if (sharedRes?.ok) {
            const body = await sharedRes.text();
            if (isHealthyJsonPayload('/vg-login', body)) {
              apiCache.set('vg-login:shared', {
                status: 200,
                contentType: 'application/json; charset=utf-8',
                body,
                storedAt: Date.now(),
                softTtlMs: 5 * 60 * 1000,
              });
            }
          }
        }
      }
    }
    scheduleDiskFlush();

    // 2. Deep-mirror 24-hex courses directly from backend.vidyagramar.com/api (0 load on old website!)
    const batchIds = new Set<string>();
    for (const key of ['vg-login:shared', 'cds:batches']) {
      const entry = apiCache.get(key);
      if (!entry) continue;
      try {
        const parsed = JSON.parse(entry.body) as {
          batches?: Array<Record<string, unknown>>;
          data?: {batches?: Array<Record<string, unknown>>};
        };
        const arr = parsed.batches || parsed.data?.batches || [];
        for (const b of arr) {
          const id = String(b?.id || '').trim();
          if (/^[a-f0-9]{24}$/i.test(id)) batchIds.add(id);
        }
      } catch {
        // ignore
      }
    }

    let synced = 0;
    for (const id of batchIds) {
      if (apiCache.has(`cds:subjects:${id}`)) continue;
      if (synced >= 60) break;
      await syncCourseClassesDirect(id);
      synced += 1;
      await new Promise((r) => setTimeout(r, 200));
    }
    scheduleDiskFlush();
  } catch {
    // non-fatal background warmup
  }
}

async function startServer(): Promise<void> {
  const app = express();
  app.disable('x-powered-by');
  app.use('/.cache', (_req, res) => {
    res.status(404).end();
  });
  app.use(express.raw({type: '*/*', limit: '25mb'}));

  // Brand icon endpoint (cached)
  app.get([ICON_PATH, '/favicon.png', '/vidyagram-logo.png', '/logo.png'], async (_req, res) => {
    try {
      const icon = await getBrandIcon();
      res.setHeader('content-type', icon.contentType);
      res.setHeader('cache-control', 'public, max-age=86400');
      res.send(icon.buffer);
    } catch {
      res.status(502).send('Icon unavailable');
    }
  });

  app.get('/_vg/assets/site-logo-cover-*', async (req, res, next: NextFunction) => {
    if (!/\.(jpg|jpeg|png|webp)$/i.test(req.path)) {
      next();
      return;
    }
    try {
      const icon = await getBrandIcon();
      res.setHeader('content-type', icon.contentType);
      res.setHeader('cache-control', 'public, max-age=86400');
      res.send(icon.buffer);
    } catch {
      res.status(502).send('Icon unavailable');
    }
  });

  app.get(['/_vg/manifest.webmanifest', '/manifest.webmanifest'], (_req, res) => {
    res.setHeader('content-type', 'application/manifest+json; charset=utf-8');
    res.json({
      name: BRAND_NAME,
      short_name: BRAND_NAME,
      description: BRAND_NAME,
      start_url: '/',
      scope: '/',
      display: 'standalone',
      orientation: 'portrait',
      background_color: '#ffffff',
      theme_color: '#5a4bda',
      icons: [
        {src: ICON_PATH, sizes: '192x192', type: 'image/png', purpose: 'any'},
        {src: ICON_PATH, sizes: '512x512', type: 'image/png', purpose: 'any'},
        {src: ICON_PATH, sizes: '512x512', type: 'image/png', purpose: 'maskable'},
      ],
    });
  });

  app.get(['/app', '/app/*'], (_req, res) => {
    res.redirect(302, '/');
  });

  // Direct resilient media proxy (handles .m3u8, .ts, .mp4, .pdf directly from CDNs without draining old site)
  app.get(['/api/media-proxy', '/_vg/api/media-proxy'], async (req, res) => {
    await handleDirectMediaProxy(req, res);
  });

  // Direct Vidyagram student account login / register / session (works even when old website is offline)
  app.get('/api/vg/session', (req, res) => {
    res.setHeader('cache-control', 'no-store');
    const sess = getVgSession(req);
    if (!sess) {
      res.json({linked: false, name: '', userId: ''});
      return;
    }
    res.json({linked: true, name: sess.name, userId: sess.userId});
  });

  app.post('/api/vg/login', async (req, res) => {
    if (!isSafeSameOriginMutation(req)) {
      res.status(403).json({ok: false, error: 'Invalid request origin'});
      return;
    }
    let body: {identifier?: unknown; password?: unknown} = {};
    try {
      body = JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '{}');
    } catch {
      res.status(400).json({ok: false, error: 'Invalid JSON body'});
      return;
    }
    const identifier = String(body.identifier || '').trim();
    const password = String(body.password || '');
    if (!identifier || identifier.length > 150 || !password || password.length > 150) {
      res.status(400).json({ok: false, error: 'Mobile/Email and password are required'});
      return;
    }

    const isPhone = /^\d{10}$/.test(identifier);
    try {
      const loginPayload = isPhone ? {mobile: identifier, password} : {email: identifier, password};
      const directRes = await fetch(`${VG_DIRECT_API}/users/login`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json', Accept: 'application/json'},
        body: JSON.stringify(loginPayload),
        signal: AbortSignal.timeout(12_000),
      });
      const directJson = (await directRes.json().catch(() => null)) as {
        state?: number;
        msg?: string;
        message?: string;
        data?: {token?: string; accessToken?: string; user?: Record<string, unknown>};
        token?: string;
      } | null;

      const token = String(
        directJson?.data?.token || directJson?.data?.accessToken || directJson?.token || ''
      ).trim();
      const userObj = directJson?.data?.user || {};
      const userId = String(userObj._id || userObj.id || '').trim();
      const name = String(userObj.name || userObj.fullName || identifier).trim();

      if (directRes.ok && token) {
        const sid = crypto.randomBytes(32).toString('hex');
        vgSessions.set(sid, {token, userId, name, createdAt: Date.now()});
        setVgSessionCookie(res, sid);
        res.json({ok: true, linked: true, name, userId});
        return;
      }

      if (isPhone && directRes.status >= 500) {
        // Secondary fallback to upstream vg-login if direct backend had transient 5xx
        const upRes = await fetch(buildSafeUpstreamUrl(VG_API_ORIGIN, '/api/public/vg-login'), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            origin: VG_ORIGIN,
            referer: `${VG_ORIGIN}/`,
          },
          body: JSON.stringify({action: 'password', phone: identifier, password}),
          signal: AbortSignal.timeout(12_000),
        }).catch(() => null);
        const upJson = (await upRes?.json().catch(() => null)) as {
          ok?: boolean;
          token?: string;
          userid?: string;
          name?: string;
        } | null;
        if (upRes?.ok && upJson?.ok && upJson?.token) {
          const sid = crypto.randomBytes(32).toString('hex');
          vgSessions.set(sid, {
            token: String(upJson.token),
            userId: String(upJson.userid || ''),
            name: String(upJson.name || identifier),
            createdAt: Date.now(),
          });
          setVgSessionCookie(res, sid);
          res.json({ok: true, linked: true, name: String(upJson.name || identifier), userId: String(upJson.userid || '')});
          return;
        }
      }

      res.status(directRes.status === 401 || directRes.status === 400 ? 401 : 502).json({
        ok: false,
        error: String(directJson?.msg || directJson?.message || 'Invalid mobile/email or password'),
      });
    } catch {
      res.status(502).json({ok: false, error: 'Unable to reach Vidyagram login right now'});
    }
  });

  app.post('/api/vg/register', async (req, res) => {
    if (!isSafeSameOriginMutation(req)) {
      res.status(403).json({ok: false, error: 'Invalid request origin'});
      return;
    }
    let body: {name?: unknown; mobile?: unknown; email?: unknown; password?: unknown} = {};
    try {
      body = JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '{}');
    } catch {
      res.status(400).json({ok: false, error: 'Invalid JSON body'});
      return;
    }
    const name = String(body.name || '').trim();
    const mobile = String(body.mobile || '').trim();
    const email = String(body.email || '').trim();
    const password = String(body.password || '');
    if (!name || name.length > 100 || !password || password.length < 4 || password.length > 150) {
      res.status(400).json({ok: false, error: 'Name, mobile/email, and password (min 4 chars) are required'});
      return;
    }
    try {
      const regRes = await fetch(`${VG_DIRECT_API}/users/register`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json', Accept: 'application/json'},
        body: JSON.stringify({
          name,
          ...(mobile ? {mobile} : {}),
          ...(email ? {email} : {}),
          password,
        }),
        signal: AbortSignal.timeout(12_000),
      });
      const regJson = (await regRes.json().catch(() => null)) as {
        msg?: string;
        message?: string;
        data?: {token?: string; accessToken?: string; user?: Record<string, unknown>};
        token?: string;
      } | null;

      const token = String(
        regJson?.data?.token || regJson?.data?.accessToken || regJson?.token || ''
      ).trim();
      const userObj = regJson?.data?.user || {};
      const userId = String(userObj._id || userObj.id || '').trim();
      if (regRes.ok && token) {
        const sid = crypto.randomBytes(32).toString('hex');
        vgSessions.set(sid, {token, userId, name, createdAt: Date.now()});
        setVgSessionCookie(res, sid);
        res.json({ok: true, linked: true, name, userId});
        return;
      }
      if (regRes.ok) {
        res.json({ok: true, linked: false, name, userId});
        return;
      }
      res.status(regRes.status >= 400 && regRes.status < 500 ? 400 : 502).json({
        ok: false,
        error: String(regJson?.msg || regJson?.message || 'Registration failed'),
      });
    } catch {
      res.status(502).json({ok: false, error: 'Unable to complete registration right now'});
    }
  });

  app.post('/api/vg/logout', (req, res) => {
    if (!isSafeSameOriginMutation(req)) {
      res.status(403).json({ok: false, error: 'Invalid request origin'});
      return;
    }
    const sid = parseCookie(req, VG_COOKIE_NAME);
    if (sid) vgSessions.delete(sid);
    clearVgSessionCookie(res);
    res.json({ok: true, linked: false});
  });

  // Cached + rate-limit-shielded API proxy with origin rotation & stale-if-error fallback
  app.all(['/api/*', '/_vg/api/*'], async (req, res, next: NextFunction) => {
    try {
      const cleanUrl = req.originalUrl.startsWith('/_vg')
        ? req.originalUrl.slice('/_vg'.length)
        : req.originalUrl;

      const servedFromResilientCache = await handleCachedApiRequest(req, res, cleanUrl);
      if (servedFromResilientCache) return;

      const upstreamUrl = buildSafeUpstreamUrl(VG_API_ORIGIN, cleanUrl);
      await proxyRequest(req, res, upstreamUrl, {
        spoofOrigin: VG_ORIGIN,
        spoofReferer: `${VG_ORIGIN}/`,
        transformText: (body, ct) => rewriteApiText(body, ct),
      });
    } catch (err) {
      next(err);
    }
  });

  app.all(['/_serverFn/*', '/_vg/_serverFn/*'], async (req, res, next: NextFunction) => {
    try {
      const isVg = req.originalUrl.startsWith('/_vg') || (req.get('referer') || '').includes('/_vg');
      const cleanUrl = req.originalUrl.startsWith('/_vg')
        ? req.originalUrl.slice('/_vg'.length)
        : req.originalUrl;
      const base = isVg ? VG_ORIGIN : PORTAL_ORIGIN;
      const upstreamUrl = buildSafeUpstreamUrl(base, cleanUrl);
      await proxyRequest(req, res, upstreamUrl, {
        spoofOrigin: base,
        spoofReferer: `${base}/`,
      });
    } catch (err) {
      next(err);
    }
  });

  app.all(['/_vg', '/_vg/*'], async (req, res, next: NextFunction) => {
    if (req.path === '/_vg' && req.method === 'GET') {
      res.redirect(302, '/_vg/');
      return;
    }
    try {
      const stripped = req.originalUrl.slice('/_vg'.length) || '/';
      const upstreamUrl = buildSafeUpstreamUrl(VG_ORIGIN, stripped);
      const filename = upstreamUrl.pathname;
      await proxyRequest(req, res, upstreamUrl, {
        spoofOrigin: VG_ORIGIN,
        spoofReferer: `${VG_ORIGIN}/`,
        transformText: (body, ct) => {
          if (ct.includes('text/html')) return rewriteVgHtml(body);
          if (ct.includes('javascript') || ct.includes('ecmascript')) {
            return rewriteVgJs(body, filename);
          }
          if (ct.includes('text/css')) return rewriteVgCss(body);
          return body;
        },
      });
    } catch (err) {
      next(err);
    }
  });

  app.all('/_portal/*', async (req, res, next: NextFunction) => {
    try {
      const stripped = req.originalUrl.slice('/_portal'.length) || '/';
      const upstreamUrl = buildSafeUpstreamUrl(PORTAL_ORIGIN, stripped);
      const filename = upstreamUrl.pathname;
      await proxyRequest(req, res, upstreamUrl, {
        spoofOrigin: PORTAL_ORIGIN,
        spoofReferer: `${PORTAL_ORIGIN}/`,
        transformText: (body, ct) => {
          if (ct.includes('text/html')) return rewritePortalHtml(body);
          if (ct.includes('javascript') || ct.includes('ecmascript')) {
            return rewritePortalJs(body, filename);
          }
          if (ct.includes('text/css')) return rewritePortalCss(body);
          return body;
        },
      });
    } catch (err) {
      next(err);
    }
  });

  app.all(['/admin', '/owner'], async (req, res, next: NextFunction) => {
    try {
      const upstreamUrl = buildSafeUpstreamUrl(PORTAL_ORIGIN, req.originalUrl);
      await proxyRequest(req, res, upstreamUrl, {
        spoofOrigin: PORTAL_ORIGIN,
        spoofReferer: `${PORTAL_ORIGIN}/`,
        transformText: (body, ct) => {
          if (ct.includes('text/html')) return rewritePortalHtml(body);
          return body;
        },
      });
    } catch (err) {
      next(err);
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const {createServer: createViteServer} = await import('vite');
    const vite = await createViteServer({
      server: {middlewareMode: true},
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir, {index: false}));
    app.get('*', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('App build missing');
      }
    });
  }

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error('[Proxy error]', err instanceof Error ? err.message : err);
    if (!res.headersSent) {
      res.status(502).send('Upstream unavailable');
    }
  });

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`GB STUDY server listening on http://0.0.0.0:${PORT}`);
    void warmInitialBatches();
  });
}

void startServer();
