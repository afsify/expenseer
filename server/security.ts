import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

const cost = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, cost, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return 'scrypt-v1:' + salt.toString('hex') + ':' + (await derive(password, salt)).toString('hex');
}

export async function verifyPassword(password: string, stored?: string): Promise<boolean> {
  const valid = /^scrypt-v1:([a-f0-9]{32}):([a-f0-9]{128})$/.exec(stored ?? '');
  const expected = Buffer.from(valid?.[2] ?? '00'.repeat(64), 'hex');
  const actual = await derive(password, Buffer.from(valid?.[1] ?? '00'.repeat(16), 'hex'));
  return timingSafeEqual(expected, actual) && Boolean(valid);
}

export const tokenPattern = /^[a-f0-9]{64}$/;
export const newToken = () => randomBytes(32).toString('hex');
export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

export function matchesToken(actual: string | undefined, expected: string): boolean {
  return Boolean(actual && tokenPattern.test(actual) && tokenPattern.test(expected)
    && timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex')));
}

export function readSessionCookie(value: string | undefined): string | undefined {
  const parts = (value ?? '').split(';').map(part => part.trim()).filter(part => part.startsWith('expenseer_session='));
  const token = parts[0]?.slice('expenseer_session='.length);
  return parts.length === 1 && token && tokenPattern.test(token) ? token : undefined;
}

export function mayIssueLocalToken(localTest: boolean, email: string): boolean {
  return localTest && email.endsWith('@example.test');
}

export function fixedWindow(limit: number, windowMs: number, maximumKeys = 2000) {
  const windows = new Map<string, { count: number; expiry: number }>();
  return (key: string, now = Date.now()): boolean => {
    const current = windows.get(key);
    if (current && current.expiry > now) {
      current.count += 1;
      return current.count <= limit;
    }
    if (windows.size >= maximumKeys) {
      for (const [otherKey, value] of windows) {
        if (value.expiry <= now) windows.delete(otherKey);
      }
      if (windows.size >= maximumKeys) return false;
    }
    windows.set(key, { count: 1, expiry: now + windowMs });
    return true;
  };
}