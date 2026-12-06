import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { classifyFileName } from '../shared/categories';
import { sanitizeFileName } from '../shared/constants';
import type { DownloadItem, ProbeResult, SegmentInfo } from '../shared/types';
import {
  formatDownloadError,
  isNonRetryableSystemError,
  validateSaveDirectory,
} from './fs-validation';
import type { LogManager } from './logger';
import {
  isPathInsideDir,
  sanitizeOutgoingHeaders,
  stripUnsafeRedirectHeaders,
  validateHttpOrHttpsUrl,
} from './security';
import type { TokenBucket } from './throttle';

const MAX_REDIRECTS = 10;
export const REQUEST_TIMEOUT_MS = 10000;
const WRITE_BUFFER_BYTES = 128 * 1024;
const WRITE_FLUSH_INTERVAL_MS = 120;
const MAX_HTTP_CONNECTIONS = 32;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

export interface HttpProbeResponse {
  finalUrl: string;
  statusCode: number;
  headers: http.IncomingHttpHeaders;
}

export interface HttpStreamResponse {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  stream: AsyncIterable<Buffer | string>;
  destroy: () => void;
}

export interface ElectronNetAdapter {
  probe: (
    url: string,
    headers: Record<string, string>
  ) => Promise<HttpProbeResponse>;
  openStream: (
    url: string,
    headers: Record<string, string>,
    signal: AbortSignal
  ) => Promise<HttpStreamResponse>;
  fetchBuffer: (
    url: string,
    headers: Record<string, string>,
    maxBytes: number
  ) => Promise<{ buffer: Buffer; finalUrl: string; headers: http.IncomingHttpHeaders }>;
}

export function buildBrowserHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    'User-Agent': USER_AGENT,
    Accept: '*/*',
    'Accept-Language': 'en-US,en;q=0.9',
    'Accept-Encoding': 'identity',
    ...extra,
  };
}

const CONTENT_TYPE_EXTENSIONS: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'application/x-7z-compressed': '.7z',
  'application/x-rar-compressed': '.rar',
  'application/gzip': '.gz',
  'application/x-bittorrent': '.torrent',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/x-matroska': '.mkv',
  'text/plain': '.txt',
  'application/json': '.json',
};

export interface HttpRunOptions {
  connections: number;
  maxRetries: number;
  requestTimeoutMs?: number;
  duplicateOverride?: 'auto-rename' | 'overwrite';
  duplicatePolicy: 'auto-rename' | 'overwrite' | 'ask';
  cacheDir?: string;
  reservedPaths?: Set<string>;
  throttleOverride?: TokenBucket;
  verifySourceBeforeResume?: boolean;
  onRefreshSource?: (
    item: DownloadItem,
    reason: string
  ) => Promise<{ url: string; probe: ProbeResult; requestHeaders?: Record<string, string> } | null>;
  onProgress: (patch: Partial<DownloadItem>) => void;
  onComplete: (finalPath: string, totalBytes: number) => void;
  onError: (message: string) => void;
}

interface ActiveTask {
  controller: AbortController;
  requests: Set<http.ClientRequest>;
  stoppedByUser: boolean;
  useElectronNet: boolean;
  completion: Promise<void>;
}

export class HttpDownloadEngine {
  private readonly throttle: TokenBucket;
  private readonly logger: LogManager;
  private readonly electronNet?: ElectronNetAdapter;
  private readonly electronNetPreferredUrls = new Set<string>();
  private readonly activeTasks = new Map<string, ActiveTask>();
  private readonly httpAgent = new http.Agent({ keepAlive: false, maxSockets: 128 });
  private readonly httpsAgent = new https.Agent({ keepAlive: false, maxSockets: 128 });

  constructor(
    throttle: TokenBucket,
    logger: LogManager,
    opts?: { electronNet?: ElectronNetAdapter }
  ) {
    this.throttle = throttle;
    this.logger = logger;
    this.electronNet = opts?.electronNet;
  }

  async probeUrl(
    rawUrl: string,
    requestHeaders?: Record<string, string>,
    timeoutMs = REQUEST_TIMEOUT_MS
  ): Promise<ProbeResult> {
    const parsed = validateHttpOrHttpsUrl(rawUrl);
    const probeBaseHeaders = sanitizeOutgoingHeaders(requestHeaders);
    let headResult: HttpProbeResponse | null = null;

    try {
      headResult = await this.performProbeRequest(
        parsed.toString(),
        'HEAD',
        probeBaseHeaders,
        0,
        timeoutMs
      );
    } catch {
      headResult = null;
    }

    const headLength = headResult ? parseContentLength(headResult.headers['content-length']) : null;
    const needsRangeProbe =
      !headResult ||
      headResult.statusCode === 405 ||
      headResult.statusCode === 501 ||
      headResult.statusCode === 400 ||
      headResult.statusCode === 403 ||
      headLength === null;

    let finalInfo = headResult;
    let rangeRejected = false;

    if (needsRangeProbe) {
      try {
        const rangeInfo = await this.performProbeRequest(
          parsed.toString(),
          'GET',
          {
            ...probeBaseHeaders,
            Range: 'bytes=0-0',
          },
          0,
          timeoutMs
        );
        if (rangeInfo.statusCode === 403 || rangeInfo.statusCode === 416) {
          rangeRejected = true;
        }
        finalInfo = rangeInfo;
      } catch (err) {
        if (!headResult) {
          if (!this.electronNet) throw err;
        }
      }
    }

    if (
      !finalInfo ||
      finalInfo.statusCode === 403 ||
      finalInfo.statusCode === 416 ||
      finalInfo.statusCode === 400
    ) {
      try {
        const plainGet = await this.performProbeRequest(
          parsed.toString(),
          'GET',
          probeBaseHeaders,
          0,
          timeoutMs
        );
        if (!finalInfo || plainGet.statusCode < 400) {
          finalInfo = plainGet;
        }
      } catch {
      }
    }

    if ((!finalInfo || finalInfo.statusCode === 403) && this.electronNet) {
      try {
        const electronProbe = await raceWithTimeout(
          this.electronNet.probe(parsed.toString(), buildBrowserHeaders(probeBaseHeaders)),
          timeoutMs,
          'Probe timed out'
        );
        if (electronProbe.statusCode < 400) {
          finalInfo = electronProbe;
          rangeRejected = false;
          this.electronNetPreferredUrls.add(rawUrl);
          this.electronNetPreferredUrls.add(electronProbe.finalUrl);
        }
      } catch {
      }
    }

    if (!finalInfo) {
      throw new LinkRefreshableError('Connection timed out or unable to reach remote server');
    }

    if (finalInfo.statusCode >= 400) {
      throw new HttpStatusError(finalInfo.statusCode, `Server responded with HTTP ${finalInfo.statusCode}`);
    }

    const headers = finalInfo.headers;
    const contentRange = parseContentRangeTotal(headers['content-range']);
    const contentLength = parseContentLength(headers['content-length']);
    const totalBytes =
      finalInfo.statusCode === 206
        ? contentRange
        : contentLength;

    const acceptRanges = String(headers['accept-ranges'] ?? '').toLowerCase();
    const resumeSupported =
      !rangeRejected && (finalInfo.statusCode === 206 || acceptRanges.includes('bytes'));

    const fileName = extractFileName(
      headers['content-disposition'],
      finalInfo.finalUrl,
      headers['content-type']
    );

    return {
      kind: 'http',
      source: rawUrl,
      finalUrl: finalInfo.finalUrl,
      fileName,
      totalBytes,
      resumeSupported,
      category: classifyFileName(fileName, 'http'),
    };
  }

