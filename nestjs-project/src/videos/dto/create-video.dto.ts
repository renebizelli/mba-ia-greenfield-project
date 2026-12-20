import { IsIn, IsInt, IsString, Length, Max, Min } from 'class-validator';
import {
  ALLOWED_VIDEO_MIME_TYPES,
  type AllowedVideoMimeType,
  MAX_VIDEO_SIZE_BYTES,
} from '../videos.constants';

export class CreateVideoDto {
  /** Original file name, shown on download. */
  @IsString()
  @Length(1, 255)
  filename: string;

  /** One of video/mp4, video/webm, video/quicktime. */
  @IsIn(ALLOWED_VIDEO_MIME_TYPES)
  mimeType: AllowedVideoMimeType;

  /** Declared file size in bytes; the server checks it at completion. Max 10 GiB. */
  @IsInt()
  @Min(1)
  @Max(MAX_VIDEO_SIZE_BYTES)
  sizeBytes: number;
}
