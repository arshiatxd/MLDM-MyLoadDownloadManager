import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { classifyFileName, isDownloadingStatus } from '../shared/categories';
import {
  createDefaultSettings,
  deriveNameFromSource,
  extractDownloadableSources,
  formatScheduleSummary,
  isHttpUrl,
  isMagnetUri,
  isTorrentFilePath,
  normalizeDownloadSchedule,
  resolveSaveDirForFile,
  sanitizeFileName,
  speedToBytesPerSec,
} from '../shared/constants';
import type {
  AddDownloadRequest,
  AppSettings,
  AppStateSnapshot,
  BridgeStatus,
  BrowserInterceptPayload,
  DirectoryValidationResult,
  DiskSpaceInfo,
  DownloadItem,
  DownloadKind,
  DownloadPriority,
  DownloadSchedule,
  EditDownloadInfoRequest,
  GlobalStats,
  LogEntry,
  MultiPartScanResult,
  PopupSessionData,
  PowerAction,
  ProbeResult,
  QueueMode,
  ShutdownCountdownState,
  SocialDownloadRequest,
  TorrentFileInfo,
} from '../shared/types';
import { BrowserBridgeServer } from './bridge';
import { validateSaveDirectory } from './fs-validation';
import {
  HttpDownloadEngine,
  REQUEST_TIMEOUT_MS,
  normalizeComparablePath,
  replaceFileWithRetries,
  type ElectronNetAdapter,
} from './http-engine';
import { refreshExpiredDownloadLink } from './link-refresher';
import { LogManager } from './logger';
import { scanMultiParts } from './multipart-scanner';
import { writeActiveBridgePort } from './native-host';
import { NetworkBalancer } from './network-balancer';
import { PowerManager, type PowerPlatformAdapter } from './power';
import {
  isPathInsideDir,
  redactSensitiveUrl,
  stripUnsafeRedirectHeaders,
  validateHttpOrHttpsUrl,
} from './security';
import {
  normalizeDownloadPriority,
  sortQueuedForScheduling,
} from '../shared/selection';
import {
  SocialMediaDownloader,
  deriveSocialPrimaryItemName,
  isDirectHttpSlide,
} from './social-downloader';
import { StateStore, normalizeFilterTabOrder } from './store';
import { TokenBucket } from './throttle';
import {
  TorrentDownloadEngine,
  normalizeTorrentSource,
  parseTorrentBuffer,
  probeTorrentSource,
  saveTorrentBufferToCache,
} from './torrent-engine';

function prepareScheduleForAdd(
  rawSchedule: DownloadSchedule | undefined,
  startPaused: boolean,
  now = Date.now()
): { schedule?: DownloadSchedule; initialPaused: boolean } {
  const norm = normalizeDownloadSchedule(rawSchedule);
  if (!norm) {
    return { schedule: undefined, initialPaused: startPaused };
  }
  const startAt = norm.startAt && norm.startAt > now ? norm.startAt : null;
  const stopAt = norm.stopAt && norm.stopAt > now ? norm.stopAt : null;
  const cleaned =
    startAt || stopAt
      ? {
          ...(startAt ? { startAt } : {}),
          ...(stopAt ? { stopAt } : {}),
        }
      : undefined;
  return {
    schedule: cleaned,
    initialPaused: startPaused || Boolean(cleaned?.startAt && cleaned.startAt > now),
  };
}

export interface ManagerCallbacks {
  onDownloadsUpdated?: (downloads: DownloadItem[]) => void;
  onStatsUpdated?: (stats: GlobalStats) => void;
  onSettingsUpdated?: (settings: AppSettings) => void;
  onLogAppended?: (entry: LogEntry) => void;
  onLogsCleared?: () => void;
  onDownloadCompleted?: (item: DownloadItem) => void;
  onPowerCountdown?: (state: ShutdownCountdownState | null) => void;
  onBrowserIntercept?: (payload: BrowserInterceptPayload) => void;
  onOpenCompactPopup?: (session: Omit<PopupSessionData, 'sessionId'>) => void;
  onFocusRequested?: () => void;
  onTaskbarProgress?: (progress: number, mode: 'none' | 'normal' | 'indeterminate') => void;
  readClipboard?: () => Promise<string> | string;
  showNotification?: (title: string, body: string) => void;
  onExtensionOriginSeen?: (extensionId: string) => void;
}

export class DownloadManager {
  private readonly store: StateStore;
  private readonly logger: LogManager;
  private readonly dlThrottle: TokenBucket;
  private readonly httpEngine: HttpDownloadEngine;
  private readonly torrentEngine: TorrentDownloadEngine;
  private readonly socialDownloader: SocialMediaDownloader;
  private readonly powerManager: PowerManager;
  private readonly networkBalancer: NetworkBalancer;
  private readonly bridge: BrowserBridgeServer;
  private readonly callbacks: ManagerCallbacks;
  private readonly defaultDownloadDir: string;
  private readonly defaultCacheDir: string;
  private readonly stateDir: string;
  private readonly torrentsCacheDir: string;
  private readonly enableBridge: boolean;
  private readonly appVersion: string;

  private downloads: DownloadItem[] = [];
  private settings: AppSettings;