  async fetchBuffer(
    rawUrl: string,
    requestHeaders?: Record<string, string>,
    maxBytes = 12 * 1024 * 1024,
    timeoutMs = REQUEST_TIMEOUT_MS
  ): Promise<{ buffer: Buffer; finalUrl: string; headers: http.IncomingHttpHeaders }> {
    const parsed = validateHttpOrHttpsUrl(rawUrl);
    const cleanHeaders = sanitizeOutgoingHeaders(requestHeaders);

    try {
      return await this.fetchBufferNode(
        parsed.toString(),
        buildBrowserHeaders(cleanHeaders),
        maxBytes,
        0,
        timeoutMs
      );
    } catch (err) {
      if (this.electronNet && err instanceof HttpStatusError && err.statusCode === 403) {
        return this.electronNet.fetchBuffer(
          parsed.toString(),
          buildBrowserHeaders(cleanHeaders),
          maxBytes
        );
      }
      if (this.electronNet && !(err instanceof HttpStatusError)) {
        return this.electronNet.fetchBuffer(
          parsed.toString(),
          buildBrowserHeaders(cleanHeaders),
          maxBytes
        );
      }
      throw err;
    }
  }

  async start(item: DownloadItem, opts: HttpRunOptions): Promise<void> {
    if (this.activeTasks.has(item.id)) return;

    const timeoutMs = Math.max(100, opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS);
    let resolveCompletion!: () => void;
    const completion = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });
    const task: ActiveTask = {
      controller: new AbortController(),
      requests: new Set(),
      stoppedByUser: false,
      useElectronNet: this.electronNetPreferredUrls.has(item.source),
      completion,
    };
    this.activeTasks.set(item.id, task);

    let handle: fs.promises.FileHandle | null = null;

    try {
      const initialDirCheck = await validateSaveDirectory(item.saveDir, item.totalBytes);
      if (!initialDirCheck.valid) {
        throw new Error(initialDirCheck.error || 'Invalid download folder');
      }

      const activeCacheDir = opts.cacheDir?.trim() ? path.resolve(opts.cacheDir.trim()) : null;
      if (activeCacheDir) {
        const cacheDirCheck = await validateSaveDirectory(activeCacheDir, item.totalBytes);
        if (!cacheDirCheck.valid) {
          throw new Error(cacheDirCheck.error || 'Invalid download cache folder');
        }
        await fs.promises.mkdir(activeCacheDir, { recursive: true });
      }

      await fs.promises.mkdir(item.saveDir, { recursive: true });

      let currentSource = item.source;
      let currentHeaders = item.requestHeaders;
      let targetUrl = item.source;
      let totalBytes = item.totalBytes;
      let resumeSupported = item.resumeSupported;
      let resolvedName = item.name;
      let refreshAttempted = false;
      let progressBaselineBytes = item.downloadedBytes;

      const tryRefreshSource = async (
        reason: string,
        snapshotBytes: number,
        snapshotSegments: SegmentInfo[]
      ) => {
        if (
          !opts.onRefreshSource ||
          refreshAttempted ||
          task.stoppedByUser ||
          task.controller.signal.aborted
        ) {
          return null;
        }
        refreshAttempted = true;
        opts.onProgress({
          status: 'probing',
          downloadSpeed: 0,
          etaSeconds: null,
          errorMessage: undefined,
        });
        this.logger.warn(
          'HTTP',
          `Timeout or expired link (${reason}); refreshing source for ${resolvedName || item.name}`,
          item.id
        );
        const refreshed = await opts.onRefreshSource(
          {
            ...item,
            source: currentSource,
            totalBytes,
            downloadedBytes: snapshotBytes,
            segments: cloneSegments(snapshotSegments),
          },
          reason
        );
        if (!refreshed || task.stoppedByUser || task.controller.signal.aborted) {
          return null;
        }
        currentSource = refreshed.url;
        if (refreshed.requestHeaders) {
          currentHeaders = refreshed.requestHeaders;
        }
        opts.onProgress({
          source: refreshed.url,
          status: 'probing',
          errorMessage: undefined,
        });
        return refreshed;
      };

      let forceResetExistingPart = false;
      if (totalBytes === null || item.segments.length === 0 || opts.verifySourceBeforeResume) {
        opts.onProgress({ status: 'probing', errorMessage: undefined });
        try {
          const probe = await this.probeUrl(currentSource, currentHeaders, timeoutMs);
          if (task.stoppedByUser || task.controller.signal.aborted) return;

          targetUrl = probe.finalUrl || currentSource;
          const hadPartialSegments = totalBytes !== null && item.segments.length > 0;
          const sizeChanged =
            hadPartialSegments &&
            probe.totalBytes !== null &&
            probe.totalBytes !== totalBytes;
          if (!hadPartialSegments || sizeChanged || !probe.resumeSupported) {
            totalBytes = probe.totalBytes;
            resumeSupported = probe.resumeSupported;
            if (sizeChanged || !probe.resumeSupported) {
              forceResetExistingPart = true;
            }
          }
          if (!resolvedName) resolvedName = probe.fileName;
        } catch (probeErr) {
          if (task.stoppedByUser || task.controller.signal.aborted) return;
          if (!isLinkRefreshTriggerError(probeErr)) {
            throw probeErr;
          }
          const reason = probeErr instanceof Error ? probeErr.message : String(probeErr);
          const refreshed = await tryRefreshSource(reason, item.downloadedBytes, item.segments);
          if (!refreshed) {
            throw probeErr;
          }
          targetUrl = refreshed.probe.finalUrl || refreshed.url;
          totalBytes = refreshed.probe.totalBytes;
          resumeSupported = refreshed.probe.resumeSupported;
          if (!resolvedName) resolvedName = refreshed.probe.fileName;
        }
      }

      if (
        this.electronNetPreferredUrls.has(currentSource) ||
        this.electronNetPreferredUrls.has(targetUrl)
      ) {
        task.useElectronNet = true;
      }

      const policy =
        opts.duplicateOverride ?? (opts.duplicatePolicy === 'ask' ? 'auto-rename' : opts.duplicatePolicy);
      const isFresh = item.downloadedBytes === 0 && item.segments.length === 0;
      let finalPath = isFresh
        ? await resolveTargetFilePath(item.saveDir, resolvedName, policy, opts.reservedPaths)
        : item.filePath;
      if (!isPathInsideDir(item.saveDir, finalPath)) {
        throw new Error('Blocked unsafe destination file path outside download folder');
      }
      const finalName = path.basename(finalPath);
      const legacyPartPath = `${finalPath}.myload.part`;
      const sanitizedId = sanitizeFileName(item.id);
      const expectedCacheFileName = `${sanitizedId}.myload.part`;
      const cachePartPath = activeCacheDir ? path.join(activeCacheDir, expectedCacheFileName) : null;
      const hasValidExistingPartPath =
        !isFresh &&
        typeof item.partPath === 'string' &&
        item.partPath.trim().length > 0 &&
        fs.existsSync(item.partPath) &&
        (path.basename(item.partPath) === expectedCacheFileName ||
          normalizeComparablePath(item.partPath) === normalizeComparablePath(legacyPartPath));

      const partPath = hasValidExistingPartPath
        ? item.partPath!
        : !isFresh && fs.existsSync(legacyPartPath)
          ? legacyPartPath
          : cachePartPath || legacyPartPath;

      await fs.promises.mkdir(path.dirname(partPath), { recursive: true });

      let segments = cloneSegments(item.segments);
      let partExists = fs.existsSync(partPath);

      if (forceResetExistingPart || segments.length === 0 || !partExists || !resumeSupported) {
        if ((forceResetExistingPart || !resumeSupported) && partExists) {
          await fs.promises.rm(partPath, { force: true });
          partExists = false;
        }
        segments = buildInitialSegments(totalBytes, resumeSupported, opts.connections);
      }

      if (segments.length === 1 && segments[0].end === -1 && partExists && resumeSupported) {
        const stat = await fs.promises.stat(partPath);
        segments[0].downloaded = stat.size;
      }

      const initialDownloaded = segments.reduce((acc, s) => acc + s.downloaded, 0);
      progressBaselineBytes = initialDownloaded;
      const remainingRequired =
        totalBytes !== null ? Math.max(0, totalBytes - initialDownloaded) : null;
      const partDir = path.dirname(partPath);
      if (normalizeComparablePath(partDir) !== normalizeComparablePath(item.saveDir)) {
        const partSpaceCheck = await validateSaveDirectory(partDir, remainingRequired);
        if (!partSpaceCheck.valid) {
          throw new Error(
            partSpaceCheck.error || 'Insufficient disk space or cache folder is not writable'
          );
        }
        const sameDrive = isSameDriveRoot(partDir, item.saveDir);
        const destSpaceCheck = await validateSaveDirectory(
          item.saveDir,
          sameDrive ? remainingRequired : totalBytes
        );
        if (!destSpaceCheck.valid) {
          throw new Error(destSpaceCheck.error || 'Insufficient disk space or folder is not writable');
        }
      } else {
        const spaceCheck = await validateSaveDirectory(item.saveDir, remainingRequired);
        if (!spaceCheck.valid) {
          throw new Error(spaceCheck.error || 'Insufficient disk space or folder is not writable');
        }
      }

      while (true) {
        if (task.stoppedByUser || task.controller.signal.aborted) {
          return;
        }

        const effectiveHeaders = stripUnsafeRedirectHeaders(
          sanitizeOutgoingHeaders(currentHeaders),
          currentSource,
          targetUrl
        );
        const passDownloaded = segments.reduce((acc, s) => acc + s.downloaded, 0);
        partExists = fs.existsSync(partPath);

        opts.onProgress({
          name: finalName,
          filePath: finalPath,
          partPath,
          source: currentSource,
          category: classifyFileName(finalName, 'http'),
          status: 'downloading',
          totalBytes,
          downloadedBytes: passDownloaded,
          resumeSupported,
          segments: cloneSegments(segments),
          errorMessage: undefined,
        });

        this.logger.info(
          'HTTP',
          `Starting ${finalName} (${segments.length} connection${segments.length > 1 ? 's' : ''}, resume=${resumeSupported ? 'yes' : 'no'})`,
          item.id
        );

        handle = await fs.promises.open(partPath, partExists ? 'r+' : 'w');

        let lastTickTime = Date.now();
        let lastTickBytes = passDownloaded;
        const segLastBytes = segments.map((s) => s.downloaded);
        let smoothedSpeed = 0;

        const emitProgress = (force = false) => {
          const totalDownloaded = segments.reduce((acc, s) => acc + s.downloaded, 0);
          if (totalDownloaded - progressBaselineBytes >= 256 * 1024) {
            refreshAttempted = false;
            progressBaselineBytes = totalDownloaded;
          }
          const now = Date.now();
          const elapsedMs = now - lastTickTime;
          if (!force && elapsedMs < 220) return;

          if (elapsedMs > 0) {
            const deltaBytes = Math.max(0, totalDownloaded - lastTickBytes);
            const instantSpeed = (deltaBytes / elapsedMs) * 1000;
            smoothedSpeed = smoothedSpeed === 0 ? instantSpeed : smoothedSpeed * 0.55 + instantSpeed * 0.45;

            for (let i = 0; i < segments.length; i++) {
              const segDelta = Math.max(0, segments[i].downloaded - segLastBytes[i]);
              segments[i].speed = Math.round((segDelta / elapsedMs) * 1000);
              segLastBytes[i] = segments[i].downloaded;
            }
            lastTickTime = now;
            lastTickBytes = totalDownloaded;
          }

          const speed = Math.round(smoothedSpeed);
          const remaining = totalBytes !== null ? Math.max(0, totalBytes - totalDownloaded) : null;
          const etaSeconds =
            remaining !== null && speed > 0 ? Math.ceil(remaining / speed) : null;

          opts.onProgress({
            status: 'downloading',
            totalBytes,
            downloadedBytes: totalDownloaded,
            downloadSpeed: speed,
            etaSeconds,
            segments: cloneSegments(segments),
          });
        };

        const progressTimer = setInterval(() => emitProgress(true), 250);
        const effectiveThrottle = opts.throttleOverride ?? this.throttle;
        const attemptController = new AbortController();
        const linkTaskAbort = () => attemptController.abort();
        task.controller.signal.addEventListener('abort', linkTaskAbort, { once: true });
        let refreshTriggerErr: unknown = null;

        try {
          const workers = segments.map((seg) =>
            this.downloadSegment({
              downloadId: item.id,
              url: targetUrl,
              fileName: finalName,
              requestHeaders: effectiveHeaders,
              throttleBucket: effectiveThrottle,
              seg,
              allSegments: segments,
              totalBytes,
              resumeSupported,
              handle: handle!,
              task,
              attemptSignal: attemptController.signal,
              timeoutMs,
              maxRetries: opts.maxRetries,
              canTriggerRefresh: () => Boolean(opts.onRefreshSource) && !refreshAttempted,
              onTriggerRefresh: (triggerErr) => {
                if (!refreshTriggerErr) {
                  refreshTriggerErr = triggerErr;
                }
                attemptController.abort();
              },
              onBytes: () => emitProgress(false),
              onTotalBytesDiscovered: (discoveredTotal) => {
                if (totalBytes === null && discoveredTotal !== null) {
                  totalBytes = discoveredTotal;
                  seg.end = discoveredTotal - 1;
                }
              },
            })
          );

          await Promise.all(workers);
          break;
        } catch (workerErr) {
          if (task.stoppedByUser || task.controller.signal.aborted) {
            return;
          }
          const trigger = refreshTriggerErr ?? workerErr;
          if (!opts.onRefreshSource || refreshAttempted || !isLinkRefreshTriggerError(trigger)) {
            throw workerErr;
          }
          clearInterval(progressTimer);
          await handle.close().catch(() => {});
          handle = null;
          const currentDownloaded = segments.reduce((acc, s) => acc + s.downloaded, 0);
          const reason = trigger instanceof Error ? trigger.message : String(trigger);
          const refreshed = await tryRefreshSource(reason, currentDownloaded, segments);
          if (!refreshed) {
            throw trigger;
          }
          const nextTotal = refreshed.probe.totalBytes;
          const nextResume = refreshed.probe.resumeSupported;
          const canResumePart =
            fs.existsSync(partPath) &&
            nextResume &&
            segments.length > 0 &&
            (totalBytes === null || nextTotal === null || totalBytes === nextTotal);
          targetUrl = refreshed.probe.finalUrl || refreshed.url;
          if (
            this.electronNetPreferredUrls.has(refreshed.url) ||
            this.electronNetPreferredUrls.has(targetUrl)
          ) {
            task.useElectronNet = true;
          }
          if (canResumePart) {
            for (const s of segments) {
              s.speed = 0;
              if (s.status === 'active' || s.status === 'error') {
                s.status = 'pending';
              }
            }
          } else {
            await fs.promises.rm(partPath, { force: true }).catch(() => {});
            totalBytes = nextTotal;
            resumeSupported = nextResume;
            segments = buildInitialSegments(totalBytes, resumeSupported, opts.connections);
            progressBaselineBytes = 0;
          }
        } finally {
          clearInterval(progressTimer);
          task.controller.signal.removeEventListener('abort', linkTaskAbort);
        }
      }

      if (task.stoppedByUser || task.controller.signal.aborted) {
        return;
      }

      if (handle) {
        await handle.close();
        handle = null;
      }

      if (policy === 'auto-rename' && fs.existsSync(finalPath)) {
        finalPath = await resolveTargetFilePath(
          item.saveDir,
          finalName,
          'auto-rename',
          opts.reservedPaths
        );
      }

      await replaceFileWithRetries(partPath, finalPath);

      const finalTotal =
        totalBytes ?? segments.reduce((acc, s) => acc + s.downloaded, 0);
      for (const s of segments) {
        s.speed = 0;
        s.status = 'done';
      }

      opts.onProgress({ partPath: undefined });
      this.logger.info('HTTP', `Completed ${path.basename(finalPath)} (${finalTotal} bytes)`, item.id);
      opts.onComplete(finalPath, finalTotal);
    } catch (err) {
      if (handle) {
        await handle.close().catch(() => {});
        handle = null;
      }
      if (task.stoppedByUser || isAbortError(err)) {
        return;
      }
      const message = formatDownloadError(err, { saveDir: item.saveDir });
      this.logger.error('HTTP', `Failed ${item.name}: ${message}`, item.id);
      opts.onError(message);
    } finally {
      if (handle) {
        await handle.close().catch(() => {});
      }
      this.activeTasks.delete(item.id);
      resolveCompletion();
    }
  }

  pause(id: string): void {
    const task = this.activeTasks.get(id);
    if (!task) return;
    task.stoppedByUser = true;
    task.controller.abort();
    for (const req of task.requests) {
      req.destroy();
    }
    task.requests.clear();
  }

  async pauseAndWait(id: string): Promise<void> {
    const task = this.activeTasks.get(id);
    if (!task) return;
    this.pause(id);
    await task.completion;
  }

  cancel(id: string): void {
    this.pause(id);
  }

  isRunning(id: string): boolean {
    return this.activeTasks.has(id);
  }

  private async downloadSegment(params: {
    downloadId: string;
    url: string;
    fileName: string;
    requestHeaders?: Record<string, string>;
    throttleBucket: TokenBucket;
    seg: SegmentInfo;
    allSegments: SegmentInfo[];
    totalBytes: number | null;
    resumeSupported: boolean;
    handle: fs.promises.FileHandle;
    task: ActiveTask;
    attemptSignal: AbortSignal;
    timeoutMs: number;
    maxRetries: number;
    canTriggerRefresh: () => boolean;
    onTriggerRefresh: (err: unknown) => void;
    onBytes: () => void;
    onTotalBytesDiscovered: (total: number | null) => void;
  }): Promise<void> {
    const {
      downloadId,
      url,
      fileName,
      requestHeaders,
      throttleBucket,
      seg,
      allSegments,
      totalBytes,
      resumeSupported,
      handle,
      task,
      attemptSignal,
      timeoutMs,
      maxRetries,
      canTriggerRefresh,
      onTriggerRefresh,
      onBytes,
      onTotalBytesDiscovered,
    } = params;

    const targetLength = seg.end >= seg.start ? seg.end - seg.start + 1 : null;
    if (targetLength !== null && seg.downloaded >= targetLength) {
      seg.status = 'done';
      seg.speed = 0;
      return;
    }

    let attempt = 0;
    while (true) {
      if (task.stoppedByUser || task.controller.signal.aborted || attemptSignal.aborted) {
        throw createAbortError();
      }

      seg.status = 'active';
      try {
        await this.runSegmentAttempt({
          url,
          fileName,
          requestHeaders,
          throttleBucket,
          seg,
          totalSegments: allSegments.length,
          totalBytes,
          resumeSupported,
          handle,
          task,
          attemptSignal,
          timeoutMs,
          onBytes,
          onTotalBytesDiscovered,
        });
        seg.status = 'done';
        seg.speed = 0;
        return;
      } catch (err) {
        if (task.stoppedByUser || task.controller.signal.aborted || attemptSignal.aborted || isAbortError(err)) {
          seg.speed = 0;
          throw createAbortError();
        }
        if (canTriggerRefresh() && isLinkRefreshTriggerError(err)) {
          seg.status = 'pending';
          seg.speed = 0;
          onTriggerRefresh(err);
          throw err;
        }
        attempt += 1;
        if (attempt > maxRetries || !isRetryableError(err)) {
          seg.status = 'error';
          seg.speed = 0;
          throw err;
        }
        const delayMs = 1000 * Math.pow(2, attempt - 1);
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          'HTTP',
          `Segment ${seg.index + 1} dropped (${msg}); retrying (${attempt}/${maxRetries}) in ${delayMs}ms`,
          downloadId
        );
        await sleepWithAbort(delayMs, attemptSignal);
      }
    }
  }

  private async runSegmentAttempt(params: {
    url: string;
    fileName: string;
    requestHeaders?: Record<string, string>;
    throttleBucket: TokenBucket;
    seg: SegmentInfo;
    totalSegments: number;
    totalBytes: number | null;
    resumeSupported: boolean;
    handle: fs.promises.FileHandle;
    task: ActiveTask;
    attemptSignal: AbortSignal;
    timeoutMs: number;
    onBytes: () => void;
    onTotalBytesDiscovered: (total: number | null) => void;
  }): Promise<void> {
    const {
      url,
      fileName,
      requestHeaders,
      throttleBucket,
      seg,
      totalSegments,
      totalBytes,
      resumeSupported,
      handle,
      task,
      attemptSignal,
      timeoutMs,
      onBytes,
      onTotalBytesDiscovered,
    } = params;

    const headers = buildBrowserHeaders(requestHeaders);

    const hasKnownEnd = seg.end >= seg.start;
    if (resumeSupported && (hasKnownEnd || seg.downloaded > 0)) {
      const startByte = seg.start + seg.downloaded;
      headers.Range = hasKnownEnd ? `bytes=${startByte}-${seg.end}` : `bytes=${startByte}-`;
    }

    const allowRangeStrip = Boolean(headers.Range) && seg.downloaded === 0 && totalSegments === 1;
    const streamRes = await this.openSegmentStream(
      url,
      headers,
      task,
      allowRangeStrip,
      attemptSignal,
      timeoutMs
    );
    const { statusCode } = streamRes;
    const cleanupOnAbort = () => {
      streamRes.destroy();
    };
    attemptSignal.addEventListener('abort', cleanupOnAbort, { once: true });

    try {
      if (statusCode >= 400) {
        streamRes.destroy();
        throw new HttpStatusError(statusCode, `HTTP ${statusCode}`);
      }

      const respTypeHeader = streamRes.headers['content-type'];
      const respMime = (Array.isArray(respTypeHeader) ? respTypeHeader[0] : respTypeHeader || '')
        .split(';')[0]
        .trim()
        .toLowerCase();
      const targetExt = path.extname(fileName).toLowerCase();
      if (
        respMime === 'text/html' &&
        targetExt !== '.html' &&
        targetExt !== '.htm' &&
        targetExt !== '.xhtml'
      ) {
        streamRes.destroy();
        throw new LinkRefreshableError('Server returned an HTML page instead of the file');
      }

      if (statusCode === 200 && seg.downloaded > 0) {
        if (seg.index === 0 && !hasKnownEnd) {
          seg.downloaded = 0;
          await handle.truncate(0);
        } else if (seg.start + seg.downloaded > 0) {
          streamRes.destroy();
          throw new LinkRefreshableError('Server refused byte-range resume (returned HTTP 200)');
        }
      }

      if (totalBytes === null) {
        const len = parseContentLength(streamRes.headers['content-length']);
        if (len !== null) {
          onTotalBytesDiscovered(len);
        }
      }

      const expectedSegmentLen = seg.end >= seg.start ? seg.end - seg.start + 1 : null;
      let pendingChunks: Buffer[] = [];
      let pendingBytes = 0;
      let lastFlushAt = Date.now();

      const flushPending = async (): Promise<void> => {
        if (pendingBytes <= 0) return;
        if (task.stoppedByUser || task.controller.signal.aborted || attemptSignal.aborted) {
          throw createAbortError();
        }
        const combined =
          pendingChunks.length === 1 ? pendingChunks[0] : Buffer.concat(pendingChunks, pendingBytes);
        pendingChunks = [];
        pendingBytes = 0;
        lastFlushAt = Date.now();
        const position = seg.start + seg.downloaded;
        await handle.write(combined, 0, combined.length, position);
        seg.downloaded += combined.length;
        onBytes();
      };

      const iterator = streamRes.stream[Symbol.asyncIterator]();
      while (true) {
        const nextStep = await raceIteratorNextWithTimeout(
          iterator,
          timeoutMs,
          attemptSignal,
          () => streamRes.destroy()
        );
        if (nextStep.done) break;
        const rawChunk = nextStep.value;
        if (task.stoppedByUser || task.controller.signal.aborted || attemptSignal.aborted) {
          throw createAbortError();
        }
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        let toWrite = chunk;
        if (expectedSegmentLen !== null) {
          const remaining = expectedSegmentLen - (seg.downloaded + pendingBytes);
          if (remaining <= 0) break;
          if (toWrite.length > remaining) {
            toWrite = toWrite.subarray(0, remaining);
          }
        }
        if (toWrite.length === 0) continue;

        await throttleBucket.consume(toWrite.length, attemptSignal);

        if (task.stoppedByUser || task.controller.signal.aborted || attemptSignal.aborted) {
          throw createAbortError();
        }

        pendingChunks.push(toWrite);
        pendingBytes += toWrite.length;

        const throttled = throttleBucket.getLimit() !== null;
        const reachedSegmentEnd =
          expectedSegmentLen !== null && seg.downloaded + pendingBytes >= expectedSegmentLen;
        const flushWindowElapsed = Date.now() - lastFlushAt >= WRITE_FLUSH_INTERVAL_MS;

        if (throttled || pendingBytes >= WRITE_BUFFER_BYTES || flushWindowElapsed || reachedSegmentEnd) {
          await flushPending();
        }

        if (reachedSegmentEnd) {
          streamRes.destroy();
          break;
        }
      }

      await flushPending();

      if (expectedSegmentLen !== null && seg.downloaded < expectedSegmentLen) {
        throw new Error(`Incomplete segment ${seg.index + 1} (${seg.downloaded}/${expectedSegmentLen})`);
      }
    } finally {
      attemptSignal.removeEventListener('abort', cleanupOnAbort);
      streamRes.destroy();
    }
  }

  private async openSegmentStream(
    url: string,
    headers: Record<string, string>,
    task: ActiveTask,
    allowRangeStrip: boolean,
    attemptSignal: AbortSignal,
    timeoutMs: number
  ): Promise<HttpStreamResponse> {
    if (task.useElectronNet && this.electronNet) {
      let res = await raceWithTimeout(
        this.electronNet.openStream(url, headers, attemptSignal),
        timeoutMs,
        'Connection timed out after 10s'
      );
      if (res.statusCode === 403 && allowRangeStrip && headers.Range) {
        res.destroy();
        const withoutRange = { ...headers };
        delete withoutRange.Range;
        res = await raceWithTimeout(
          this.electronNet.openStream(url, withoutRange, attemptSignal),
          timeoutMs,
          'Connection timed out after 10s'
        );
      }
      return res;
    }

    const wrapNodeResponse = (nodeRes: http.IncomingMessage, statusCode: number): HttpStreamResponse => ({
      statusCode,
      headers: nodeRes.headers,
      stream: nodeRes,
      destroy: () => {
        nodeRes.destroy();
      },
    });

    const nodeAttempt = await this.openFollowStream(url, headers, task, attemptSignal, timeoutMs);
    if (nodeAttempt.statusCode === 403 && this.electronNet) {
      nodeAttempt.res.resume();
      nodeAttempt.res.destroy();
      task.useElectronNet = true;
      let electronRes = await raceWithTimeout(
        this.electronNet.openStream(url, headers, attemptSignal),
        timeoutMs,
        'Connection timed out after 10s'
      );
      if (electronRes.statusCode === 403 && allowRangeStrip && headers.Range) {
        electronRes.destroy();
        const withoutRange = { ...headers };
        delete withoutRange.Range;
        electronRes = await raceWithTimeout(
          this.electronNet.openStream(url, withoutRange, attemptSignal),
          timeoutMs,
          'Connection timed out after 10s'
        );
      }
      return electronRes;
    }

    if (nodeAttempt.statusCode === 403 && allowRangeStrip && headers.Range) {
      nodeAttempt.res.resume();
      nodeAttempt.res.destroy();
      const withoutRange = { ...headers };
      delete withoutRange.Range;
      const retryAttempt = await this.openFollowStream(
        url,
        withoutRange,
        task,
        attemptSignal,
        timeoutMs
      );
      return wrapNodeResponse(retryAttempt.res, retryAttempt.statusCode);
    }

    return wrapNodeResponse(nodeAttempt.res, nodeAttempt.statusCode);
  }

  private async fetchBufferNode(
    urlStr: string,
    headers: Record<string, string>,
    maxBytes: number,
    redirects = 0,
    timeoutMs = REQUEST_TIMEOUT_MS
  ): Promise<{ buffer: Buffer; finalUrl: string; headers: http.IncomingHttpHeaders }> {
    const url = new URL(urlStr);
    const client = url.protocol === 'https:' ? https : http;

    return new Promise((resolve, reject) => {
      const req = client.request(
        url,
        {
          method: 'GET',
          agent: url.protocol === 'https:' ? this.httpsAgent : this.httpAgent,
          headers,
        },
        (res) => {
          const statusCode = res.statusCode ?? 0;
          const location = res.headers.location;
          if (
            location &&
            [301, 302, 303, 307, 308].includes(statusCode) &&
            redirects < MAX_REDIRECTS
          ) {
            res.resume();
            let nextUrl: string;
            try {
              nextUrl = validateHttpOrHttpsUrl(new URL(location, url).toString()).toString();
            } catch (err) {
              reject(err);
              return;
            }
            const nextHeaders = stripUnsafeRedirectHeaders(headers, url.toString(), nextUrl);
            this.fetchBufferNode(nextUrl, nextHeaders, maxBytes, redirects + 1, timeoutMs)
              .then(resolve)
              .catch(reject);
            return;
          }

          if (statusCode >= 400) {
            res.resume();
            reject(new HttpStatusError(statusCode, `HTTP ${statusCode}`));
            return;
          }

          const chunks: Buffer[] = [];
          let total = 0;
          let settled = false;
          res.on('data', (chunk: Buffer | string) => {
            if (settled) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buf.length;
            if (total > maxBytes) {
              settled = true;
              res.destroy();
              reject(new Error('Remote file exceeds maximum allowed size'));
              return;
            }
            chunks.push(buf);
          });
          res.on('end', () => {
            if (settled) return;
            settled = true;
            resolve({
              buffer: Buffer.concat(chunks, total),
              finalUrl: url.toString(),
              headers: res.headers,
            });
          });
          res.on('error', (err) => {
            if (settled) return;
            settled = true;
            reject(err);
          });
        }
      );

      req.setTimeout(timeoutMs, () => {
        req.destroy(new LinkRefreshableError('Request timed out'));
      });
      req.on('error', reject);
      req.end();
    });
  }

  private async performProbeRequest(
    urlStr: string,
    method: 'HEAD' | 'GET',
    extraHeaders: Record<string, string> = {},
    redirects = 0,
    timeoutMs = REQUEST_TIMEOUT_MS
  ): Promise<HttpProbeResponse> {
    const url = new URL(urlStr);
    const client = url.protocol === 'https:' ? https : http;

    return new Promise((resolve, reject) => {
      const req = client.request(
        url,
        {
          method,
          agent: url.protocol === 'https:' ? this.httpsAgent : this.httpAgent,
          headers: buildBrowserHeaders(extraHeaders),
        },
        (res) => {
          const statusCode = res.statusCode ?? 0;
          const location = res.headers.location;
          if (
            location &&
            [301, 302, 303, 307, 308].includes(statusCode) &&
            redirects < MAX_REDIRECTS
          ) {
            res.resume();
            let nextUrl: string;
            try {
              nextUrl = validateHttpOrHttpsUrl(new URL(location, url).toString()).toString();
            } catch (err) {
              reject(err);
              return;
            }
            const nextHeaders = stripUnsafeRedirectHeaders(extraHeaders, url.toString(), nextUrl);
            this.performProbeRequest(nextUrl, method, nextHeaders, redirects + 1, timeoutMs)
              .then(resolve)
              .catch(reject);
            return;
          }

          res.destroy();
          resolve({
            finalUrl: url.toString(),
            statusCode,
            headers: res.headers,
          });
        }
      );

      req.setTimeout(timeoutMs, () => {
        req.destroy(new LinkRefreshableError('Connection timed out while probing URL'));
      });
      req.on('error', reject);
      req.end();
    });
  }

  private async openFollowStream(
    urlStr: string,
    headers: Record<string, string>,
    task: ActiveTask,
    attemptSignal: AbortSignal,
    timeoutMs: number,
    redirects = 0
  ): Promise<{ res: http.IncomingMessage; statusCode: number }> {
    if (task.stoppedByUser || task.controller.signal.aborted || attemptSignal.aborted) {
      throw createAbortError();
    }

    const url = new URL(urlStr);
    const client = url.protocol === 'https:' ? https : http;

    return new Promise((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        req.destroy(createAbortError());
        reject(createAbortError());
      };
      attemptSignal.addEventListener('abort', onAbort, { once: true });

      const req = client.request(
        url,
        {
          method: 'GET',
          agent: url.protocol === 'https:' ? this.httpsAgent : this.httpAgent,
          headers,
        },
        (res) => {
          task.requests.delete(req);
          attemptSignal.removeEventListener('abort', onAbort);
          if (settled) {
            res.destroy();
            return;
          }
          res.socket?.setNoDelay(true);
          const statusCode = res.statusCode ?? 0;
          const location = res.headers.location;
          if (
            location &&
            [301, 302, 303, 307, 308].includes(statusCode) &&
            redirects < MAX_REDIRECTS
          ) {
            settled = true;
            res.resume();
            let nextUrl: string;
            try {
              nextUrl = validateHttpOrHttpsUrl(new URL(location, url).toString()).toString();
            } catch (err) {
              reject(err);
              return;
            }
            const nextHeaders = stripUnsafeRedirectHeaders(headers, url.toString(), nextUrl);
            this.openFollowStream(nextUrl, nextHeaders, task, attemptSignal, timeoutMs, redirects + 1)
              .then(resolve)
              .catch(reject);
            return;
          }
          settled = true;
          resolve({ res, statusCode });
        }
      );

      req.setNoDelay(true);
      task.requests.add(req);
      req.setTimeout(timeoutMs, () => {
        if (!settled) {
          req.destroy(new LinkRefreshableError('Request timed out'));
        }
      });
      req.on('error', (err) => {
        task.requests.delete(req);
        attemptSignal.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        reject(err);
      });
      req.end();
    });
  }
}

