import { randomBytes, scrypt, scryptSync, timingSafeEqual } from 'crypto';

/**
 * Password hashing with Node's built-in scrypt (no native dependency).
 *
 * Encoded format: `scrypt:<N>:<r>:<p>:<salt>:<hash>` with base64url salt/hash.
 * ':' is used as separator (not '$') so the value survives .env files,
 * docker compose interpolation and YAML without escaping.
 */
const PREFIX = 'scrypt';
const DEFAULT_PARAMS = { N: 32768, r: 8, p: 1 };
const KEY_LENGTH = 64;
const SALT_LENGTH = 16;
const MAX_N = 1 << 20;

interface ParsedHash {
  N: number;
  r: number;
  p: number;
  salt: Buffer;
  hash: Buffer;
}

const normalize = (password: string) => password.normalize('NFKC');

// scrypt needs roughly 128 * N * r bytes; give it a little headroom.
const maxmem = (N: number, r: number) => 128 * N * r + 1024 * 1024;

export function hashPasswordSync(password: string): string {
  const { N, r, p } = DEFAULT_PARAMS;
  const salt = randomBytes(SALT_LENGTH);
  const hash = scryptSync(normalize(password), salt, KEY_LENGTH, {
    N,
    r,
    p,
    maxmem: maxmem(N, r),
  });
  return [
    PREFIX,
    N,
    r,
    p,
    salt.toString('base64url'),
    hash.toString('base64url'),
  ].join(':');
}

export function parsePasswordHash(encoded: string): ParsedHash | null {
  if (typeof encoded !== 'string') return null;
  const parts = encoded.split(':');
  if (parts.length !== 6 || parts[0] !== PREFIX) return null;

  const [N, r, p] = parts.slice(1, 4).map((v) => Number(v));
  const salt = Buffer.from(parts[4], 'base64url');
  const hash = Buffer.from(parts[5], 'base64url');

  const isPowerOfTwo = Number.isInteger(N) && N > 1 && (N & (N - 1)) === 0;
  if (!isPowerOfTwo || N > MAX_N) return null;
  if (!Number.isInteger(r) || r < 1 || !Number.isInteger(p) || p < 1) {
    return null;
  }
  if (salt.length < 8 || hash.length < 16) return null;

  return { N, r, p, salt, hash };
}

export function verifyPassword(
  password: string,
  encoded: string,
): Promise<boolean> {
  const parsed = parsePasswordHash(encoded);
  if (!parsed) return Promise.resolve(false);

  const { N, r, p, salt, hash } = parsed;
  return new Promise((resolve) => {
    scrypt(
      normalize(password),
      salt,
      hash.length,
      { N, r, p, maxmem: maxmem(N, r) },
      (err, derived) => resolve(!err && timingSafeEqual(derived, hash)),
    );
  });
}