  private emitTimer: ReturnType<typeof setTimeout> | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private clipboardTimer: ReturnType<typeof setInterval> | null = null;
  private scheduleTimer: ReturnType<typeof setInterval> | null = null;
  private lastClipboardValue = '';
  private lastCopiedDownloadable: string | null = null;
  private lastConsumedDownloadable: string | null = null;
  private lastStatsSignature = '';
  private observedAggregatePeak = 0;
  private nextQueueOrder = 0;
  private shuttingDown = false;
  private readonly pendingDuplicateChoices = new Map<string, 'auto-rename' | 'overwrite'>();
  private readonly pendingSourceVerifications = new Set<string>();
  private readonly equalBuckets = new Map<string, TokenBucket>();
  private readonly pendingMediaJobs = new Map<string, SocialDownloadRequest>();
  private readonly activeMediaLimits = new Map<string, number | null>();
  private mediaLimitRestartTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: {
    stateFilePath: string;
    logFilePath: string | null;
    defaultDownloadDir: string;
    powerAdapter: PowerPlatformAdapter;
    callbacks?: ManagerCallbacks;
    enableBridge?: boolean;
    appVersion?: string;
    electronNet?: ElectronNetAdapter;
  }) {
    this.defaultDownloadDir = opts.defaultDownloadDir;
    this.stateDir = path.dirname(opts.stateFilePath);
    this.defaultCacheDir = path.join(this.stateDir, 'cache');
    this.torrentsCacheDir = path.join(this.stateDir, 'torrents');
    this.callbacks = opts.callbacks ?? {};
    this.enableBridge = opts.enableBridge !== false;
    this.appVersion = opts.appVersion ?? '1.1.22';
    this.store = new StateStore(opts.stateFilePath, opts.defaultDownloadDir, this.defaultCacheDir);
    this.logger = new LogManager(opts.logFilePath, (entry) => {
      this.callbacks.onLogAppended?.(entry);
    });
    this.dlThrottle = new TokenBucket(null);
    this.httpEngine = new HttpDownloadEngine(this.dlThrottle, this.logger, {
      electronNet: opts.electronNet,
    });
    this.torrentEngine = new TorrentDownloadEngine(this.logger, this.torrentsCacheDir);
    this.socialDownloader = new SocialMediaDownloader(
      path.join(path.dirname(opts.stateFilePath), 'bin'),
      this.logger
    );
    this.powerManager = new PowerManager(opts.powerAdapter, {
      onCountdownUpdate: (state) => {
        this.callbacks.onPowerCountdown?.(state);
      },
      onActionComplete: (action) => {
        this.logger.info('Power', `Executed scheduled power action: ${action}`);
      },
    });
    this.networkBalancer = new NetworkBalancer({
      logger: this.logger,
      onLimitChange: (dl, ul) => {
        this.syncBalancedLimits(dl, ul);
      },
    });
    this.bridge = new BrowserBridgeServer(this.logger, {
      getHealth: () => {
        const stats = this.computeStats();
        return {
          activeCount: stats.activeCount,
          totalDownloadSpeed: stats.totalDownloadSpeed,
          showConfirmationDialog: this.settings.showConfirmationDialog,
        };
      },
      onFocusWindow: () => {
        this.callbacks.onFocusRequested?.();
      },
      onIntercept: (payload) => this.handleBrowserIntercept(payload),
      onMediaScan: (platform, url) => this.socialDownloader.scan(platform, url),
      onMediaDownload: (req) => this.handleBridgeMediaDownload(req),
      onBridgeStarted: (actualPort) => {
        writeActiveBridgePort(this.stateDir, actualPort);
        if (this.settings.browserBridgePort !== actualPort) {
          this.settings.browserBridgePort = actualPort;
          this.callbacks.onSettingsUpdated?.({ ...this.settings });
          void this.store.save(this.downloads, this.settings);
        }
      },
      onExtensionOriginSeen: (extId) => {
        this.callbacks.onExtensionOriginSeen?.(extId);
      },
    });

    const loaded = this.store.load();
    this.downloads = loaded.downloads;
    this.settings = loaded.settings;
    const maxOrder = this.downloads.reduce(
      (max, d) =>
        typeof d.queueOrder === 'number' && Number.isFinite(d.queueOrder)
          ? Math.max(max, d.queueOrder)
          : max,
      -1
    );
    this.nextQueueOrder = maxOrder + 1;
    this.applyThrottleSettings();
  }

  start(): void {
    this.logger.info('App', 'MyLoad download manager started');
    this.statsTimer = setInterval(() => this.broadcastStats(), 750);
    this.scheduleTimer = setInterval(() => {
      void this.processSchedules();
    }, 1000);
    this.syncClipboardWatcher();
    void this.syncBridge();
    void this.processSchedules();
    this.scheduleQueue();
    this.broadcastStats();
  }

  getBridgeStatus(): BridgeStatus {
    return this.bridge.getStatus();
  }

  getSnapshot(): AppStateSnapshot {
    return {
      appVersion: this.appVersion,
      downloads: this.cloneDownloads(),
      settings: { ...this.settings },
      stats: this.computeStats(),
      logs: this.logger.getEntries(),
      countdown: this.powerManager.getCountdownState(),
    };
  }

  getDownloads(): DownloadItem[] {
    return this.cloneDownloads();
  }

  getSettings(): AppSettings {
    return { ...this.settings };
  }

  private isTorrentUrlHint(url: string, fileName?: string): boolean {
    if (/\.torrent$/i.test(fileName || '')) return true;
    return /\.torrent(?:$|[?#])/i.test(url || '');
  }

  private async resolveRemoteTorrentToLocal(
    url: string,
    requestHeaders?: Record<string, string>
  ): Promise<{ filePath: string; probe: ProbeResult }> {
    const { buffer } = await this.httpEngine.fetchBuffer(
      url,
      requestHeaders,
      12 * 1024 * 1024
    );
    return saveTorrentBufferToCache(buffer, this.torrentsCacheDir);
  }

  async probeSource(
    rawSource: string,
    requestHeaders?: Record<string, string>
  ): Promise<ProbeResult> {
    const trimmed = rawSource.trim();
    if (!trimmed) {
      throw new Error('Please enter a URL, magnet link, or choose a .torrent file');
    }

    if (isMagnetUri(trimmed)) {
      return this.torrentEngine.probeMagnetMetadata(
        trimmed,
        this.torrentsCacheDir,
        22000,
        this.settings.torrentAnonymousMode
      );
    }

    if (isTorrentFilePath(trimmed) || trimmed.startsWith('file://')) {
      return probeTorrentSource(trimmed);
    }

    const httpProbe = await this.httpEngine.probeUrl(trimmed, requestHeaders);
    if (
      httpProbe.category === 'torrents' ||
      this.isTorrentUrlHint(httpProbe.finalUrl || trimmed, httpProbe.fileName)
    ) {
      try {
        const cached = await this.resolveRemoteTorrentToLocal(
          httpProbe.finalUrl || trimmed,
          requestHeaders
        );
        return cached.probe;
      } catch {
        return httpProbe;
      }
    }

    return httpProbe;
  }

  checkFileExists(saveDir: string, fileName: string): boolean {
    const safe = sanitizeFileName(fileName);
    return fs.existsSync(path.join(saveDir, safe));
  }

  async getDiskSpace(dirPath: string): Promise<DiskSpaceInfo | null> {
    const res = await validateSaveDirectory(dirPath || this.settings.defaultDownloadDir);
    return res.diskSpace;
  }

  async validateDirectory(
    dirPath: string,
    requiredBytes?: number | null
  ): Promise<DirectoryValidationResult> {
    return validateSaveDirectory(dirPath, requiredBytes);
  }

  async addDownload(
    req: AddDownloadRequest,
    options?: { deferSchedule?: boolean }
  ): Promise<DownloadItem> {
    const rawSource = req.source.trim();
    if (
      !rawSource ||
      (!isHttpUrl(rawSource) &&
        !isMagnetUri(rawSource) &&
        !isTorrentFilePath(rawSource) &&
        !rawSource.startsWith('file://'))
    ) {
      throw new Error(
        'Unsupported URL or file path. Enter an http(s):// URL, magnet link, or .torrent file.'
      );
    }

    let kind: DownloadKind =
      req.kind ??
      (isMagnetUri(rawSource) || isTorrentFilePath(rawSource) || rawSource.startsWith('file://')
        ? 'torrent'
        : 'http');

    let source = kind === 'torrent' ? normalizeTorrentSource(rawSource) : rawSource;

    let probe: ProbeResult | null = null;
    let resolvedTorrentFilePath: string | undefined =
      kind === 'torrent' && !isMagnetUri(source) ? source : undefined;

    if (kind === 'http' && this.isTorrentUrlHint(rawSource, req.fileName)) {
      try {
        const resolved = await this.resolveRemoteTorrentToLocal(
          rawSource,
          req.requestHeaders
        );
        kind = 'torrent';
        source = resolved.filePath;
        probe = resolved.probe;
        resolvedTorrentFilePath = resolved.filePath;
      } catch {
      }
    }

    if (kind === 'torrent' && !probe) {
      if (isMagnetUri(source)) {
        const magnetProbe = await probeTorrentSource(source);
        const hash = (magnetProbe.infoHash || '').toLowerCase();
        const cachedFile = hash ? path.join(this.torrentsCacheDir, `${hash}.torrent`) : '';
        if (cachedFile && fs.existsSync(cachedFile)) {
          try {
            const buf = await fs.promises.readFile(cachedFile);
            probe = await parseTorrentBuffer(buf, source);
            resolvedTorrentFilePath = cachedFile;
          } catch {
            probe = magnetProbe;
          }
        } else {
          probe = magnetProbe;
        }
      } else {
        probe = await probeTorrentSource(source);
      }
    }

    const baseName = req.fileName?.trim()
      ? sanitizeFileName(req.fileName)
      : probe?.fileName || deriveNameFromSource(source, kind);

    const requestedSaveDir =
      req.saveDir?.trim() || resolveSaveDirForFile(this.settings, baseName, kind);

    let torrentMeta: DownloadItem['torrent'];
    let totalBytes: number | null = probe?.totalBytes ?? null;

    if (kind === 'torrent') {
      const files: TorrentFileInfo[] = (probe?.files ?? []).map((f) => ({
        ...f,
        selected:
          !req.selectedFileIndices || req.selectedFileIndices.length === 0
            ? true
            : req.selectedFileIndices.includes(f.index),
      }));

      if (files.length > 0) {
        totalBytes = files
          .filter((f) => f.selected)
          .reduce((sum, f) => sum + f.length, 0);
      }

      torrentMeta = {
        infoHash: probe?.infoHash ?? '',
        peers: 0,
        seeds: 0,
        ratio: 0,
        trackers: probe?.trackers ?? [],
        magnetUri: isMagnetUri(source) ? source : undefined,
        torrentFilePath: resolvedTorrentFilePath,
        anonymousMode: Boolean(req.anonymousMode ?? this.settings.torrentAnonymousMode),
        files,
      };
    }

    const { schedule, initialPaused } = prepareScheduleForAdd(
      req.schedule,
      Boolean(req.startPaused)
    );

    const dirCheck = await validateSaveDirectory(
      requestedSaveDir,
      initialPaused ? null : totalBytes
    );
    if (!dirCheck.valid) {
      throw new Error(dirCheck.error || 'Invalid download folder');
    }
    const saveDir = dirCheck.normalizedPath;

    if (req.alwaysUseThisFolder) {
      if (this.settings.folderRoutingMode === 'per-category') {
        const cat = classifyFileName(baseName, kind);
        this.settings.categoryDownloadDirs = {
          ...this.settings.categoryDownloadDirs,
          [cat]: saveDir,
        };
      } else {
        this.settings.defaultDownloadDir = saveDir;
        this.settings.alwaysUseDefaultDir = true;
      }
    }
    this.recordRecentDir(saveDir);

    const rawRef = req.referrerUrl || req.requestHeaders?.Referer || req.requestHeaders?.referer;
    let referrerUrl: string | undefined;
    if (typeof rawRef === 'string' && rawRef.trim()) {
      try {
        const refParsed = new URL(rawRef.trim());
        if (refParsed.protocol === 'http:' || refParsed.protocol === 'https:') {
          refParsed.username = '';
          refParsed.password = '';
          referrerUrl = refParsed.toString();
        }
      } catch {
      }
    }

    const item: DownloadItem = {
      id: crypto.randomUUID(),
      kind,
      source,
      originalSource: kind === 'http' ? source : undefined,
      referrerUrl: kind === 'http' ? referrerUrl : undefined,
      name: baseName,
      saveDir,
      filePath: path.join(saveDir, baseName),
      category: classifyFileName(baseName, kind),
      status: initialPaused ? 'paused' : 'queued',
      totalBytes,
      downloadedBytes: 0,
      uploadedBytes: 0,
      downloadSpeed: 0,
      uploadSpeed: 0,
      etaSeconds: null,
      resumeSupported: kind === 'torrent',
      segments: [],
      torrent: torrentMeta,
      requestHeaders: req.requestHeaders,
      addedAt: Date.now(),
      retryCount: 0,
      schedule,
      priority: normalizeDownloadPriority(req.priority),
      queueOrder: this.nextQueueOrder++,
    };

    if (req.duplicateOverride) {
      this.pendingDuplicateChoices.set(item.id, req.duplicateOverride);
    }

    this.downloads.unshift(item);
    const schedNote = formatScheduleSummary(schedule);
    this.logger.info(
      'Queue',
      `Added ${item.name} (${kind.toUpperCase()})${schedNote ? ` (${schedNote})` : ''}`,
      item.id
    );
    this.emitAndSaveImmediate();

    if (!initialPaused && !options?.deferSchedule) {
      this.scheduleQueue();
    }

    this.markClipboardSourcesConsumed([rawSource]);
    return { ...item, requestHeaders: undefined };
  }

  async addBatchDownloads(
    reqs: AddDownloadRequest[],
    queueModeOverride?: QueueMode,
    maxConcurrentOverride?: number
  ): Promise<DownloadItem[]> {
    let settingsChanged = false;
    if (queueModeOverride && queueModeOverride !== this.settings.queueMode) {
      this.settings.queueMode = queueModeOverride;
      settingsChanged = true;
    }
    if (
      typeof maxConcurrentOverride === 'number' &&
      Number.isFinite(maxConcurrentOverride)
    ) {
      const clamped = Math.min(10, Math.max(1, Math.round(maxConcurrentOverride)));
      if (clamped !== this.settings.maxConcurrentDownloads) {
        this.settings.maxConcurrentDownloads = clamped;
        settingsChanged = true;
      }
    }
    if (settingsChanged) {
      this.callbacks.onSettingsUpdated?.({ ...this.settings });
      void this.store.save(this.downloads, this.settings);
    }
    const created: DownloadItem[] = [];
    for (let i = 0; i < reqs.length; i += 1) {
      const req = reqs[i];
      const item = await this.addDownload(
        {
          ...req,
          alwaysUseThisFolder: i === 0 ? req.alwaysUseThisFolder : false,
        },
        { deferSchedule: true }
      );
      created.push(item);
    }
    if (created.some((item) => item.status === 'queued')) {
      this.scheduleQueue();
    }
    this.markClipboardSourcesConsumed(reqs.map((r) => r.source));
    return created;
  }

  async scanMultiParts(
    url: string,
    requestHeaders?: Record<string, string>,
    pageCandidates?: Array<{ url: string; fileName?: string }>
  ): Promise<MultiPartScanResult> {
    return scanMultiParts(url, { requestHeaders, pageCandidates });
  }

  async pauseDownload(id: string): Promise<void> {
    const item = this.findItem(id);
    if (!item) return;

    if (item.kind === 'http') {
      this.httpEngine.pause(id);
      this.releaseEqualBucket(id);
    } else if (item.kind === 'media') {
      this.socialDownloader.cancel(id);
      this.activeMediaLimits.delete(id);
    } else {
      await this.torrentEngine.pause(id);
    }

    if (item.status !== 'completed') {
      item.status = 'paused';
      item.downloadSpeed = 0;
      item.uploadSpeed = 0;
      item.etaSeconds = null;
      for (const seg of item.segments) {
        seg.speed = 0;
        if (seg.status === 'active') seg.status = 'pending';
      }
      this.logger.info('Queue', `Paused ${item.name}`, item.id);
      this.emitAndSaveImmediate();
      this.scheduleQueue();
      this.broadcastStats();
    }
  }

  async resumeDownload(id: string): Promise<void> {
    const item = this.findItem(id);
    if (!item || item.status === 'completed') return;
    if (item.status === 'downloading' || item.status === 'probing' || item.status === 'queued') {
      return;
    }

    if (item.schedule?.startAt) {
      item.schedule = item.schedule.stopAt ? { stopAt: item.schedule.stopAt } : undefined;
    }

    item.status = 'queued';
    item.errorMessage = undefined;
    this.logger.info('Queue', `Queued ${item.name} for resume`, item.id);
    this.emitAndSaveImmediate();
    this.scheduleQueue();
    this.broadcastStats();
  }

  setDownloadPriority(id: string, priority: DownloadPriority): void {
    const item = this.findItem(id);
    if (!item || item.status === 'completed') return;
    const normalized = normalizeDownloadPriority(priority);
    if (item.priority === normalized) return;
    item.priority = normalized;
    this.logger.info('Queue', `Set priority for ${item.name} to ${normalized.toUpperCase()}`, item.id);
    this.emitAndSaveImmediate();
    this.scheduleQueue();
  }

  reorderDownloads(orderedIds: string[]): void {
    if (!Array.isArray(orderedIds) || orderedIds.length === 0) return;
    const byId = new Map(this.downloads.map((d) => [d.id, d]));
    const reordered: DownloadItem[] = [];
    const seen = new Set<string>();
    for (const id of orderedIds) {
      const item = byId.get(id);
      if (item && !seen.has(id)) {
        seen.add(id);
        reordered.push(item);
      }
    }
    for (const item of this.downloads) {
      if (!seen.has(item.id)) {
        reordered.push(item);
      }
    }
    reordered.forEach((item, idx) => {
      item.queueOrder = idx;
    });
    this.downloads = reordered;
    this.nextQueueOrder = reordered.length;
    this.logger.info('Queue', 'Updated download queue order');
    this.emitAndSaveImmediate();
    this.scheduleQueue();
  }

  async updateDownloadSchedule(
    id: string,
    rawSchedule: DownloadSchedule | null
  ): Promise<DownloadItem | null> {
    const item = this.findItem(id);
    if (!item || item.status === 'completed') return null;

    const nextSchedule = normalizeDownloadSchedule(rawSchedule);
    if (nextSchedule?.startAt && nextSchedule.startAt > Date.now()) {
      if (
        item.status === 'downloading' ||
        item.status === 'probing' ||
        item.status === 'queued' ||
        item.status === 'seeding'
      ) {
        await this.pauseDownload(item.id);
      }
    }

    item.schedule = nextSchedule;
    const summary = formatScheduleSummary(nextSchedule);
    this.logger.info(
      'Schedule',
      summary
        ? `Updated schedule for ${item.name}: ${summary}`
        : `Cleared schedule for ${item.name}`,
      item.id
    );
    this.emitAndSaveImmediate();
    await this.processSchedules();
    const updated = this.findItem(id);
    return updated ? { ...updated, requestHeaders: undefined } : null;
  }

  async updateDownloadInfo(
    id: string,
    patch: EditDownloadInfoRequest,
    resumeAfterEdit?: boolean
  ): Promise<DownloadItem | null> {
    const item = this.findItem(id);
    if (!item || item.status === 'completed') return null;

    const rawSource = typeof patch.source === 'string' ? patch.source.trim() : '';
    let nextSource = '';
    if (item.kind === 'torrent') {
      if (!isMagnetUri(rawSource) && !isTorrentFilePath(rawSource)) {
        throw new Error('Please enter a valid magnet URI or .torrent file path.');
      }
      if (isTorrentFilePath(rawSource) && !fs.existsSync(rawSource)) {
        throw new Error('Selected .torrent file does not exist on disk.');
      }
      nextSource = rawSource;
    } else {
      nextSource = validateHttpOrHttpsUrl(rawSource).toString();
    }

    const rawRef = typeof patch.referrerUrl === 'string' ? patch.referrerUrl.trim() : '';
    const nextReferrer =
      item.kind === 'http' && rawRef ? validateHttpOrHttpsUrl(rawRef).toString() : undefined;

    const rawName = typeof patch.name === 'string' ? patch.name.trim() : '';
    if (!rawName || rawName === '.' || rawName === '..') {
      throw new Error('Please enter a valid file name.');
    }
    const nextName = sanitizeFileName(rawName);
    if (!nextName || nextName === '.' || nextName === '..') {
      throw new Error('Please enter a valid file name.');
    }

    const rawSaveDir = typeof patch.saveDir === 'string' ? patch.saveDir.trim() : '';
    const dirCheck = await validateSaveDirectory(rawSaveDir, null);
    if (!dirCheck.valid) {
      throw new Error(dirCheck.error || 'Selected folder is not valid or writable.');
    }
    const nextSaveDir = dirCheck.normalizedPath;

    const wasActive =
      item.status === 'downloading' ||
      item.status === 'probing' ||
      item.status === 'queued' ||
      item.status === 'seeding';

    if (item.kind === 'http') {
      await this.httpEngine.pauseAndWait(id);
      this.releaseEqualBucket(id);
    } else if (item.kind === 'media') {
      this.socialDownloader.cancel(id);
      this.socialDownloader.clearTarget(id);
      this.activeMediaLimits.delete(id);
    } else {
      await this.torrentEngine.pause(id);
    }

    const oldFilePath = item.filePath;
    const oldSaveDir = item.saveDir;
    const nextFilePath = path.join(nextSaveDir, nextName);
    const sourceChanged = item.source !== nextSource;
    const locationChanged =
      normalizeComparablePath(oldFilePath) !== normalizeComparablePath(nextFilePath);

    if (patch.resetProgress) {
      const legacyPart = `${oldFilePath}.myload.part`;
      if (isPathInsideDir(oldSaveDir, legacyPart)) {
        await fs.promises.rm(legacyPart, { force: true }).catch(() => {});
      }
      if (item.partPath) {
        const expectedCachePart = `${sanitizeFileName(item.id)}.myload.part`;
        const allowedCacheDirs = [this.defaultCacheDir, this.settings.downloadCacheDir.trim()];
        const isSafePart =
          isPathInsideDir(oldSaveDir, item.partPath) ||
          allowedCacheDirs.some((dir) => Boolean(dir) && isPathInsideDir(dir, item.partPath!)) ||
          path.basename(item.partPath) === expectedCachePart;
        if (isSafePart) {
          await fs.promises.rm(item.partPath, { force: true }).catch(() => {});
        }
      }
      item.downloadedBytes = 0;
      item.uploadedBytes = 0;
      item.totalBytes = null;
      item.segments = [];
      item.resumeSupported = false;
      item.partPath = undefined;
      this.pendingSourceVerifications.delete(item.id);
    } else if (item.kind === 'http' && item.partPath && fs.existsSync(item.partPath) && locationChanged) {
      const cacheDirs = [this.defaultCacheDir, this.settings.downloadCacheDir.trim()];
      const isInCacheDir = cacheDirs.some(
        (dir) => Boolean(dir) && isPathInsideDir(dir, item.partPath!)
      );
      if (!isInCacheDir && isPathInsideDir(oldSaveDir, item.partPath)) {
        const nextLegacyPart = `${nextFilePath}.myload.part`;
        if (isPathInsideDir(nextSaveDir, nextLegacyPart)) {
          await replaceFileWithRetries(item.partPath, nextLegacyPart);
          item.partPath = nextLegacyPart;
        }
      }
    } else if (
      item.kind === 'torrent' &&
      locationChanged &&
      oldFilePath &&
      fs.existsSync(oldFilePath) &&
      isPathInsideDir(oldSaveDir, oldFilePath) &&
      isPathInsideDir(nextSaveDir, nextFilePath) &&
      !fs.existsSync(nextFilePath)
    ) {
      const st = await fs.promises.stat(oldFilePath).catch(() => null);
      if (st?.isFile()) {
        await replaceFileWithRetries(oldFilePath, nextFilePath);
      } else if (st?.isDirectory()) {
        await fs.promises.mkdir(nextSaveDir, { recursive: true });
        try {
          await fs.promises.rename(oldFilePath, nextFilePath);
        } catch {
          await fs.promises.cp(oldFilePath, nextFilePath, { recursive: true });
          await fs.promises.rm(oldFilePath, { recursive: true, force: true }).catch(() => {});
        }
      }
    }

    if (item.kind === 'http' && sourceChanged) {
      if (item.requestHeaders) {
        item.requestHeaders = stripUnsafeRedirectHeaders(
          item.requestHeaders,
          item.source,
          nextSource
        );
      }
      if (item.downloadedBytes === 0) {
        item.totalBytes = null;
        item.segments = [];
        item.resumeSupported = false;
        this.pendingSourceVerifications.delete(item.id);
      } else if (!patch.resetProgress) {
        this.pendingSourceVerifications.add(item.id);
      }
    }

    item.source = nextSource;
    item.originalSource = nextSource;
    item.referrerUrl = nextReferrer;
    if (item.kind === 'torrent' && item.torrent) {
      if (isMagnetUri(nextSource)) {
        item.torrent.magnetUri = nextSource;
        if (sourceChanged) {
          item.torrent.torrentFilePath = undefined;
        }
      } else {
        item.torrent.torrentFilePath = nextSource;
      }
    }
    if (item.kind === 'media') {
      const jobReq = this.pendingMediaJobs.get(id);
      if (jobReq) {
        jobReq.fileName = nextName;
        if (sourceChanged) {
          jobReq.url = nextSource;
          if (jobReq.items.length === 1) {
            jobReq.items[0] = {
              ...jobReq.items[0],
              sourceUrl: nextSource,
              ...(jobReq.items[0].mediaUrl ? { mediaUrl: nextSource } : {}),
            };
          }
        }
      }
    }

    item.name = nextName;
    item.saveDir = nextSaveDir;
    item.filePath = nextFilePath;
    item.category =
      item.kind === 'torrent' ? 'torrents' : classifyFileName(nextName, 'http');
    item.errorMessage = undefined;
    item.retryCount = 0;

    this.recordRecentDir(nextSaveDir);

    item.downloadSpeed = 0;
    item.uploadSpeed = 0;
    item.etaSeconds = null;
    for (const seg of item.segments) {
      seg.speed = 0;
      if (seg.status === 'active') seg.status = 'pending';
    }

    const shouldResume = resumeAfterEdit !== undefined ? resumeAfterEdit : wasActive;
    if (shouldResume) {
      if (item.schedule?.startAt) {
        item.schedule = item.schedule.stopAt ? { stopAt: item.schedule.stopAt } : undefined;
      }
      item.status = 'queued';
    } else if (wasActive) {
      item.status = 'paused';
    }

    this.logger.info(
      'Queue',
      `Updated info for ${item.name} -> ${redactSensitiveUrl(item.source)} (${item.saveDir})`,
      item.id
    );
    this.emitAndSaveImmediate();
    if (shouldResume) {
      this.scheduleQueue();
    }
    this.broadcastStats();
    return { ...item, requestHeaders: undefined };
  }

  async processSchedules(now = Date.now()): Promise<void> {
    if (this.shuttingDown) return;

    let changed = false;
    let shouldQueue = false;

    for (const item of [...this.downloads]) {
      if (item.status === 'completed' || !item.schedule) continue;

      if (item.schedule.startAt && now >= item.schedule.startAt) {
        const remainingStop = item.schedule.stopAt ?? null;
        if (remainingStop && now >= remainingStop) {
          item.schedule = undefined;
          changed = true;
          this.logger.info(
            'Schedule',
            `Schedule window elapsed without starting for ${item.name}`,
            item.id
          );
          continue;
        }

        item.schedule = remainingStop ? { stopAt: remainingStop } : undefined;
        changed = true;
        if (item.status === 'paused' || item.status === 'error') {
          item.status = 'queued';
          item.errorMessage = undefined;
          shouldQueue = true;
          this.logger.info('Schedule', `Scheduled start reached for ${item.name}`, item.id);
        }
      }

      if (item.schedule?.stopAt && now >= item.schedule.stopAt) {
        const remainingStart = item.schedule.startAt ?? null;
        item.schedule = remainingStart ? { startAt: remainingStart } : undefined;
        changed = true;
        if (
          item.status === 'downloading' ||
          item.status === 'probing' ||
          item.status === 'queued' ||
          item.status === 'seeding'
        ) {
          this.logger.info(
            'Schedule',
            `Scheduled stop reached — pausing ${item.name}`,
            item.id
          );
          await this.pauseDownload(item.id);
        }
      }
    }

    if (changed) {
      this.emitAndSaveImmediate();
    }
    if (shouldQueue) {
      this.scheduleQueue();
    }
  }

  async retryDownload(id: string): Promise<void> {
    const item = this.findItem(id);
    if (!item) return;
    item.errorMessage = undefined;
    item.retryCount = 0;
    item.status = 'queued';
    this.logger.info('Queue', `Retrying ${item.name}`, item.id);
    this.emitAndSaveImmediate();
    this.scheduleQueue();
  }

  async pauseAll(): Promise<void> {
    const targets = this.downloads.filter(
      (d) =>
        d.status === 'downloading' ||
        d.status === 'probing' ||
        d.status === 'queued' ||
        d.status === 'seeding'
    );
    await Promise.all(targets.map((d) => this.pauseDownload(d.id)));
  }

  async resumeAll(): Promise<void> {
    const targets = this.downloads.filter(
      (d) => d.status === 'paused' || d.status === 'error'
    );
    for (const item of targets) {
      item.status = 'queued';
      item.errorMessage = undefined;
    }
    if (targets.length > 0) {
      this.logger.info('Queue', `Resumed ${targets.length} download(s)`);
      this.emitAndSaveImmediate();
      this.scheduleQueue();
    }
  }

  async removeDownloads(ids: string[], deleteFiles: boolean): Promise<void> {
    const idSet = new Set(ids);
    const removed: DownloadItem[] = [];

    for (const id of ids) {
      const item = this.findItem(id);
      if (!item) continue;
      removed.push(item);

      try {
        if (item.kind === 'http') {
          this.httpEngine.cancel(id);
          this.releaseEqualBucket(id);
        } else if (item.kind === 'media') {
          this.socialDownloader.cancel(id);
          this.socialDownloader.clearTarget(id);
          this.pendingMediaJobs.delete(id);
          this.activeMediaLimits.delete(id);
        } else {
          await this.torrentEngine.remove(id, deleteFiles);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn('Queue', `Cleanup warning while removing ${item.name}: ${msg}`, id);
      }

      if (deleteFiles) {
        try {
          await deleteDownloadFiles(item, [
            this.defaultCacheDir,
            this.settings.downloadCacheDir.trim(),
          ]);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.logger.warn('Queue', `Unable to delete files for ${item.name}: ${msg}`, id);
        }
      }
    }

    this.downloads = this.downloads.filter((d) => !idSet.has(d.id));
    if (removed.length > 0) {
      this.logger.info(
        'Queue',
        `Removed ${removed.length} item(s)${deleteFiles ? ' (with files deleted)' : ''}`
      );
      this.emitAndSaveImmediate();
      this.scheduleQueue();
      this.broadcastStats();
    }
  }

  updateTorrentFiles(id: string, selectedIndices: number[]): void {
    const item = this.findItem(id);
    if (!item || item.kind !== 'torrent' || !item.torrent) return;

    const wanted = new Set(selectedIndices);
    item.torrent.files = item.torrent.files.map((f) => ({
      ...f,
      selected: wanted.has(f.index),
    }));
    const total = item.torrent.files
      .filter((f) => f.selected)
      .reduce((sum, f) => sum + f.length, 0);
    if (total > 0) {
      item.totalBytes = total;
    }

    this.torrentEngine.updateFileSelection(id, selectedIndices);
    this.emitAndSaveImmediate();
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    const next: AppSettings = {
      ...this.settings,
      ...patch,
      filterTabOrder: patch.filterTabOrder
        ? normalizeFilterTabOrder(patch.filterTabOrder)
        : this.settings.filterTabOrder,
    };
    next.maxConcurrentDownloads = Number.isFinite(next.maxConcurrentDownloads)
      ? Math.min(10, Math.max(1, Math.round(next.maxConcurrentDownloads)))
      : this.settings.maxConcurrentDownloads;
    next.httpConnections = Number.isFinite(next.httpConnections)
      ? Math.min(32, Math.max(1, Math.round(next.httpConnections)))
      : this.settings.httpConnections;
    next.useDownloadCacheDir = Boolean(next.useDownloadCacheDir);
    if (typeof next.downloadCacheDir === 'string') {
      next.downloadCacheDir = next.downloadCacheDir.trim() || this.defaultCacheDir;
    } else {
      next.downloadCacheDir = this.defaultCacheDir;
    }

    const prevSequential = this.settings.torrentSequentialDownload;
    const prevWatch = this.settings.watchClipboard;
    const prevBridgeEnabled = this.settings.browserBridgeEnabled;
    const prevBridgePort = this.settings.browserBridgePort;
    const throttleChanged =
      this.settings.downloadSpeedLimitEnabled !== next.downloadSpeedLimitEnabled ||
      this.settings.downloadSpeedLimitValue !== next.downloadSpeedLimitValue ||
      this.settings.downloadSpeedLimitUnit !== next.downloadSpeedLimitUnit ||
      this.settings.gamingModeEnabled !== next.gamingModeEnabled ||
      this.settings.gamingModeProfile !== next.gamingModeProfile ||
      this.settings.queueMode !== next.queueMode;
    this.settings = next;

    this.applyThrottleSettings();
    if (prevSequential !== next.torrentSequentialDownload) {
      this.torrentEngine.setSequentialDownload(next.torrentSequentialDownload);
    }
    if (throttleChanged) {
      this.scheduleRunningMediaLimitSync();
    }
    if (prevWatch !== next.watchClipboard) {
      this.syncClipboardWatcher();
    }
    if (
      prevBridgeEnabled !== next.browserBridgeEnabled ||
      prevBridgePort !== next.browserBridgePort
    ) {
      void this.syncBridge();
    }

    if (!next.keepSeedingAfterComplete) {
      for (const item of this.downloads) {
        if (item.kind === 'torrent' && item.status === 'seeding') {
          void this.torrentEngine.pause(item.id).then(() => {
            item.status = 'completed';
            item.uploadSpeed = 0;
            this.emitAndSaveImmediate();
          });
        }
      }
    }

    this.callbacks.onSettingsUpdated?.({ ...this.settings });
    this.scheduleQueue();
    this.broadcastStats();
    void this.store.save(this.downloads, this.settings);
    return { ...this.settings };
  }

  resetSettings(): AppSettings {
    const fresh = createDefaultSettings(this.defaultDownloadDir, this.defaultCacheDir);
    return this.updateSettings(fresh);
  }

  getDefaultDownloadCacheDir(): string {
    return this.defaultCacheDir;
  }

  private getEffectiveCacheDir(): string | undefined {
    if (!this.settings.useDownloadCacheDir) return undefined;
    return this.settings.downloadCacheDir.trim() || this.defaultCacheDir;
  }

  async clearUnusedDownloadCache(): Promise<{ removedFiles: number; freedBytes: number }> {
    const dirsToScan = Array.from(
      new Set(
        [this.defaultCacheDir, this.settings.downloadCacheDir.trim()]
          .filter((d) => Boolean(d))
          .map((d) => path.resolve(d))
      )
    );
    const protectedParts = new Set<string>();
    let hasActiveMedia = false;
    for (const item of this.downloads) {
      if (item.kind === 'media' && (item.status === 'downloading' || item.status === 'probing')) {
        hasActiveMedia = true;
      }
      if (item.status === 'completed') continue;
      if (item.partPath) {
        protectedParts.add(normalizeComparablePath(item.partPath));
      }
      const expectedName = `${sanitizeFileName(item.id)}.myload.part`;
      for (const dir of dirsToScan) {
        protectedParts.add(normalizeComparablePath(path.join(dir, expectedName)));
      }
    }

    let removedFiles = 0;
    let freedBytes = 0;

    for (const dir of dirsToScan) {
      if (!fs.existsSync(dir)) continue;
      const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        const cmpFull = normalizeComparablePath(fullPath);
        if (entry.isDirectory()) {
          if (entry.name.startsWith('.myload-sp-') && !hasActiveMedia) {
            const dirBytes = await measureDirectoryBytes(fullPath);
            await fs.promises.rm(fullPath, { recursive: true, force: true }).catch(() => {});
            removedFiles += 1;
            freedBytes += dirBytes;
          }
          continue;
        }
        const isOrphanPart = entry.name.endsWith('.myload.part') && !protectedParts.has(cmpFull);
        const isOrphanMoving = entry.name.endsWith('.myload.moving');
        const isOrphanMediaPart =
          !hasActiveMedia &&
          !entry.name.endsWith('.myload.part') &&
          (entry.name.endsWith('.part') || entry.name.endsWith('.ytdl'));
        if (!isOrphanPart && !isOrphanMoving && !isOrphanMediaPart) {
          continue;
        }
        try {
          const st = await fs.promises.stat(fullPath);
          await fs.promises.rm(fullPath, { force: true });
          removedFiles += 1;
          freedBytes += st.size;
        } catch {
        }
      }
    }

    if (removedFiles > 0) {
      this.logger.info(
        'Cache',
        `Cleared ${removedFiles} unused cache file(s) (${freedBytes} bytes)`
      );
    }

    return { removedFiles, freedBytes };
  }

  private async refreshHttpSource(
    item: DownloadItem,
    _reason: string
  ): Promise<{ url: string; probe: ProbeResult } | null> {
    const target = this.findItem(item.id) ?? item;
    const effectiveHeaders =
      target.referrerUrl && !target.requestHeaders?.Referer && !target.requestHeaders?.referer
        ? { ...target.requestHeaders, Referer: target.referrerUrl }
        : target.requestHeaders;

    const refreshed = await refreshExpiredDownloadLink({
      item: target,
      requestHeaders: effectiveHeaders,
      fetchPage: async (url, headers) => {
        const res = await this.httpEngine.fetchBuffer(
          url,
          headers,
          2 * 1024 * 1024,
          REQUEST_TIMEOUT_MS
        );
        const ctHeader = res.headers['content-type'];
        const contentType = Array.isArray(ctHeader) ? ctHeader[0] : ctHeader || '';
        return {
          text: res.buffer.toString('utf-8'),
          finalUrl: res.finalUrl,
          contentType,
        };
      },
      probeUrl: (url, headers) => this.httpEngine.probeUrl(url, headers, REQUEST_TIMEOUT_MS),
      logger: this.logger,
    });

    if (!refreshed) return null;

    target.source = refreshed.url;
    this.scheduleSave();
    return {
      url: refreshed.url,
      probe: refreshed.probe,
    };
  }

  getLogs(): LogEntry[] {
    return this.logger.getEntries();
  }

  clearLogs(): void {
    this.logger.clear();
    this.callbacks.onLogsCleared?.();
  }

  formatLogsForExport(): string {
    return this.logger.formatForExport();
  }

  formatDownloadsForExport(ids?: string[]): string {
    const target =
      ids && ids.length > 0
        ? this.downloads.filter((d) => ids.includes(d.id))
        : this.downloads;
    return target.map((d) => d.source).join('\n');
  }

  cancelPowerCountdown(): void {
    this.powerManager.cancelCountdown();
    this.logger.info('Power', 'Scheduled power action canceled by user');
  }

  async executePowerNow(): Promise<void> {
    await this.powerManager.executeNow();
  }

  async shutdown(): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;

    if (this.statsTimer) clearInterval(this.statsTimer);
    if (this.clipboardTimer) clearInterval(this.clipboardTimer);
    if (this.scheduleTimer) clearInterval(this.scheduleTimer);
    if (this.mediaLimitRestartTimer) clearTimeout(this.mediaLimitRestartTimer);
    if (this.emitTimer) clearTimeout(this.emitTimer);
    if (this.saveTimer) clearTimeout(this.saveTimer);

    for (const item of this.downloads) {
      if (item.kind === 'http' && this.httpEngine.isRunning(item.id)) {
        this.httpEngine.pause(item.id);
      }
    }
    this.socialDownloader.cancelAll();

    this.dlThrottle.dispose();
    for (const bucket of this.equalBuckets.values()) {
      bucket.dispose();
    }
    this.equalBuckets.clear();
    this.networkBalancer.dispose();
    this.powerManager.dispose();
    await this.bridge.stop();
    await this.torrentEngine.destroyAll();
    await this.store.save(this.downloads, this.settings);
    await this.store.flush();
    await this.logger.flush();
  }

  private scheduleQueue(): void {
    if (this.shuttingDown) return;

    const runningCount = this.downloads.filter(
      (d) => d.status === 'downloading' || d.status === 'probing'
    ).length;

    let maxConcurrent =
      this.settings.queueMode === 'sequential'
        ? 1
        : this.settings.maxConcurrentDownloads;

    if (this.settings.gamingModeEnabled) {
      maxConcurrent =
        this.settings.gamingModeProfile === 'gaming'
          ? Math.min(1, maxConcurrent)
          : Math.min(2, maxConcurrent);
    }

    const slots = Math.max(0, maxConcurrent - runningCount);
    if (slots === 0) {
      this.syncPreventSleep();
      this.applyThrottleSettings();
      return;
    }

    const queued = sortQueuedForScheduling(
      [...this.downloads].reverse().filter((d) => d.status === 'queued')
    );

    for (const item of queued.slice(0, slots)) {
      const override = this.pendingDuplicateChoices.get(item.id);
      this.pendingDuplicateChoices.delete(item.id);
      this.startItem(item, override);
    }

    this.syncPreventSleep();
    this.applyThrottleSettings();
  }

  private startItem(
    item: DownloadItem,
    duplicateOverride?: 'auto-rename' | 'overwrite'
  ): void {
    if (item.kind === 'http') {
      if (this.httpEngine.isRunning(item.id)) return;
      const effectiveConnections = this.settings.gamingModeEnabled
        ? this.settings.gamingModeProfile === 'gaming'
          ? Math.min(2, this.settings.httpConnections)
          : Math.min(4, this.settings.httpConnections)
        : this.settings.httpConnections;
      const effectiveCacheDir = this.getEffectiveCacheDir();
      const reservedPaths = new Set<string>();
      for (const other of this.downloads) {
        if (other.id !== item.id && other.status !== 'completed' && other.filePath) {
          reservedPaths.add(normalizeComparablePath(other.filePath));
        }
      }
      const effectiveHeaders =
        item.referrerUrl && !item.requestHeaders?.Referer && !item.requestHeaders?.referer
          ? { ...item.requestHeaders, Referer: item.referrerUrl }
          : item.requestHeaders;
      const itemBucket = this.getOrCreateEqualBucket(item.id);
      const verifySourceBeforeResume = this.pendingSourceVerifications.delete(item.id);
      item.status = 'probing';
      void this.httpEngine.start(
        {
          ...item,
          requestHeaders: effectiveHeaders,
        },
        {
          connections: effectiveConnections,
          maxRetries: this.settings.maxRetries,
          requestTimeoutMs: REQUEST_TIMEOUT_MS,
          duplicatePolicy: this.settings.duplicatePolicy,
          duplicateOverride,
          cacheDir: effectiveCacheDir,
          reservedPaths,
          throttleOverride: itemBucket,
          verifySourceBeforeResume,
          onRefreshSource: this.settings.autoRefreshExpiredLinks
            ? (curr, reason) => this.refreshHttpSource(curr, reason)
            : undefined,
          onProgress: (patch) => {
            Object.assign(item, patch);
            this.scheduleEmit();
            this.scheduleSave();
            this.syncPreventSleep();
          },
          onComplete: (finalPath, totalBytes) => {
            this.releaseEqualBucket(item.id);
            item.filePath = finalPath;
            item.partPath = undefined;
            item.name = path.basename(finalPath);
            item.category = classifyFileName(item.name, 'http');
            item.totalBytes = totalBytes;
            item.downloadedBytes = totalBytes;
            item.downloadSpeed = 0;
            item.etaSeconds = 0;
            item.status = 'completed';
            item.completedAt = Date.now();
            item.requestHeaders = undefined;
            this.onItemFinished(item);
          },
          onError: (message) => {
            this.releaseEqualBucket(item.id);
            item.status = 'error';
            item.downloadSpeed = 0;
            item.etaSeconds = null;
            item.errorMessage = message;
            this.handleCriticalStorageError(item, message);
            this.emitAndSaveImmediate();
            this.scheduleQueue();
            this.applyThrottleSettings();
            this.broadcastStats();
          },
        }
      );
      return;
    }

    if (item.kind === 'media') {
      if (this.socialDownloader.isRunning(item.id)) return;
      const jobReq = this.pendingMediaJobs.get(item.id);
      if (!jobReq) {
        item.status = 'error';
        item.errorMessage = 'Media job data unavailable — please re-add from extension';
        this.emitAndSaveImmediate();
        this.scheduleQueue();
        return;
      }
      const limitRateBytesPerSec = this.getEffectiveMediaSpeedLimit();
      this.activeMediaLimits.set(item.id, limitRateBytesPerSec);
      item.resumeSupported = jobReq.platform !== 'spotify';
      item.status = 'probing';
      void this.socialDownloader.executeJob(item.id, jobReq, {
        saveDir: item.saveDir,
        cacheDir: this.getEffectiveCacheDir(),
        limitRateBytesPerSec,
        onProgress: (patch) => {
          if (
            !this.socialDownloader.isRunning(item.id) ||
            (item.status !== 'downloading' && item.status !== 'probing')
          ) {
            return;
          }
          Object.assign(item, patch);
          this.scheduleEmit();
          this.scheduleSave();
          this.syncPreventSleep();
        },
        onComplete: (finalPath, totalBytes, displayName) => {
          if (
            !this.socialDownloader.isRunning(item.id) ||
            (item.status !== 'downloading' && item.status !== 'probing')
          ) {
            return;
          }
          this.pendingMediaJobs.delete(item.id);
          this.activeMediaLimits.delete(item.id);
          this.socialDownloader.clearTarget(item.id);
          item.filePath = finalPath;
          item.name = displayName || path.basename(finalPath);
          item.category = classifyFileName(item.name, 'http');
          item.totalBytes = totalBytes;
          item.downloadedBytes = totalBytes;
          item.downloadSpeed = 0;
          item.etaSeconds = 0;
          item.status = 'completed';
          item.completedAt = Date.now();
          this.onItemFinished(item);
        },
        onError: (message) => {
          this.activeMediaLimits.delete(item.id);
          if (item.status !== 'downloading' && item.status !== 'probing') {
            return;
          }
          item.status = 'error';
          item.downloadSpeed = 0;
          item.etaSeconds = null;
          item.errorMessage = message;
          this.handleCriticalStorageError(item, message);
          this.emitAndSaveImmediate();
          this.scheduleQueue();
          this.applyThrottleSettings();
          this.broadcastStats();
        },
      });
      return;
    }

    if (this.torrentEngine.isRunning(item.id)) return;
    item.status = 'downloading';
    void this.torrentEngine.start(item, {
      keepSeedingAfterComplete: this.settings.keepSeedingAfterComplete,
      sequentialDownload: this.settings.torrentSequentialDownload,
      onProgress: (patch) => {
        Object.assign(item, patch);
        this.scheduleEmit();
        this.scheduleSave();
        this.syncPreventSleep();
      },
      onDownloadComplete: (finalPath, totalBytes, keepSeeding) => {
        item.filePath = finalPath;
        item.totalBytes = totalBytes;
        item.downloadedBytes = totalBytes;
        item.downloadSpeed = 0;
        item.etaSeconds = keepSeeding ? null : 0;
        item.status = keepSeeding ? 'seeding' : 'completed';
        if (!keepSeeding) {
          item.uploadSpeed = 0;
        }
        item.completedAt = Date.now();
        this.onItemFinished(item);
      },
      onError: (message) => {
        item.status = 'error';
        item.downloadSpeed = 0;
        item.uploadSpeed = 0;
        item.etaSeconds = null;
        item.errorMessage = message;
        this.handleCriticalStorageError(item, message);
        this.emitAndSaveImmediate();
        this.scheduleQueue();
        this.broadcastStats();
      },
    });
  }

  private onItemFinished(item: DownloadItem): void {
    this.emitAndSaveImmediate();
    this.callbacks.onDownloadCompleted?.({ ...item });

    if (this.settings.desktopNotifications) {
      this.callbacks.showNotification?.('Download completed', item.name);
    }

    this.scheduleQueue();
    this.applyThrottleSettings();
    this.broadcastStats();
    this.checkAutoPowerTrigger();
  }

  private checkAutoPowerTrigger(): void {
    const action = this.settings.autoPowerAction;
    if (action === 'off') return;

    const stillDownloading = this.downloads.some(
      (d) =>
        d.status === 'downloading' ||
        d.status === 'probing' ||
        d.status === 'queued'
    );
    if (stillDownloading) return;

    this.logger.info('Power', `All downloads finished; starting 60s countdown for "${action}"`);
    this.settings.autoPowerAction = 'off';
    this.callbacks.onSettingsUpdated?.({ ...this.settings });
    void this.store.save(this.downloads, this.settings);
    this.powerManager.startCountdown(action as Exclude<PowerAction, 'off'>, 60);
  }

  private getEffectiveMediaSpeedLimit(): number | null {
    const userDl = speedToBytesPerSec(
      this.settings.downloadSpeedLimitEnabled,
      this.settings.downloadSpeedLimitValue,
      this.settings.downloadSpeedLimitUnit
    );
    let limit = this.settings.gamingModeEnabled
      ? (this.networkBalancer.getEffectiveLimits().downloadLimit ?? userDl)
      : userDl;

    if (this.settings.queueMode === 'parallel-equal') {
      const activeItems = this.downloads.filter(
        (d) => d.status === 'downloading' || d.status === 'probing'
      );
      if (activeItems.length >= 2 && limit !== null) {
        limit = Math.max(32 * 1024, Math.floor(limit / activeItems.length));
      }
    }
    return limit;
  }

  private scheduleRunningMediaLimitSync(): void {
    if (this.mediaLimitRestartTimer) {
      clearTimeout(this.mediaLimitRestartTimer);
    }
    this.mediaLimitRestartTimer = setTimeout(() => {
      this.mediaLimitRestartTimer = null;
      if (this.shuttingDown) return;
      const nextLimit = this.getEffectiveMediaSpeedLimit();
      for (const item of this.downloads) {
        if (
          item.kind !== 'media' ||
          (item.status !== 'downloading' && item.status !== 'probing')
        ) {
          continue;
        }
        if (this.activeMediaLimits.get(item.id) === nextLimit) {
          continue;
        }
        this.socialDownloader.cancel(item.id);
        this.activeMediaLimits.delete(item.id);
        const targetId = item.id;
        setTimeout(() => {
          if (this.shuttingDown) return;
          const current = this.findItem(targetId);
          if (
            !current ||
            (current.status !== 'downloading' && current.status !== 'probing')
          ) {
            return;
          }
          this.startItem(current);
        }, 180);
      }
    }, 350);
  }

  private applyThrottleSettings(): void {
    const userDl = speedToBytesPerSec(
      this.settings.downloadSpeedLimitEnabled,
      this.settings.downloadSpeedLimitValue,
      this.settings.downloadSpeedLimitUnit
    );
    const userUl = speedToBytesPerSec(
      this.settings.uploadSpeedLimitEnabled,
      this.settings.uploadSpeedLimitValue,
      this.settings.uploadSpeedLimitUnit
    );

    const activeItems = this.downloads.filter(
      (d) => d.status === 'downloading' || d.status === 'probing'
    );
    const currentDlSpeed = activeItems.reduce((sum, d) => sum + d.downloadSpeed, 0);
    if (currentDlSpeed > this.observedAggregatePeak) {
      this.observedAggregatePeak = currentDlSpeed;
    }

    this.torrentEngine.setMaxConns(this.settings.gamingModeEnabled ? 32 : 150);
    this.networkBalancer.configure({
      enabled: this.settings.gamingModeEnabled,
      active: activeItems.length > 0,
      profile: this.settings.gamingModeProfile,
      userDownloadCap: userDl,
      userUploadCap: userUl,
      currentDownloadSpeed: currentDlSpeed,
    });

    const effective = this.networkBalancer.getEffectiveLimits();
    this.syncBalancedLimits(effective.downloadLimit, effective.uploadLimit);
  }

  private syncBalancedLimits(dlLimit: number | null, ulLimit: number | null): void {
    const activeItems = this.downloads.filter(
      (d) => d.status === 'downloading' || d.status === 'probing'
    );
    const currentDlSpeed = activeItems.reduce((sum, d) => sum + d.downloadSpeed, 0);

    if (this.settings.queueMode === 'parallel-equal' && activeItems.length >= 2) {
      const aggregateCap =
        dlLimit !== null
          ? dlLimit
          : Math.max(
              512 * 1024,
              Math.round(Math.max(this.observedAggregatePeak, currentDlSpeed) * 1.12)
            );
      const perItemShare = Math.max(
        32 * 1024,
        Math.floor(aggregateCap / activeItems.length)
      );
      this.dlThrottle.setLimit(dlLimit);
      for (const item of activeItems) {
        if (item.kind === 'http') {
          this.getOrCreateEqualBucket(item.id).setLimit(perItemShare);
        }
      }
      const activeTorrentCount = activeItems.filter((d) => d.kind === 'torrent').length;
      const torrentLimit =
        activeTorrentCount > 0 ? perItemShare * activeTorrentCount : dlLimit;
      this.torrentEngine.setLimits(torrentLimit, ulLimit);
      return;
    }

    this.dlThrottle.setLimit(dlLimit);
    for (const bucket of this.equalBuckets.values()) {
      bucket.setLimit(dlLimit);
    }
    this.torrentEngine.setLimits(dlLimit, ulLimit);
  }

  private handleCriticalStorageError(failedItem: DownloadItem, message: string): void {
    if (!/^Storage full\b|^Not enough storage space\b/i.test(message)) {
      return;
    }
    const failedRoot = path.parse(path.resolve(failedItem.saveDir)).root.toLowerCase();
    let pausedOthers = 0;
    for (const other of this.downloads) {
      if (other.id === failedItem.id) continue;
      if (
        other.status !== 'downloading' &&
        other.status !== 'probing' &&
        other.status !== 'queued'
      ) {
        continue;
      }
      const otherRoot = path.parse(path.resolve(other.saveDir)).root.toLowerCase();
      if (otherRoot === failedRoot) {
        if (other.kind === 'http') {
          this.httpEngine.pause(other.id);
          this.releaseEqualBucket(other.id);
        } else if (other.kind === 'media') {
          this.socialDownloader.cancel(other.id);
          this.activeMediaLimits.delete(other.id);
        } else {
          void this.torrentEngine.pause(other.id);
        }
        other.status = 'paused';
        other.downloadSpeed = 0;
        other.uploadSpeed = 0;
        other.etaSeconds = null;
        other.errorMessage = message;
        pausedOthers += 1;
      }
    }
    if (pausedOthers > 0) {
      this.logger.warn(
        'Storage',
        `Storage full on ${failedRoot || failedItem.saveDir}; paused ${pausedOthers} other queued/active download(s).`
      );
    }
    this.callbacks.showNotification?.('Storage full', message);
  }

  private getOrCreateEqualBucket(id: string): TokenBucket {
    let bucket = this.equalBuckets.get(id);
    if (!bucket) {
      bucket = new TokenBucket(this.dlThrottle.getLimit());
      this.equalBuckets.set(id, bucket);
    }
    return bucket;
  }

  private releaseEqualBucket(id: string): void {
    const bucket = this.equalBuckets.get(id);
    if (!bucket) return;
    this.equalBuckets.delete(id);
    bucket.dispose();
  }

  private async handleBridgeMediaDownload(
    req: SocialDownloadRequest
  ): Promise<{ ok: boolean; count: number; mode?: 'confirm' | 'started'; error?: string }> {
    if (!req.items || req.items.length === 0) {
      return { ok: false, count: 0, error: 'Select at least one media item to download.' };
    }

    const suggestedFileName = deriveSocialPrimaryItemName(req);
    const promptReq: SocialDownloadRequest = {
      ...req,
      fileName: req.fileName?.trim() || suggestedFileName,
    };

    if (this.settings.useCompactDownloadPopup) {
      this.callbacks.onOpenCompactPopup?.({
        mode: 'confirm',
        socialRequest: promptReq,
      });
    } else {
      this.callbacks.onFocusRequested?.();
      this.callbacks.onBrowserIntercept?.({
        url: promptReq.url,
        fileName: suggestedFileName,
        socialRequest: promptReq,
      });
    }

    this.logger.info(
      'Media',
      `Opened confirmation dialog for ${req.platform} media: ${suggestedFileName}`
    );
    return { ok: true, count: req.items.length, mode: 'confirm' };
  }

  async addSocialDownload(req: SocialDownloadRequest): Promise<DownloadItem[]> {
    const created: DownloadItem[] = [];
    const customSaveDir = req.saveDir?.trim() || '';
    const startPaused = Boolean(req.startPaused);
    let appliedFolderDefault = false;

    if (req.platform === 'instagram' || req.platform === 'tiktok' || req.platform === 'custom') {
      const directSlides = req.items.filter((item) => isDirectHttpSlide(req, item));
      const toolItems = req.items.filter((item) => !isDirectHttpSlide(req, item));
      const referer =
        req.platform === 'instagram'
          ? 'https://www.instagram.com/'
          : req.platform === 'tiktok'
            ? 'https://www.tiktok.com/'
            : req.url;

      for (const slide of directSlides) {
        const ext = slide.ext || (slide.kind === 'image' ? 'jpg' : 'mp4');
        const singleCustomName =
          req.items.length === 1 && req.fileName?.trim()
            ? sanitizeFileName(req.fileName.trim())
            : undefined;
        const baseName =
          singleCustomName ||
          sanitizeFileName(`${slide.title || req.title || 'slide'}.${ext}`);
        const item = await this.addDownload({
          source: slide.mediaUrl!,
          kind: 'http',
          saveDir: customSaveDir,
          fileName: baseName,
          startPaused,
          alwaysUseThisFolder: !appliedFolderDefault ? Boolean(req.alwaysUseThisFolder) : false,
          requestHeaders: { Referer: referer },
          schedule: req.schedule,
        });
        appliedFolderDefault = true;
        created.push(item);
      }

      for (const toolItem of toolItems) {
        const item = await this.enqueueSingleMediaJob(
          {
            ...req,
            title: toolItem.title || req.title,
            fileName: req.items.length === 1 ? req.fileName : undefined,
            items: [toolItem],
          },
          !appliedFolderDefault
        );
        appliedFolderDefault = true;
        created.push(item);
      }

      return created;
    }

    const single = await this.enqueueSingleMediaJob(req, true);
    created.push(single);
    return created;
  }

  private async enqueueSingleMediaJob(
    req: SocialDownloadRequest,
    applyFolderDefault: boolean
  ): Promise<DownloadItem> {
    const displayName = deriveSocialPrimaryItemName(req);
    const requestedSaveDir =
      req.saveDir?.trim() || resolveSaveDirForFile(this.settings, displayName, 'http');
    const dirCheck = await validateSaveDirectory(requestedSaveDir, null);
    if (!dirCheck.valid) {
      throw new Error(dirCheck.error || 'Invalid download folder');
    }

    if (applyFolderDefault && req.alwaysUseThisFolder) {
      if (this.settings.folderRoutingMode === 'per-category') {
        const cat = classifyFileName(displayName, 'http');
        this.settings.categoryDownloadDirs = {
          ...this.settings.categoryDownloadDirs,
          [cat]: dirCheck.normalizedPath,
        };
      } else {
        this.settings.defaultDownloadDir = dirCheck.normalizedPath;
        this.settings.alwaysUseDefaultDir = true;
      }
      this.callbacks.onSettingsUpdated?.({ ...this.settings });
    }
    this.recordRecentDir(dirCheck.normalizedPath);

    const { schedule, initialPaused } = prepareScheduleForAdd(
      req.schedule,
      Boolean(req.startPaused)
    );
    const item: DownloadItem = {
      id: crypto.randomUUID(),
      kind: 'media',
      source: req.url,
      name: displayName,
      saveDir: dirCheck.normalizedPath,
      filePath: path.join(dirCheck.normalizedPath, sanitizeFileName(displayName)),
      category: classifyFileName(displayName, 'http'),
      status: initialPaused ? 'paused' : 'queued',
      totalBytes: null,
      downloadedBytes: 0,
      uploadedBytes: 0,
      downloadSpeed: 0,
      uploadSpeed: 0,
      etaSeconds: null,
      resumeSupported: false,
      segments: [],
      addedAt: Date.now(),
      retryCount: 0,
      schedule,
    };

    this.pendingMediaJobs.set(item.id, req);
    this.downloads.unshift(item);
    const schedNote = formatScheduleSummary(schedule);
    this.logger.info(
      'Media',
      `${initialPaused ? 'Added paused' : 'Queued'} ${req.platform} media: ${item.name}${schedNote ? ` (${schedNote})` : ''}`,
      item.id
    );
    this.emitAndSaveImmediate();
    if (!initialPaused) {
      this.scheduleQueue();
    }
    return item;
  }

  private async syncBridge(): Promise<void> {
    if (!this.enableBridge || !this.settings.browserBridgeEnabled) {
      await this.bridge.stop();
      return;
    }
    const port = Math.min(65535, Math.max(1024, Math.floor(this.settings.browserBridgePort || 49173)));
    await this.bridge.start(port);
  }

  private async handleBrowserIntercept(
    incomingPayload: BrowserInterceptPayload
  ): Promise<'confirm' | 'started'> {
    let payload: BrowserInterceptPayload = { ...incomingPayload };
    const requestHeaders: Record<string, string> = {};
    if (payload.cookie) requestHeaders.Cookie = payload.cookie;
    if (payload.referrer) {
      requestHeaders.Referer = payload.referrer;
      try {
        requestHeaders.Origin = new URL(payload.referrer).origin;
      } catch {
      }
    }
    if (payload.userAgent) requestHeaders['User-Agent'] = payload.userAgent;

    const headersOpt = Object.keys(requestHeaders).length > 0 ? requestHeaders : undefined;

    if (payload.torrentDataBase64) {
      try {
        const buf = Buffer.from(payload.torrentDataBase64, 'base64');
        const cached = await saveTorrentBufferToCache(buf, this.torrentsCacheDir);
        payload = {
          ...payload,
          url: cached.filePath,
          fileName: cached.probe.fileName,
          fileSize: cached.probe.totalBytes,
          mime: 'application/x-bittorrent',
          torrentDataBase64: undefined,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn('Bridge', `Failed to decode base64 torrent payload: ${msg}`);
        payload.torrentDataBase64 = undefined;
      }
    } else if (
      isHttpUrl(payload.url) &&
      (/application\/x-bittorrent/i.test(payload.mime || '') ||
        this.isTorrentUrlHint(payload.url, payload.fileName))
    ) {
      try {
        const cached = await this.resolveRemoteTorrentToLocal(payload.url, headersOpt);
        payload = {
          ...payload,
          url: cached.filePath,
          fileName: cached.probe.fileName,
          fileSize: cached.probe.totalBytes,
          mime: 'application/x-bittorrent',
        };
      } catch {
      }
    }

    const label = payload.fileName || redactSensitiveUrl(payload.url);
    this.logger.info('Bridge', `Intercepted browser download: ${label}`);

    const shouldAutoStart =
      this.settings.autoDownloadOnClick || !this.settings.showConfirmationDialog;

    if (shouldAutoStart) {
      try {
        if (this.settings.detectMultiPartEnabled) {
          const scan = await this.scanMultiParts(
            payload.url,
            headersOpt,
            payload.relatedParts
          ).catch(() => ({ matched: false, baseName: '', parts: [] }));

          if (scan.matched && !this.settings.multiPartDontAskAgain) {
            if (this.settings.useCompactDownloadPopup) {
              this.callbacks.onOpenCompactPopup?.({
                mode: 'confirm',
                initialPayload: payload,
              });
            } else {
              this.callbacks.onFocusRequested?.();
              this.callbacks.onBrowserIntercept?.(payload);
            }
            return 'confirm';
          }

          if (
            scan.matched &&
            this.settings.multiPartDontAskAgain &&
            this.settings.multiPartDefaultAction === 'all'
          ) {
            const created = await this.addBatchDownloads(
              scan.parts.map((p) => ({
                source: p.url,
                saveDir: resolveSaveDirForFile(
                  this.settings,
                  p.fileName || deriveNameFromSource(p.url, 'http'),
                  'http'
                ),
                fileName: p.fileName,
                requestHeaders: headersOpt,
                referrerUrl: payload.referrer,
              }))
            );
            if (this.settings.useCompactDownloadPopup && created[0]) {
              this.callbacks.onOpenCompactPopup?.({
                mode: 'progress',
                downloadId: created[0].id,
                downloadIds: created.map((d) => d.id),
              });
            }
            return 'started';
          }
        }

        const interceptKind: DownloadKind =
          isMagnetUri(payload.url) || isTorrentFilePath(payload.url) ? 'torrent' : 'http';
        const item = await this.addDownload({
          source: payload.url,
          saveDir: resolveSaveDirForFile(
            this.settings,
            payload.fileName || deriveNameFromSource(payload.url, interceptKind),
            interceptKind
          ),
          fileName: payload.fileName,
          requestHeaders: headersOpt,
          referrerUrl: payload.referrer,
        });
        if (this.settings.useCompactDownloadPopup) {
          this.callbacks.onOpenCompactPopup?.({
            mode: 'progress',
            downloadId: item.id,
          });
        }
        return 'started';
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Cannot start download';
        this.logger.error('Bridge', `Auto-download blocked for ${label}: ${msg}`);
        this.callbacks.showNotification?.('Download requires attention', msg);
      }
    }

    if (this.settings.useCompactDownloadPopup) {
      this.callbacks.onOpenCompactPopup?.({
        mode: 'confirm',
        initialPayload: payload,
      });
      return 'confirm';
    }

    this.callbacks.onFocusRequested?.();
    this.callbacks.onBrowserIntercept?.(payload);
    return 'confirm';
  }

  private syncPreventSleep(): void {
    const anyDownloading = this.downloads.some((d) => isDownloadingStatus(d.status));
    this.powerManager.setPreventSleep(this.settings.preventSleepDuringDownload && anyDownloading);
  }

  async getLastCopiedDownloadableLink(): Promise<string | null> {
    if (!this.settings.watchClipboard) return null;
    if (this.callbacks.readClipboard) {
      try {
        const live = await Promise.resolve(this.callbacks.readClipboard());
        if (typeof live === 'string' && live) {
          this.lastClipboardValue = live;
          this.inspectClipboardText(live);
        }
      } catch {
      }
    }
    return this.lastCopiedDownloadable &&
      this.lastCopiedDownloadable !== this.lastConsumedDownloadable
      ? this.lastCopiedDownloadable
      : null;
  }

  private inspectClipboardText(text: string): void {
    if (!text) return;
    const sources = extractDownloadableSources(text);
    if (sources.length === 0) {
      if (this.lastConsumedDownloadable) {
        this.lastConsumedDownloadable = null;
      }
      return;
    }
    const normalized = sources.join('\n');
    if (normalized === this.lastConsumedDownloadable) return;
    this.lastConsumedDownloadable = null;
    this.lastCopiedDownloadable = normalized;
  }

  private markClipboardSourcesConsumed(sources: string[]): void {
    if (!this.lastCopiedDownloadable) return;
    const joined = sources
      .map((s) => s.trim())
      .filter(Boolean)
      .join('\n');
    if (
      joined &&
      (joined === this.lastCopiedDownloadable ||
        (sources.length === 1 && sources[0].trim() === this.lastCopiedDownloadable))
    ) {
      this.lastConsumedDownloadable = this.lastCopiedDownloadable;
      this.lastCopiedDownloadable = null;
    }
  }

  private syncClipboardWatcher(): void {
    if (this.clipboardTimer) {
      clearInterval(this.clipboardTimer);
      this.clipboardTimer = null;
    }

    if (!this.settings.watchClipboard || !this.callbacks.readClipboard) {
      this.lastCopiedDownloadable = null;
      this.lastConsumedDownloadable = null;
      return;
    }

    void Promise.resolve(this.callbacks.readClipboard())
      .then((initial) => {
        this.lastClipboardValue = initial ?? '';
        this.inspectClipboardText(this.lastClipboardValue);
      })
      .catch(() => {
        this.lastClipboardValue = '';
      });

    this.clipboardTimer = setInterval(() => {
      if (!this.settings.watchClipboard || !this.callbacks.readClipboard) return;
      void Promise.resolve(this.callbacks.readClipboard())
        .then((text) => {
          if (!text || text === this.lastClipboardValue) return;
          this.lastClipboardValue = text;
          this.inspectClipboardText(text);
        })
        .catch(() => {
        });
    }, 1500);
  }

  private recordRecentDir(dir: string): void {
    const filtered = this.settings.recentDirs.filter(
      (d) => d.toLowerCase() !== dir.toLowerCase()
    );
    this.settings.recentDirs = [dir, ...filtered].slice(0, 8);
    this.callbacks.onSettingsUpdated?.({ ...this.settings });
  }

  private computeStats(): GlobalStats {
    let totalDownloadSpeed = 0;
    let totalUploadSpeed = 0;
    let activeCount = 0;
    let queuedCount = 0;
    let completedCount = 0;

    let knownTotal = 0;
    let knownDownloaded = 0;
    let hasUnknownActive = false;

    for (const d of this.downloads) {
      if (d.status === 'downloading' || d.status === 'probing') {
        activeCount += 1;
        totalDownloadSpeed += d.downloadSpeed;
        totalUploadSpeed += d.uploadSpeed;
        if (d.totalBytes && d.totalBytes > 0) {
          knownTotal += d.totalBytes;
          knownDownloaded += Math.min(d.totalBytes, d.downloadedBytes);
        } else {
          hasUnknownActive = true;
        }
      } else if (d.status === 'seeding') {
        activeCount += 1;
        totalUploadSpeed += d.uploadSpeed;
        completedCount += 1;
      } else if (d.status === 'queued') {
        queuedCount += 1;
      } else if (d.status === 'completed') {
        completedCount += 1;
      }
    }

    let taskbarProgress = -1;
    const downloadingCount = this.downloads.filter((d) => isDownloadingStatus(d.status)).length;
    if (downloadingCount > 0) {
      if (knownTotal > 0) {
        taskbarProgress = Math.max(0.01, Math.min(1, knownDownloaded / knownTotal));
      } else if (hasUnknownActive) {
        taskbarProgress = 2;
      }
    }

    return {
      totalDownloadSpeed,
      totalUploadSpeed,
      activeCount,
      queuedCount,
      completedCount,
      preventSleepActive: this.powerManager.isPreventSleepActive(),
      taskbarProgress,
      networkBalance: this.networkBalancer.getStats(),
    };
  }

  private broadcastStats(): void {
    if (
      this.settings.gamingModeEnabled ||
      this.settings.queueMode === 'parallel-equal'
    ) {
      this.applyThrottleSettings();
    }

    const stats = this.computeStats();
    const signature = JSON.stringify(stats);
    if (stats.activeCount === 0 && stats.queuedCount === 0 && signature === this.lastStatsSignature) {
      return;
    }
    this.lastStatsSignature = signature;

    this.callbacks.onStatsUpdated?.(stats);

    if (stats.taskbarProgress < 0) {
      this.callbacks.onTaskbarProgress?.(-1, 'none');
    } else if (stats.taskbarProgress > 1) {
      this.callbacks.onTaskbarProgress?.(2, 'indeterminate');
    } else {
      this.callbacks.onTaskbarProgress?.(stats.taskbarProgress, 'normal');
    }
  }

  private scheduleEmit(): void {
    if (this.emitTimer) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      this.callbacks.onDownloadsUpdated?.(this.cloneDownloads());
    }, 250);
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.store.save(this.downloads, this.settings);
    }, 1500);
  }

  private emitAndSaveImmediate(): void {
    if (this.emitTimer) {
      clearTimeout(this.emitTimer);
      this.emitTimer = null;
    }
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.callbacks.onDownloadsUpdated?.(this.cloneDownloads());
    void this.store.save(this.downloads, this.settings);
  }

  private findItem(id: string): DownloadItem | undefined {
    return this.downloads.find((d) => d.id === id);
  }

  private cloneDownloads(): DownloadItem[] {
    return this.downloads.map((d) => ({
      ...d,
      requestHeaders: undefined,
      segments: d.segments.map((s) => ({ ...s })),
      torrent: d.torrent
        ? {
            ...d.torrent,
            trackers: [...d.torrent.trackers],
            files: d.torrent.files.map((f) => ({ ...f })),
          }
        : undefined,
    }));
  }
}

