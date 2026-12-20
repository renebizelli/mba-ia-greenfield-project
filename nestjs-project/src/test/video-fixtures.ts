import { spawnSync } from 'child_process';

/**
 * Builds a short MP4 (H.264 test pattern + AAC tone) with the ffmpeg binary,
 * so the repo does not need a binary fixture. Needs ffmpeg in the container.
 */
export function makeTestMp4(seconds = 2, width = 320, height = 240): Buffer {
  const result = spawnSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      `testsrc=duration=${seconds}:size=${width}x${height}:rate=25`,
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:duration=${seconds}`,
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      '-movflags',
      'frag_keyframe+empty_moov',
      '-f',
      'mp4',
      'pipe:1',
    ],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  if (result.status !== 0) {
    throw new Error(`ffmpeg fixture failed: ${result.stderr.toString()}`);
  }
  return result.stdout;
}
