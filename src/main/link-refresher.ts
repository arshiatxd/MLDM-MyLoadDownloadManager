import path from 'node:path';
import { sanitizeFileName } from '../shared/constants';
import type { DownloadItem, ProbeResult } from '../shared/types';
import type { LogManager } from './logger';
import { detectPartPattern } from './multipart-scanner';
import { validateHttpOrHttpsUrl } from './security';

export interface RefreshedSourceResult {
  url: string;
  probe: ProbeResult;
  strategy: 'original-source' | 'referrer-page' | 'direct-reprobe';
}

const STATIC_ASSET_EXT_RE = /\.(?:css|js|mjs|map|ico|svg|woff2?|ttf|eot|png|jpe?g|gif|webp)$/i;
const DOWNLOAD_ASSET_EXT_RE =
  /\.(?:zip|rar|7z|tar|gz|tgz|bz2|xz|zst|cab|iso|img|dmg|exe|msi|msix|appx|apk|deb|rpm|pkg|appimage|bin|run|mp4|mkv|avi|mov|wmv|flv|webm|m4v|mp3|flac|wav|ogg|aac|m4a|opus|pdf|docx?|xlsx?|pptx?|csv|epub|mobi|txt|json|xml|sql|db|sqlite|torrent|r\d{2}|\d{3,4})$/i;

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function stripTags(raw: string): string {
  return decodeHtmlEntities(raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
}

function normalizeCandidateUrl(rawUrl: string, baseUrl: string): string | null {
  const decoded = decodeHtmlEntities(rawUrl.trim().replace(/^['"]|['"]$/g, ''));
  if (!decoded || decoded.startsWith('#') || /^(?:javascript|data|mailto|tel):/i.test(decoded)) {
    return null;
  }
  try {
    const resolved = new URL(decoded, baseUrl).toString();
    return validateHttpOrHttpsUrl(resolved).toString();
  } catch {
    return null;
  }
}

function shouldSkipAssetCandidate(urlStr: string, targetFileName: string): boolean {
  try {
    const u = new URL(urlStr);
    const leaf = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
    const targetExt = path.extname(targetFileName).toLowerCase();
    const leafExt = path.extname(leaf).toLowerCase();
    if (leafExt && leafExt === targetExt) return false;
    return STATIC_ASSET_EXT_RE.test(leaf);
  } catch {
    return true;
  }
}

export function extractCandidateLinksFromHtml(
  html: string,
  baseUrl: string
): Array<{ url: string; hintText: string }> {
  const byUrl = new Map<string, string>();
  const addCandidate = (rawUrl: string | undefined, hint = '') => {
    if (!rawUrl) return;
    const normalized = normalizeCandidateUrl(rawUrl, baseUrl);
    if (!normalized) return;
    const cleanHint = hint.trim().slice(0, 240);
    const prev = byUrl.get(normalized);
    if (prev === undefined) {
      byUrl.set(normalized, cleanHint);
    } else if (!prev && cleanHint) {
      byUrl.set(normalized, cleanHint);
    }
  };

  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = anchorRe.exec(html)) !== null) {
    const attrs = m[1] || '';
    const hrefMatch = attrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const href = hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3];
    if (!href) continue;
    const dlMatch = attrs.match(/\bdownload\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const dlHint = dlMatch?.[1] ?? dlMatch?.[2] ?? dlMatch?.[3] ?? '';
    const innerText = stripTags(m[2] || '');
    addCandidate(href, `${dlHint} ${innerText}`.trim());
  }

  const metaRefreshRe = /<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*content\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi;
  while ((m = metaRefreshRe.exec(html)) !== null) {
    const content = m[1] ?? m[2] ?? '';
    const urlPart = content.match(/\burl\s*=\s*([^;\s"']+)/i);
    if (urlPart?.[1]) addCandidate(urlPart[1], 'meta-refresh');
  }

  const attrUrlRe =
    /\b(?:src|data-download-url|data-download|data-href|data-url|data-src|action)\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
  while ((m = attrUrlRe.exec(html)) !== null) {
    const val = m[1] ?? m[2];
    if (val) addCandidate(val, '');
  }

  const inlineUrlRe = /https?:\/\/[^\s"'<>\\`]+/gi;
  while ((m = inlineUrlRe.exec(html)) !== null) {
    const raw = m[0].replace(/[),.;]+$/, '');
    if (DOWNLOAD_ASSET_EXT_RE.test(raw) || /[?&](?:token|sig|signature|expires|exp|key|dl|download)=/i.test(raw)) {
      addCandidate(raw, '');
    }
  }

  return [...byUrl.entries()].map(([url, hintText]) => ({ url, hintText }));
}

function getDecodedLeaf(urlStr: string): string {
  try {
    const u = new URL(urlStr);
    const last = u.pathname.split('/').filter(Boolean).pop() || '';
    try {
      return decodeURIComponent(last);
    } catch {
      return last;
    }
  } catch {
    return '';
  }
}

function tokenizeName(name: string): string[] {
  const stem = name.replace(/\.[^.]+$/, '').toLowerCase();
  return stem
    .split(/[^a-z0-9]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3);
}

export function scoreRefreshCandidate(
  candidate: { url: string; hintText: string },
  target: { fileName: string; oldUrl: string; referrerUrl?: string }
): number {
  const targetClean = sanitizeFileName(target.fileName).toLowerCase();
  if (!targetClean || shouldSkipAssetCandidate(candidate.url, targetClean)) {
    return -100;
  }

  let score = 0;
  let candUrl: URL;
  let oldUrlParsed: URL;
  try {
    candUrl = new URL(candidate.url);
    oldUrlParsed = new URL(target.oldUrl);
  } catch {
    return -100;
  }

  const candLeafRaw = getDecodedLeaf(candidate.url);
  const candLeaf = sanitizeFileName(candLeafRaw).toLowerCase();
  const candHint = candidate.hintText.toLowerCase();
  const targetExt = path.extname(targetClean).toLowerCase();
  const candExt = path.extname(candLeaf).toLowerCase();

  if (candLeaf && candLeaf === targetClean) {
    score += 100;
  } else if (candHint && candHint.includes(targetClean)) {
    score += 85;
  }

  if (candUrl.pathname === oldUrlParsed.pathname && candUrl.pathname.length > 1) {
    score += 75;
  }

  const targetPart = detectPartPattern(target.oldUrl) ?? detectPartPattern(`https://x.invalid/${targetClean}`);
  const candPart = detectPartPattern(candidate.url);
  if (targetPart && candPart) {
    if (
      targetPart.baseName.toLowerCase() === candPart.baseName.toLowerCase() &&
      targetPart.partNumber === candPart.partNumber
    ) {
      score += 65;
    } else if (targetPart.baseName.toLowerCase() === candPart.baseName.toLowerCase()) {
      score -= 40;
    }
  }

  const tokens = tokenizeName(targetClean);
  if (tokens.length > 0 && (!targetExt || candExt === targetExt || candUrl.search.length > 0)) {
    const haystack = `${candLeaf} ${candHint}`.toLowerCase();
    const matchedTokens = tokens.filter((t) => haystack.includes(t));
    if (matchedTokens.length > 0) {
      score += 20 + Math.min(35, Math.round((matchedTokens.length / tokens.length) * 35));
    }
  }

  if (targetExt && candExt === targetExt) {
    score += 15;
  } else if (targetExt && candExt && candExt !== targetExt && !DOWNLOAD_ASSET_EXT_RE.test(candLeaf)) {
    score -= 25;
  }

  if (candUrl.hostname.toLowerCase() === oldUrlParsed.hostname.toLowerCase()) {
    score += 15;
  } else if (target.referrerUrl) {
    try {
      const refHost = new URL(target.referrerUrl).hostname.toLowerCase();
      if (candUrl.hostname.toLowerCase() === refHost) {
        score += 15;
      }
    } catch {
    }
  }

  if (candidate.url !== target.oldUrl) {
    score += 10;
  }

  return score;
}

function isUnexpectedHtmlProbe(probe: ProbeResult, itemName: string): boolean {
  const targetExt = path.extname(itemName).toLowerCase();
  if (targetExt === '.html' || targetExt === '.htm' || targetExt === '.xhtml') {
    return false;
  }
  const probeExt = path.extname(probe.fileName || '').toLowerCase();
  return probeExt === '.html' || probeExt === '.htm';
}

function isCompatibleProbeForResume(
  probe: ProbeResult,
  item: Pick<DownloadItem, 'name' | 'totalBytes' | 'downloadedBytes'>
): boolean {
  if (isUnexpectedHtmlProbe(probe, item.name)) {
    return false;
  }
  if (
    item.downloadedBytes > 0 &&
    item.totalBytes !== null &&
    probe.totalBytes !== null &&
    probe.totalBytes !== item.totalBytes
  ) {
    return false;
  }
  return true;
}

export async function refreshExpiredDownloadLink(params: {
  item: Pick<
    DownloadItem,
    'id' | 'source' | 'originalSource' | 'referrerUrl' | 'name' | 'totalBytes' | 'downloadedBytes'
  >;
  requestHeaders?: Record<string, string>;
  fetchPage: (
    url: string,
    headers?: Record<string, string>
  ) => Promise<{ text: string; finalUrl: string; contentType: string }>;
  probeUrl: (url: string, headers?: Record<string, string>) => Promise<ProbeResult>;
  logger: LogManager;
}): Promise<RefreshedSourceResult | null> {
  const { item, requestHeaders, fetchPage, probeUrl, logger } = params;
  const headersWithReferer: Record<string, string> = {
    ...(requestHeaders ?? {}),
  };
  if (item.referrerUrl && !headersWithReferer.Referer && !headersWithReferer.referer) {
    headersWithReferer.Referer = item.referrerUrl;
  }

  const probeCandidate = async (
    candidateUrl: string,
    extraHeaders?: Record<string, string>
  ): Promise<{ url: string; probe: ProbeResult } | null> => {
    try {
      const probe = await probeUrl(candidateUrl, extraHeaders);
      if (!isCompatibleProbeForResume(probe, item)) {
        return null;
      }
      return {
        url: probe.finalUrl || candidateUrl,
        probe,
      };
    } catch {
      return null;
    }
  };

  if (item.originalSource && item.originalSource !== item.source) {
    const origMatch = await probeCandidate(item.originalSource, headersWithReferer);
    if (origMatch) {
      logger.info('LinkRefresh', `Refreshed link via original source for ${item.name}`, item.id);
      return {
        url: origMatch.url,
        probe: origMatch.probe,
        strategy: 'original-source',
      };
    }
  }

  try {
    const parsedSource = new URL(item.source);
    if (parsedSource.search && item.originalSource === undefined) {
      const baseSource = `${parsedSource.origin}${parsedSource.pathname}`;
      if (baseSource !== item.source) {
        const baseMatch = await probeCandidate(baseSource, headersWithReferer);
        if (baseMatch) {
          logger.info('LinkRefresh', `Refreshed link via base URL redirect for ${item.name}`, item.id);
          return {
            url: baseMatch.url,
            probe: baseMatch.probe,
            strategy: 'original-source',
          };
        }
      }
    }
  } catch {
  }

  if (item.referrerUrl) {
    try {
      validateHttpOrHttpsUrl(item.referrerUrl);
      const page = await fetchPage(item.referrerUrl, requestHeaders);
      const ctype = (page.contentType || '').toLowerCase();
      if (!ctype || ctype.includes('html') || ctype.includes('text/plain') || ctype.includes('json')) {
        const extracted = extractCandidateLinksFromHtml(page.text, page.finalUrl || item.referrerUrl);
        const scored = extracted
          .map((c) => ({
            candidate: c,
            score: scoreRefreshCandidate(c, {
              fileName: item.name,
              oldUrl: item.source,
              referrerUrl: item.referrerUrl,
            }),
          }))
          .filter((entry) => entry.score >= 40)
          .sort((a, b) => b.score - a.score)
          .slice(0, 5);

        for (const entry of scored.slice(0, 4)) {
          const hit = await probeCandidate(entry.candidate.url, {
            ...headersWithReferer,
            Referer: page.finalUrl || item.referrerUrl,
          });
          if (hit) {
            logger.info(
              'LinkRefresh',
              `Refreshed download link from source page (${page.finalUrl || item.referrerUrl}) for ${item.name}`,
              item.id
            );
            return {
              url: hit.url,
              probe: hit.probe,
              strategy: 'referrer-page',
            };
          }
        }
      }
    } catch {
    }
  }

  const directRetry = await probeCandidate(item.source, headersWithReferer);
  if (directRetry) {
    logger.info('LinkRefresh', `Re-verified download link for ${item.name}`, item.id);
    return {
      url: directRetry.url,
      probe: directRetry.probe,
      strategy: 'direct-reprobe',
    };
  }

  return null;
}
