import crypto from 'node:crypto';
import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { HttpDownloadEngine } from '../src/main/http-engine';
import {
  extractCandidateLinksFromHtml,
  refreshExpiredDownloadLink,
  scoreRefreshCandidate,
} from '../src/main/link-refresher';
import { LogManager } from '../src/main/logger';
import { TokenBucket } from '../src/main/throttle';

describe('link-refresher', () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
  });

  it('extracts and scores updated download links from HTML source pages', () => {
    const html = `
      <html>
        <head><link rel="stylesheet" href="/assets/style.css" /></head>
        <body>
          <a href="/files/ubuntu-24.04-desktop-amd64.iso?token=fresh-999" download="ubuntu-24.04-desktop-amd64.iso">Download ISO</a>
          <a href="/files/archive.part02.rar?token=abc">Part 2</a>
          <a href="/about">About Us</a>
        </body>
      </html>
    `;
    const candidates = extractCandidateLinksFromHtml(html, 'https://mirror.example.org/releases/ubuntu');
    expect(candidates.length).toBeGreaterThanOrEqual(2);

    const oldUrl = 'https://mirror.example.org/files/ubuntu-24.04-desktop-amd64.iso?token=expired-111';
    const ranked = candidates
      .map((c) => ({
        c,
        score: scoreRefreshCandidate(c, {
          fileName: 'ubuntu-24.04-desktop-amd64.iso',
          oldUrl,
          referrerUrl: 'https://mirror.example.org/releases/ubuntu',
        }),
      }))
      .sort((a, b) => b.score - a.score);

    expect(ranked[0].c.url).toBe(
      'https://mirror.example.org/files/ubuntu-24.04-desktop-amd64.iso?token=fresh-999'
    );
    expect(ranked[0].score).toBeGreaterThanOrEqual(100);
  });

  it('refreshes expired tokenized links from referrer page and permalink redirects while enforcing resume byte-size match', async () => {
    const payload = crypto.randomBytes(64 * 1024);
    const mismatchPayload = crypto.randomBytes(32 * 1024);
    let currentToken = 'fresh-token-v2';

    const server = http.createServer((req, res) => {
      const reqUrl = req.url || '/';
      if (reqUrl === '/download-page') {
        const html = `
          <!doctype html>
          <html>
            <body>
              <a href="/cdn/archive.zip?token=${currentToken}">Download archive.zip</a>
              <a href="/cdn/wrong.zip">Wrong size file</a>
            </body>
          </html>
        `;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }

      if (reqUrl === '/permalink/archive.zip') {
        res.writeHead(302, { Location: `/cdn/archive.zip?token=${currentToken}` });
        res.end();
        return;
      }

      if (reqUrl.startsWith('/cdn/archive.zip')) {
        if (reqUrl.includes(`token=${currentToken}`)) {
          res.writeHead(200, {
            'Content-Length': String(payload.length),
            'Accept-Ranges': 'bytes',
            'Content-Type': 'application/zip',
          });
          res.end(req.method === 'HEAD' ? undefined : payload);
        } else {
          res.writeHead(403);
          res.end('Expired token');
        }
        return;
      }

      if (reqUrl === '/cdn/wrong.zip') {
        res.writeHead(200, {
          'Content-Length': String(mismatchPayload.length),
          'Accept-Ranges': 'bytes',
          'Content-Type': 'application/zip',
        });
        res.end(req.method === 'HEAD' ? undefined : mismatchPayload);
        return;
      }

      res.writeHead(404);
      res.end();
    });
    servers.push(server);

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const logger = new LogManager(null);
    const engine = new HttpDownloadEngine(new TokenBucket(null), logger);

    const fetchPage = async (url: string, headers?: Record<string, string>) => {
      const res = await engine.fetchBuffer(url, headers, 1024 * 1024, 3000);
      const ct = res.headers['content-type'];
      return {
        text: res.buffer.toString('utf-8'),
        finalUrl: res.finalUrl,
        contentType: Array.isArray(ct) ? ct[0] : ct || '',
      };
    };

    const byReferrer = await refreshExpiredDownloadLink({
      item: {
        id: 'dl-ref-1',
        source: `${baseUrl}/cdn/archive.zip?token=expired-token-v1`,
        referrerUrl: `${baseUrl}/download-page`,
        name: 'archive.zip',
        totalBytes: payload.length,
        downloadedBytes: 16384,
      },
      fetchPage,
      probeUrl: (u, h) => engine.probeUrl(u, h, 3000),
      logger,
    });

    expect(byReferrer?.strategy).toBe('referrer-page');
    expect(byReferrer?.url).toBe(`${baseUrl}/cdn/archive.zip?token=fresh-token-v2`);
    expect(byReferrer?.probe.totalBytes).toBe(payload.length);

    currentToken = 'fresh-token-v3';
    const byPermalink = await refreshExpiredDownloadLink({
      item: {
        id: 'dl-ref-2',
        source: `${baseUrl}/cdn/archive.zip?token=expired-token-v1`,
        originalSource: `${baseUrl}/permalink/archive.zip`,
        name: 'archive.zip',
        totalBytes: payload.length,
        downloadedBytes: 8192,
      },
      fetchPage,
      probeUrl: (u, h) => engine.probeUrl(u, h, 3000),
      logger,
    });

    expect(byPermalink?.strategy).toBe('original-source');
    expect(byPermalink?.url).toBe(`${baseUrl}/cdn/archive.zip?token=fresh-token-v3`);

    const mismatched = await refreshExpiredDownloadLink({
      item: {
        id: 'dl-ref-3',
        source: `${baseUrl}/cdn/wrong.zip?old=1`,
        originalSource: `${baseUrl}/cdn/wrong.zip`,
        name: 'wrong.zip',
        totalBytes: payload.length,
        downloadedBytes: 4096,
      },
      fetchPage,
      probeUrl: (u, h) => engine.probeUrl(u, h, 3000),
      logger,
    });
    expect(mismatched).toBeNull();
  });
});
