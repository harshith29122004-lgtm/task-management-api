import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { SignJWT, jwtVerify } from 'jose';

const derive = promisify(scrypt);
const options = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
export const dummyHash = '0'.repeat(32) + ':' + '0'.repeat(64);

export async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const digest = await derive(password, salt, 32, options);
  return salt + ':' + digest.toString('hex');
}

export async function verifyPassword(password, storedHash) {
  const [salt, digest] = storedHash.split(':');
  const candidate = await derive(password, salt, 32, options);
  return timingSafeEqual(candidate, Buffer.from(digest, 'hex'));
}

export function tokens(secret) {
  const key = new TextEncoder().encode(secret);
  const issuer = 'task-management-api';
  const audience = 'task-management-client';

  return {
    sign(userId) {
      return new SignJWT({})
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
        .setSubject(userId).setIssuer(issuer).setAudience(audience)
        .setIssuedAt().setExpirationTime('15m').sign(key);
    },
    async verify(token) {
      const { payload } = await jwtVerify(token, key, {
        algorithms: ['HS256'], issuer, audience, requiredClaims: ['sub', 'exp', 'iat'],
      });
      return payload.sub;
    },
  };
}