async function measureDirectoryBytes(dirPath: string): Promise<number> {
  let total = 0;
  try {
    const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        total += await measureDirectoryBytes(fullPath);
      } else {
        const st = await fs.promises.stat(fullPath).catch(() => null);
        if (st) total += st.size;
      }
    }
  } catch {
  }
  return total;
}

async function deleteDownloadFiles(
  item: DownloadItem,
  allowedCacheDirs: string[] = []
): Promise<void> {
  const candidates = [item.filePath, `${item.filePath}.myload.part`];
  for (const target of candidates) {
    if (!target || !isPathInsideDir(item.saveDir, target)) continue;
    await fs.promises.rm(target, { recursive: true, force: true }).catch(() => {});
  }
  if (item.partPath) {
    const expectedCachePart = `${sanitizeFileName(item.id)}.myload.part`;
    const isInsideAllowedCache = allowedCacheDirs.some(
      (dir) => Boolean(dir) && isPathInsideDir(dir, item.partPath!)
    );
    const isSafePartTarget =
      isPathInsideDir(item.saveDir, item.partPath) ||
      isInsideAllowedCache ||
      path.basename(item.partPath) === expectedCachePart;
    if (isSafePartTarget) {
      await fs.promises.rm(item.partPath, { force: true }).catch(() => {});
    }
  }
}