export function buildInitialSegments(
  totalBytes: number | null,
  resumeSupported: boolean,
  requestedConnections: number
): SegmentInfo[] {
  if (!resumeSupported || totalBytes === null || totalBytes < 256 * 1024 || requestedConnections <= 1) {
    return [
      {
        index: 0,
        start: 0,
        end: totalBytes !== null && totalBytes > 0 ? totalBytes - 1 : -1,
        downloaded: 0,
        speed: 0,
        status: 'pending',
      },
    ];
  }

  const count = Math.max(1, Math.min(MAX_HTTP_CONNECTIONS, Math.floor(requestedConnections)));
  const chunkSize = Math.floor(totalBytes / count);
  const segments: SegmentInfo[] = [];

  for (let i = 0; i < count; i++) {
    const start = i * chunkSize;
    const end = i === count - 1 ? totalBytes - 1 : (i + 1) * chunkSize - 1;
    segments.push({
      index: i,
      start,
      end,
      downloaded: 0,
      speed: 0,
      status: 'pending',
    });
  }

  return segments;
}

export async function resolveTargetFilePath(
  saveDir: string,
  fileName: string,
  policy: 'auto-rename' | 'overwrite',
  reservedPaths?: Set<string>
): Promise<string> {
  const safeName = sanitizeFileName(fileName);
  const basePath = path.join(saveDir, safeName);
  if (policy === 'overwrite') return basePath;

  const isReserved = (p: string) =>
    reservedPaths ? reservedPaths.has(normalizeComparablePath(p)) : false;
  const existsAny = (p: string) =>
    fs.existsSync(p) || fs.existsSync(`${p}.myload.part`) || isReserved(p);
  if (!existsAny(basePath)) return basePath;

  const ext = path.extname(safeName);
  const stem = ext ? safeName.slice(0, -ext.length) : safeName;
  for (let i = 1; i < 10000; i++) {
    const candidate = path.join(saveDir, `${stem} (${i})${ext}`);
    if (!existsAny(candidate)) {
      return candidate;
    }
  }
  return path.join(saveDir, `${stem} (${Date.now()})${ext}`);
}

