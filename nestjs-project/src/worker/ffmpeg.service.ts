import { Injectable } from '@nestjs/common';
import { spawn } from 'child_process';

export interface ProbeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  duration?: string;
}

export interface ProbeResult {
  format: { duration?: string; format_name?: string };
  streams: ProbeStream[];
}

/** A non-zero exit of ffprobe/ffmpeg, with the tail of stderr. */
export class FfmpegError extends Error {
  constructor(
    public readonly command: string,
    public readonly exitCode: number | null,
    public readonly stderr: string,
  ) {
    super(
      `${command} exited with code ${exitCode}: ${stderr.trim().split('\n').slice(-3).join(' | ')}`,
    );
    this.name = 'FfmpegError';
  }
}

const RUN_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_STDERR_CHARS = 4000;

/**
 * Thin wrapper over the ffprobe/ffmpeg binaries (TD-05): spawn, no shell, no
 * extra library. Inputs are presigned HTTP URLs, so the file is never copied
 * to local disk.
 */
@Injectable()
export class FfmpegService {
  async probe(url: string): Promise<ProbeResult> {
    const stdout = await run('ffprobe', [
      '-v',
      'error',
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      url,
    ]);
    return JSON.parse(stdout.toString('utf8')) as ProbeResult;
  }

  /** One JPEG frame at `atSeconds`, scaled to at most 1280 px wide. */
  extractFrame(url: string, atSeconds: number): Promise<Buffer> {
    return run('ffmpeg', [
      '-v',
      'error',
      '-ss',
      atSeconds.toFixed(3),
      '-i',
      url,
      '-frames:v',
      '1',
      '-vf',
      "scale='min(1280,iw)':-2",
      '-f',
      'image2',
      '-c:v',
      'mjpeg',
      'pipe:1',
    ]);
  }
}

function run(command: string, args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), RUN_TIMEOUT_MS);

    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-MAX_STDERR_CHARS);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new FfmpegError(command, code, stderr));
    });
  });
}
