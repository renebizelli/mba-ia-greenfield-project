import { generateShortId, SHORT_ID_LENGTH } from './short-id.util';

describe('generateShortId', () => {
  it('should return an 11-character id', () => {
    expect(generateShortId()).toHaveLength(SHORT_ID_LENGTH);
    expect(SHORT_ID_LENGTH).toBe(11);
  });

  it('should only use the base64url alphabet', () => {
    for (let i = 0; i < 200; i++) {
      expect(generateShortId()).toMatch(/^[A-Za-z0-9_-]{11}$/);
    }
  });

  it('should return different ids on consecutive calls', () => {
    const ids = new Set(Array.from({ length: 1000 }, () => generateShortId()));
    expect(ids.size).toBe(1000);
  });
});
