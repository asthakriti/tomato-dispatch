import { createSecretKey, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';

const scrypt = promisify(scryptCb) as (p: string, s: Buffer, n: number) => Promise<Buffer>;

// A KeyObject, not the string: jsonwebtoken otherwise tries to parse the secret as a public key on every call.
const key = createSecretKey(Buffer.from(config.jwtSecret));

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export interface Actor { id: string; role: Role }

export const signToken = (a: Actor) =>
  jwt.sign({ role: a.role }, key, { subject: a.id, expiresIn: '7d', algorithm: 'HS256' });

export function verifyToken(token: string): Actor | null {
  try {
    const p = jwt.verify(token, key, { algorithms: ['HS256'] }) as jwt.JwtPayload;
    return { id: p.sub!, role: p.role as Role };
  } catch {
    return null;
  }
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await scrypt(password, salt, 32)).toString('hex')}`;
}

export async function checkPassword(password: string, stored: string): Promise<boolean> {
  const [salt, hash] = stored.split(':') as [string, string];
  return timingSafeEqual(await scrypt(password, Buffer.from(salt, 'hex'), 32), Buffer.from(hash, 'hex'));
}
