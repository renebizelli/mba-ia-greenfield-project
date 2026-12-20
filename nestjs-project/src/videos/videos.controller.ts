import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import type { JwtPayload } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { ApiErrorEnvelope } from '../common/openapi/api-error-envelope.dto';
import { CompleteUploadDto } from './dto/complete-upload.dto';
import { CreateVideoDto } from './dto/create-video.dto';
import { PresignPartsDto } from './dto/presign-parts.dto';
import {
  CreatedVideoDto,
  PlaybackUrlDto,
  PresignedPartsDto,
  VideoDetailsDto,
  VideoStatusDto,
} from './dto/video-upload-responses.dto';
import { VideosService } from './videos.service';

const errorSchema = { $ref: getSchemaPath(ApiErrorEnvelope) };

@ApiTags('videos')
@ApiBearerAuth('access-token')
@ApiResponse({
  status: 401,
  description: 'Missing or invalid access token',
  schema: errorSchema,
})
@Controller('videos')
export class VideosController {
  constructor(private readonly videosService: VideosService) {}

  @Post()
  @ApiOperation({
    summary: 'Start a video upload',
    description:
      'Creates the video as draft and opens a multipart upload in storage. ' +
      'The client then asks for part URLs and uploads the parts directly to storage.',
  })
  @ApiResponse({ status: 201, type: CreatedVideoDto })
  @ApiResponse({
    status: 400,
    description: 'Validation failed (size above 10 GiB, mime type not allowed)',
    schema: errorSchema,
  })
  async create(
    @CurrentUser() user: JwtPayload,
    @Body() dto: CreateVideoDto,
  ): Promise<CreatedVideoDto> {
    const { video, upload } = await this.videosService.createDraft(
      user.sub,
      dto,
    );
    return {
      id: video.id,
      shortId: video.short_id,
      status: video.status,
      upload,
    };
  }

  @Post(':shortId/upload/parts')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Get presigned URLs for upload parts' })
  @ApiResponse({ status: 200, type: PresignedPartsDto })
  @ApiResponse({
    status: 400,
    description: 'Validation failed',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 404,
    description: 'VIDEO_NOT_FOUND',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 409,
    description: 'VIDEO_NOT_UPLOADABLE',
    schema: errorSchema,
  })
  async presignParts(
    @CurrentUser() user: JwtPayload,
    @Param('shortId') shortId: string,
    @Body() dto: PresignPartsDto,
  ): Promise<PresignedPartsDto> {
    const parts = await this.videosService.presignParts(
      user.sub,
      shortId,
      dto.partNumbers,
    );
    return { parts };
  }

  @Post(':shortId/upload/complete')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Complete the upload',
    description:
      'Closes the multipart upload, checks the stored size and starts processing.',
  })
  @ApiResponse({ status: 200, type: VideoStatusDto })
  @ApiResponse({
    status: 400,
    description: 'Validation failed',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 404,
    description: 'VIDEO_NOT_FOUND',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 409,
    description: 'VIDEO_NOT_UPLOADABLE',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 422,
    description: 'UPLOAD_INCOMPLETE or UPLOAD_SIZE_MISMATCH',
    schema: errorSchema,
  })
  async complete(
    @CurrentUser() user: JwtPayload,
    @Param('shortId') shortId: string,
    @Body() dto: CompleteUploadDto,
  ): Promise<VideoStatusDto> {
    const video = await this.videosService.completeUpload(
      user.sub,
      shortId,
      dto.parts,
    );
    return { id: video.id, shortId: video.short_id, status: video.status };
  }

  @Delete(':shortId/upload')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Cancel a draft upload' })
  @ApiResponse({ status: 204, description: 'Upload cancelled' })
  @ApiResponse({
    status: 404,
    description: 'VIDEO_NOT_FOUND',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 409,
    description: 'VIDEO_NOT_UPLOADABLE',
    schema: errorSchema,
  })
  async abort(
    @CurrentUser() user: JwtPayload,
    @Param('shortId') shortId: string,
  ): Promise<void> {
    await this.videosService.abortUpload(user.sub, shortId);
  }

  @Get(':shortId')
  @ApiOperation({ summary: 'Get a video and its processing status' })
  @ApiResponse({ status: 200, type: VideoDetailsDto })
  @ApiResponse({
    status: 404,
    description: 'VIDEO_NOT_FOUND',
    schema: errorSchema,
  })
  async findOne(
    @CurrentUser() user: JwtPayload,
    @Param('shortId') shortId: string,
  ): Promise<VideoDetailsDto> {
    const video = await this.videosService.findOwned(user.sub, shortId);
    return {
      id: video.id,
      shortId: video.short_id,
      status: video.status,
      failureReason: video.failure_reason,
      originalFilename: video.original_filename,
      mimeType: video.mime_type,
      sizeBytes: video.size_bytes,
      durationSeconds: video.duration_seconds,
      width: video.width,
      height: video.height,
      thumbnailUrl: await this.videosService.getThumbnailUrl(video),
      createdAt: video.created_at,
    };
  }

  @Get(':shortId/stream')
  @ApiOperation({
    summary: 'Get a URL to play the video',
    description:
      'Returns a presigned storage URL in JSON (no redirect). Storage supports Range requests (206).',
  })
  @ApiResponse({ status: 200, type: PlaybackUrlDto })
  @ApiResponse({
    status: 404,
    description: 'VIDEO_NOT_FOUND',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 409,
    description: 'VIDEO_NOT_READY',
    schema: errorSchema,
  })
  stream(
    @CurrentUser() user: JwtPayload,
    @Param('shortId') shortId: string,
  ): Promise<PlaybackUrlDto> {
    return this.videosService.getStreamUrl(user.sub, shortId);
  }

  @Get(':shortId/download')
  @ApiOperation({
    summary: 'Get a URL to download the original file',
    description:
      'Returns a presigned storage URL in JSON (no redirect) that answers with Content-Disposition: attachment.',
  })
  @ApiResponse({ status: 200, type: PlaybackUrlDto })
  @ApiResponse({
    status: 404,
    description: 'VIDEO_NOT_FOUND',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 409,
    description: 'VIDEO_NOT_READY',
    schema: errorSchema,
  })
  download(
    @CurrentUser() user: JwtPayload,
    @Param('shortId') shortId: string,
  ): Promise<PlaybackUrlDto> {
    return this.videosService.getDownloadUrl(user.sub, shortId);
  }
}
