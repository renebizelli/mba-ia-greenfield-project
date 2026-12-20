/** Upload acceptance policy (TD-10). */
export const MAX_VIDEO_SIZE_BYTES = 10 * 1024 ** 3; // 10 GiB
export const UPLOAD_PART_SIZE_BYTES = 64 * 1024 ** 2; // 64 MiB → ≤ 160 parts for 10 GiB
export const MAX_PARTS_PER_PRESIGN_REQUEST = 100;
export const ALLOWED_VIDEO_MIME_TYPES = [
  'video/mp4',
  'video/webm',
  'video/quicktime',
] as const;

/** Lifetime of presigned GET URLs handed to the browser (stream, download, thumbnail). */
export const PLAYBACK_URL_TTL_SECONDS = 3600;

export type AllowedVideoMimeType = (typeof ALLOWED_VIDEO_MIME_TYPES)[number];

export const originalStorageKey = (videoId: string) =>
  `videos/${videoId}/original`;
export const thumbnailStorageKey = (videoId: string) =>
  `thumbnails/${videoId}.jpg`;
