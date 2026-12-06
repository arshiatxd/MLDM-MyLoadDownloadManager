import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DownloadManager } from '../src/main/download-manager';

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function startSlowRangeServer(payload: Buffer): Promise<{
  baseUrl: string;
  requests: string[];
  close: () => Promise<void>;
}> {
  const requests: string[] = [];
  const sockets = new Set<import('node:net').Socket>();

  const server = http.createServer(async (req, res) => {
    const reqUrl = req.url || '/';
    requests.push(`${req.method}:${reqUrl}:${req.headers.referer || ''}`);

    if (reqUrl === '/old-slow' || reqUrl === '/new-mirror') {
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Type', 'application/octet-stream');

      const rangeHeader = req.headers.range;
      let start = 0;
      let end = payload.length - 1;
      let status = 200;

      if (rangeHeader) {
        const match = rangeHeader.match(/bytes=(\d+)-(\d*)/);
        if (match) {
          start = Number(match[1]);
          end = match[2] ? Math.min(payload.length - 1, Number(match[2])) : payload.length - 1;
          status = 206;
          res.setHeader('Content-Range', `bytes ${start}-${end}/${payload.length}`);
        }
      }

      const slice = payload.subarray(start, end + 1);
      res.setHeader('Content-Length', String(slice.length));
      res.writeHead(status);

      if (req.method === 'HEAD') {
        res.end();
        return;
      }

      if (reqUrl === '/old-slow') {
        const step = 64 * 1024;
        for (let off = 0; off < slice.length; off += step) {
          if (res.destroyed) return;
          res.write(slice.subarray(off, Math.min(slice.length, off + step)));
          await new Promise((r) => setTimeout(r, 90));
        }
        if (!res.destroyed) res.end();
        return;
      }

      res.end(slice);
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        requests,
        close: () =>
          new Promise<void>((resClose) => {
            for (const s of sockets) s.destroy();
            server.close(() => resClose());
          }),
      });
    });
  });
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 10000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error('Timed out waiting for condition');
}

