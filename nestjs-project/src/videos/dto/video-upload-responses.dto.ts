import { VideoStatus } from '../entities/video.entity';

export class UploadSessionDto {
  uploadId: string;
  /** Part size in bytes chosen by the server (64 MiB). */
  partSize: number;
  partCount: number;
}

export class CreatedVideoDto {
  id: string;
  shortId: string;
  status: VideoStatus;
  upload: UploadSessionDto;
}

export class PresignedPartDto {
  partNumber: number;
  /** Presigned UploadPart URL; PUT the part bytes here and keep the ETag. */
  url: string;
}

export class PresignedPartsDto {
  parts: PresignedPartDto[];
}

export class VideoStatusDto {
  id: string;
  shortId: string;
  status: VideoStatus;
}

export class VideoDetailsDto {
  id: string;
  shortId: string;
  status: VideoStatus;
  failureReason: string | null;
  originalFilename: string;
  mimeType: string;
  sizeBytes: number;
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  /** Presigned thumbnail URL, null until processing makes the thumbnail. */
  thumbnailUrl: string | null;
  createdAt: Date;
}

export class PlaybackUrlDto {
  /** Presigned storage URL; open it directly (no redirect). */
  url: string;
  expiresAt: Date;
}
