/** Abuse protection for the public parse endpoints, which spend the OpenAI key. */
import { isIP } from 'node:net';
import type { Express, Request, RequestHandler } from 'express';
import cors from 'cors';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';

// "localhost" matches any local port; "null" is a locally opened HTML file.
const DEFAULT_ORIGINS = 'https://tablesomm.onrender.com,https://alexroqueta.github.io,localhost,null';
const LOCAL_RE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

export function originAllowed(origin: string): boolean {
  const list = (process.env.CORS_ALLOWED_ORIGINS || DEFAULT_ORIGINS)
    .split(',')
    .map((s) => s.trim().replace(/\/$/, ''))
    .filter(Boolean);
  return list.includes(origin) || (list.includes('localhost') && LOCAL_RE.test(origin));
}

/**
 * Render serves traffic through Cloudflare and its own router, and keeps any
 * client-written X-Forwarded-For, so prefer the header Cloudflare sets itself.
 */
export function clientKey(req: Request): string {
  const cf = process.env.RENDER ? req.header('cf-connecting-ip') : undefined;
  const ip = cf && isIP(cf) ? cf : req.ip;
  return ip ? ipKeyGenerator(ip) : 'unknown';
}

function num(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function applyCors(app: Express): void {
  const hops = process.env.TRUST_PROXY ?? (process.env.RENDER ? '3' : '0');
  app.set('trust proxy', Number(hops) || 0);
  app.use(cors({ origin: (origin, done) => done(null, !origin || originAllowed(origin)) }));
  // CORS alone does not stop a multipart POST from being executed, so refuse it.
  app.use((req, res, next) => {
    const origin = req.header('origin');
    if (req.method === 'POST' && origin && !originAllowed(origin)) {
      res.status(403).json({ error: 'This website is not allowed to use the parser.' });
      return;
    }
    next();
  });
}

export function parseLimiters(): RequestHandler[] {
  const handler: RequestHandler = (_req, res) => {
    res.status(429).json({ error: 'Too many uploads. Please wait a few minutes and try again.' });
  };
  const shared = { standardHeaders: 'draft-7' as const, legacyHeaders: false, handler };
  return [
    rateLimit({
      ...shared,
      windowMs: num('RATE_LIMIT_WINDOW_MS', 15 * 60_000),
      limit: num('RATE_LIMIT_MAX', 20),
      keyGenerator: clientKey
    }),
    // Backstop across all addresses.
    rateLimit({
      ...shared,
      windowMs: 60 * 60_000,
      limit: num('RATE_LIMIT_GLOBAL_PER_HOUR', 150),
      keyGenerator: () => 'global'
    })
  ];
}

export type UploadKind = 'pdf' | 'png' | 'jpeg' | 'webp' | 'gif';

/** Identify an upload from its bytes; names and declared types are ignored. */
export function sniffUpload(buffer: Buffer): UploadKind | null {
  const ascii = (a: number, b: number) => buffer.subarray(a, b).toString('latin1');
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return 'png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpeg';
  if (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a') return 'gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
  if (ascii(0, 1024).includes('%PDF-')) return 'pdf';
  return null;
}
