import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildSpotifySearchQueries,
  buildSpotifyYtDlpArgs,
  isCompletedStageAudioFile,
  isValidCoverImageFile,
  parseYtDlpProgressLine,
} from '../src/main/social-downloader';

describe('Spotify downloader helpers', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))
    );
  });

  it('parses yt-dlp live download progress lines with speed and ETA', () => {
    expect(
      parseYtDlpProgressLine('[download]  42.5% of    4.00MiB at    1.50MiB/s ETA 00:02')
    ).toEqual({
      pct: 42.5,
      totalBytes: 4 * 1024 * 1024,
      downloadedBytes: Math.round(0.425 * 4 * 1024 * 1024),
      speedBytesPerSec: Math.round(1.5 * 1024 * 1024),
      etaSeconds: 2,
    });

    expect(
      parseYtDlpProgressLine('[download] 100.0% of ~  3.50MiB at  800.00KiB/s ETA 00:00')
    ).toEqual({
      pct: 100,
      totalBytes: Math.round(3.5 * 1024 * 1024),
      downloadedBytes: Math.round(3.5 * 1024 * 1024),
      speedBytesPerSec: 800 * 1024,
      etaSeconds: 0,
    });

    expect(parseYtDlpProgressLine('[youtube] Extracting URL: abc')).toBeNull();
  });

  it('builds prioritized YouTube and SoundCloud fallback search queries', () => {
    expect(buildSpotifySearchQueries('Daft Punk', 'Instant Crush')).toEqual([
      'ytsearch1:Daft Punk - Instant Crush official audio',
      'ytsearch1:Daft Punk - Instant Crush audio',
      'ytsearch1:Daft Punk - Instant Crush',
      'scsearch1:Daft Punk - Instant Crush',
    ]);

    expect(buildSpotifySearchQueries('Unknown Artist', 'Demo Track')).toEqual([
      'ytsearch1:Demo Track official audio',
      'ytsearch1:Demo Track audio',
      'ytsearch1:Demo Track',
      'scsearch1:Demo Track',
    ]);
  });

  it('builds optimized yt-dlp args with chunking, retries, and optional speed limit', () => {
    const fastArgs = buildSpotifyYtDlpArgs({
      query: 'ytsearch1:Artist - Song official audio',
      outputPattern: 'C:\\stage\\raw-0.%(ext)s',
      ffmpegPath: 'C:\\bin\\ffmpeg.exe',
      limitRateBytesPerSec: null,
    });
    expect(fastArgs).toContain('--newline');
    expect(fastArgs).toContain('--progress');
    expect(fastArgs).toContain('--socket-timeout');
    expect(fastArgs).toContain('--retries');
    expect(fastArgs).toContain('--fragment-retries');
    expect(fastArgs).toContain('--http-chunk-size');
    expect(fastArgs).toContain('2M');
    expect(fastArgs).toContain('--concurrent-fragments');
    expect(fastArgs).toContain('4');
    expect(fastArgs).toContain('--ffmpeg-location');
    expect(fastArgs).not.toContain('--limit-rate');

    const cappedArgs = buildSpotifyYtDlpArgs({
      query: 'scsearch1:Artist - Song',
      outputPattern: 'C:\\stage\\raw-1.%(ext)s',
      ffmpegPath: null,
      limitRateBytesPerSec: 256 * 1024,
    });
    expect(cappedArgs).toContain('--limit-rate');
    expect(cappedArgs).toContain(String(256 * 1024));
    expect(cappedArgs).toContain('--concurrent-fragments');
    expect(cappedArgs).toContain('1');
    expect(cappedArgs).not.toContain('--http-chunk-size');
    expect(cappedArgs).not.toContain('--ffmpeg-location');
  });

  it('filters incomplete yt-dlp stage files correctly', () => {
    expect(isCompletedStageAudioFile('raw-1.webm', 'raw-1')).toBe(true);
    expect(isCompletedStageAudioFile('raw-1.m4a', 'raw-1')).toBe(true);
    expect(isCompletedStageAudioFile('raw-1.webm.part', 'raw-1')).toBe(false);
    expect(isCompletedStageAudioFile('raw-1.webm.ytdl', 'raw-1')).toBe(false);
    expect(isCompletedStageAudioFile('raw-1.temp', 'raw-1')).toBe(false);
    expect(isCompletedStageAudioFile('raw-1.tmp', 'raw-1')).toBe(false);
    expect(isCompletedStageAudioFile('raw-10.webm', 'raw-1')).toBe(false);
  });

  it('validates cover art image magic bytes and rejects HTML or tiny files', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myload-cover-test-'));
    tempDirs.push(dir);

    const validJpg = path.join(dir, 'ok.jpg');
    const jpgBuf = Buffer.alloc(512, 0);
    jpgBuf[0] = 0xff;
    jpgBuf[1] = 0xd8;
    jpgBuf[2] = 0xff;
    await fs.writeFile(validJpg, jpgBuf);
    expect(isValidCoverImageFile(validJpg)).toBe(true);

    const validPng = path.join(dir, 'ok.png');
    const pngBuf = Buffer.alloc(512, 0);
    pngBuf[0] = 0x89;
    pngBuf[1] = 0x50;
    pngBuf[2] = 0x4e;
    pngBuf[3] = 0x47;
    await fs.writeFile(validPng, pngBuf);
    expect(isValidCoverImageFile(validPng)).toBe(true);

    const htmlFile = path.join(dir, 'error.jpg');
    await fs.writeFile(htmlFile, '<!DOCTYPE html><html>'.repeat(30));
    expect(isValidCoverImageFile(htmlFile)).toBe(false);

    const tinyFile = path.join(dir, 'tiny.jpg');
    await fs.writeFile(tinyFile, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    expect(isValidCoverImageFile(tinyFile)).toBe(false);
  });
});