describe('Edit download information', () => {
  const managers: DownloadManager[] = [];
  const tempDirs: string[] = [];
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    await Promise.all(managers.splice(0).map((m) => m.shutdown()));
    await Promise.all(closers.splice(0).map((fn) => fn()));
    await Promise.all(
      tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))
    );
  });

  it('edits source link, referrer, file name, and save directory on an active download and completes cleanly', async () => {
    const payload = crypto.randomBytes(2 * 1024 * 1024);
    const srv = await startSlowRangeServer(payload);
    closers.push(srv.close);

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myload-edit-active-'));
    tempDirs.push(tmpDir);
    const dirA = path.join(tmpDir, 'DirA');
    const dirB = path.join(tmpDir, 'DirB');
    await fs.mkdir(dirA, { recursive: true });
    await fs.mkdir(dirB, { recursive: true });

    const manager = new DownloadManager({
      stateFilePath: path.join(tmpDir, 'state.json'),
      logFilePath: null,
      defaultDownloadDir: dirA,
      appVersion: '1.1.22',
      enableBridge: false,
      powerAdapter: {
        startSleepBlocker: () => 1,
        stopSleepBlocker: () => undefined,
        executeSystemAction: async () => undefined,
      },
    });
    managers.push(manager);
    manager.start();
    await manager.updateSettings({ httpConnections: 2 });

    const item = await manager.addDownload({
      source: `${srv.baseUrl}/old-slow`,
      referrerUrl: `${srv.baseUrl}/page-v1`,
      fileName: 'initial-name.bin',
      saveDir: dirA,
    });

    await waitForCondition(() => {
      const current = manager.getSnapshot().downloads.find((d) => d.id === item.id);
      return Boolean(
        current && current.status === 'downloading' && current.downloadedBytes > 0
      );
    });

    const updated = await manager.updateDownloadInfo(item.id, {
      source: `${srv.baseUrl}/new-mirror`,
      referrerUrl: `${srv.baseUrl}/page-v2`,
      name: 'renamed-final.bin',
      saveDir: dirB,
    });

    expect(updated).not.toBeNull();
    expect(updated?.source).toBe(`${srv.baseUrl}/new-mirror`);
    expect(updated?.referrerUrl).toBe(`${srv.baseUrl}/page-v2`);
    expect(updated?.name).toBe('renamed-final.bin');
    expect(updated?.saveDir).toBe(dirB);
    expect(updated?.filePath).toBe(path.join(dirB, 'renamed-final.bin'));

    await waitForCondition(() => {
      const current = manager.getSnapshot().downloads.find((d) => d.id === item.id);
      return current?.status === 'completed';
    });

    const completed = manager.getSnapshot().downloads.find((d) => d.id === item.id)!;
    expect(completed.filePath).toBe(path.join(dirB, 'renamed-final.bin'));

    const written = await fs.readFile(path.join(dirB, 'renamed-final.bin'));
    expect(sha256(written)).toBe(sha256(payload));
    expect(srv.requests.some((r) => r.includes('/new-mirror') && r.includes('/page-v2'))).toBe(
      true
    );
  });

  it('moves legacy .myload.part file on rename/folder change when paused and validates bad inputs safely', async () => {
    const payload = crypto.randomBytes(2 * 1024 * 1024);
    const srv = await startSlowRangeServer(payload);
    closers.push(srv.close);

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'myload-edit-paused-'));
    tempDirs.push(tmpDir);
    const dirA = path.join(tmpDir, 'DirA');
    const dirB = path.join(tmpDir, 'DirB');
    await fs.mkdir(dirA, { recursive: true });
    await fs.mkdir(dirB, { recursive: true });

    const manager = new DownloadManager({
      stateFilePath: path.join(tmpDir, 'state.json'),
      logFilePath: null,
      defaultDownloadDir: dirA,
      appVersion: '1.1.22',
      enableBridge: false,
      powerAdapter: {
        startSleepBlocker: () => 1,
        stopSleepBlocker: () => undefined,
        executeSystemAction: async () => undefined,
      },
    });
    managers.push(manager);
    manager.start();
    await manager.updateSettings({ useDownloadCacheDir: false, httpConnections: 2 });

    const item = await manager.addDownload({
      source: `${srv.baseUrl}/old-slow`,
      fileName: 'part-test.bin',
      saveDir: dirA,
    });

    await waitForCondition(() => {
      const current = manager.getSnapshot().downloads.find((d) => d.id === item.id);
      return Boolean(
        current && current.status === 'downloading' && current.downloadedBytes > 0
      );
    });

    await manager.pauseDownload(item.id);
    await new Promise((r) => setTimeout(r, 120));

    const oldPartPath = path.join(dirA, 'part-test.bin.myload.part');
    const oldPartStat = await fs.stat(oldPartPath);
    expect(oldPartStat.size).toBeGreaterThan(0);

    await expect(
      manager.updateDownloadInfo(item.id, {
        source: 'ftp://invalid-scheme/file.bin',
        name: 'part-test.bin',
        saveDir: dirA,
      })
    ).rejects.toThrow();

    await expect(
      manager.updateDownloadInfo(item.id, {
        source: `${srv.baseUrl}/old-slow`,
        name: ' ',
        saveDir: dirA,
      })
    ).rejects.toThrow();

    const editedPaused = await manager.updateDownloadInfo(
      item.id,
      {
        source: `${srv.baseUrl}/new-mirror`,
        name: 'moved-part.bin',
        saveDir: dirB,
      },
      false
    );
    expect(editedPaused?.status).toBe('paused');
    expect(editedPaused?.partPath).toBe(path.join(dirB, 'moved-part.bin.myload.part'));

    const movedStat = await fs.stat(path.join(dirB, 'moved-part.bin.myload.part'));
    expect(movedStat.size).toBe(oldPartStat.size);
    await expect(fs.stat(oldPartPath)).rejects.toThrow();

    await manager.resumeDownload(item.id);
    await waitForCondition(() => {
      const current = manager.getSnapshot().downloads.find((d) => d.id === item.id);
      return current?.status === 'completed';
    });

    const finalBytes = await fs.readFile(path.join(dirB, 'moved-part.bin'));
    expect(sha256(finalBytes)).toBe(sha256(payload));

    const completedEdit = await manager.updateDownloadInfo(item.id, {
      source: `${srv.baseUrl}/new-mirror`,
      name: 'should-ignore.bin',
      saveDir: dirA,
    });
    expect(completedEdit).toBeNull();
  });
});
