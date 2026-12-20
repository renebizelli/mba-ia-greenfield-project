import { randomBytes } from 'crypto';

export const SHORT_ID_LENGTH = 11;

/**
 * Random public id for video URLs: 8 random bytes (64 bits) in base64url,
 * cut to 11 characters. Uniqueness is guaranteed by the DB constraint; the
 * caller retries on the rare collision.
 */
export function generateShortId(): string {
  return randomBytes(8).toString('base64url').slice(0, SHORT_ID_LENGTH);
}