export function extractFileName(
  contentDisposition: string | string[] | undefined,
  finalUrl: string,
  contentType?: string | string[]
): string {
  const cd = Array.isArray(contentDisposition) ? contentDisposition[0] : contentDisposition;
  if (cd) {
    const starMatch = cd.match(/filename\*\s*=\s*(?:UTF-8''|utf-8'')?([^;\n]+)/i);
    if (starMatch?.[1]) {
      const raw = starMatch[1].trim().replace(/^["']|["']$/g, '');
      try {
        return sanitizeFileName(decodeURIComponent(raw));
      } catch {
        return sanitizeFileName(raw);
      }
    }

    const plainMatch = cd.match(/filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\n]+)/i);
    const extracted = plainMatch?.[1] || plainMatch?.[2];
    if (extracted) {
      return sanitizeFileName(extracted.trim().replace(/^["']|["']$/g, ''));
    }
  }

  try {
    const parsed = new URL(finalUrl);
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts.length > 0) {
      const last = parts[parts.length - 1];
      let decoded = last;
      try {
        decoded = decodeURIComponent(last);
      } catch {
        decoded = last;
      }
      const clean = sanitizeFileName(decoded);
      if (clean && clean !== 'download') {
        return ensureExtensionFromContentType(clean, contentType);
      }
    }
  } catch {

  }

  return ensureExtensionFromContentType('download', contentType);
}

function ensureExtensionFromContentType(
  fileName: string,
  contentType?: string | string[]
): string {
  if (path.extname(fileName)) return fileName;
  const ctRaw = Array.isArray(contentType) ? contentType[0] : contentType;
  if (!ctRaw) return fileName;
  const mime = ctRaw.split(';')[0].trim().toLowerCase();
  const ext = CONTENT_TYPE_EXTENSIONS[mime];
  return ext ? `${fileName}${ext}` : fileName;
}

function parseContentLength(val: string | string[] | undefined): number | null {
  const str = Array.isArray(val) ? val[0] : val;
  if (!str) return null;
  const n = Number(str.trim());
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function parseContentRangeTotal(val: string | string[] | undefined): number | null {
  const str = Array.isArray(val) ? val[0] : val;
  if (!str) return null;
  const match = str.match(/\/(\d+)\s*$/);
  if (!match) return null;
  const n = Number(match[1]);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function cloneSegments(segments: SegmentInfo[]): SegmentInfo[] {
  return segments.map((s) => ({ ...s }));
}

export function normalizeComparablePath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSameDriveRoot(dirA: string, dirB: string): boolean {
  const rootA = path.parse(path.resolve(dirA)).root;
  const rootB = path.parse(path.resolve(dirB)).root;
  return process.platform === 'win32'
    ? rootA.toLowerCase() === rootB.toLowerCase()
    : rootA === rootB;
}

async function renameWithRetries(srcPath: string, destPath: string): Promise<void> {
  if (fs.existsSync(destPath)) {
    await fs.promises.rm(destPath, { force: true });
  }
  for (let i = 0; i < 4; i++) {
    try {
      await fs.promises.rename(srcPath, destPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'EXDEV' || i === 3) throw err;
      await new Promise((r) => setTimeout(r, 80 * (i + 1)));
    }
  }
}

export async function replaceFileWithRetries(partPath: string, finalPath: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(finalPath), { recursive: true });
  try {
    await renameWithRetries(partPath, finalPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'EXDEV') throw err;
    const tempFinal = `${finalPath}.myload.moving`;
    try {
      await fs.promises.copyFile(partPath, tempFinal);
      await renameWithRetries(tempFinal, finalPath);
      await fs.promises.rm(partPath, { force: true }).catch(() => {});
    } catch (copyErr) {
      await fs.promises.rm(tempFinal, { force: true }).catch(() => {});
      throw copyErr;
    }
  }
}

class HttpStatusError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

class LinkRefreshableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LinkRefreshableError';
  }
}

function isLinkRefreshTriggerError(err: unknown): boolean {
  if (err instanceof LinkRefreshableError) return true;
  if (err instanceof HttpStatusError) {
    return (
      err.statusCode === 401 ||
      err.statusCode === 403 ||
      err.statusCode === 404 ||
      err.statusCode === 408 ||
      err.statusCode === 410
    );
  }
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (
    code === 'ETIMEDOUT' ||
    code === 'ESOCKETTIMEDOUT' ||
    code === 'ECONNRESET' ||
    code === 'ECONNREFUSED' ||
    code === 'UND_ERR_CONNECT_TIMEOUT'
  ) {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /timed?\s*out|timeout|expired|incomplete segment|connection reset|socket hang up/i.test(
    msg
  );
}

function isRetryableError(err: unknown): boolean {
  if (isNonRetryableSystemError(err)) return false;
  if (err instanceof LinkRefreshableError) return true;
  if (err instanceof HttpStatusError) {
    return err.statusCode === 408 || err.statusCode === 429 || err.statusCode >= 500;
  }
  return true;
}

function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new LinkRefreshableError(message));
    }, timeoutMs);
    promise.then(
      (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function raceIteratorNextWithTimeout<T>(
  iterator: AsyncIterator<T>,
  timeoutMs: number,
  signal: AbortSignal,
  onTimeout: () => void
): Promise<IteratorResult<T>> {
  return new Promise<IteratorResult<T>>((resolve, reject) => {
    if (signal.aborted) {
      reject(createAbortError());
      return;
    }
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        onTimeout();
      } catch {
      }
      reject(new LinkRefreshableError('Connection timed out waiting for data'));
    }, timeoutMs);
    signal.addEventListener('abort', onAbort, { once: true });
    iterator.next().then(
      (res) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(res);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      }
    );
  });
}

function createAbortError(): Error {
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(createAbortError());
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

