/** Shared by the API (producer) and the video worker (consumer). */
export const VIDEO_PROCESSING_QUEUE = 'video-processing';

export const VIDEO_PROCESS_JOB = 'video.process';
export const VIDEO_CLEANUP_STALE_DRAFTS_JOB = 'video.cleanup-stale-drafts';

/** Drafts whose upload never completed are removed after this age. */
export const STALE_DRAFT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const STALE_DRAFT_CLEANUP_EVERY_MS = 60 * 60 * 1000;

export const VIDEO_PROCESS_ATTEMPTS = 3;
export const VIDEO_PROCESS_BACKOFF_DELAY_MS = 30_000;

export interface VideoProcessJobData {
  videoId: string;
}
