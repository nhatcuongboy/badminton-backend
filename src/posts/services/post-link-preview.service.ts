import { BadRequestException, Injectable, Logger } from '@nestjs/common';

export type LinkPreviewProvider = 'tiktok' | 'vimeo';

export interface LinkPreview {
  provider: LinkPreviewProvider;
  /** Canonical video URL: short links are already resolved. */
  url: string;
  /** Provider's video id; TikTok clients build the embed player URL from it. */
  videoId: string | null;
  title: string | null;
  authorName: string | null;
  /** Always null for TikTok, whose oEmbed no longer returns a thumbnail. */
  thumbnailUrl: string | null;
  thumbnailWidth: number | null;
  thumbnailHeight: number | null;
}

interface OEmbedResponse {
  title?: string;
  author_name?: string;
  video_id?: number | string;
  thumbnail_url?: string;
  thumbnail_width?: number;
  thumbnail_height?: number;
}

interface CacheEntry {
  value: LinkPreview | null;
  expiresAt: number;
}

const TIKTOK_HOSTS = new Set([
  'tiktok.com',
  'www.tiktok.com',
  'm.tiktok.com',
  'vm.tiktok.com',
  'vt.tiktok.com',
]);
const TIKTOK_SHORT_HOSTS = new Set(['vm.tiktok.com', 'vt.tiktok.com']);
const VIMEO_HOSTS = new Set(['vimeo.com', 'www.vimeo.com', 'player.vimeo.com']);

// A hit holds the resolved canonical URL and Vimeo's oEmbed fields, which
// change rarely. Misses are cached shorter so a video that was private for a
// moment recovers on its own.
const HIT_TTL_MS = 6 * 60 * 60 * 1000;
const MISS_TTL_MS = 30 * 60 * 1000;
const MAX_ENTRIES = 2000;
const FETCH_TIMEOUT_MS = 5000;
const MAX_REDIRECTS = 3;

/**
 * Preview data for TikTok and Vimeo links in posts. YouTube is not here: its
 * thumbnail URL is derived from the video id on the client.
 *
 * TikTok: measured 2026-12, `tiktok.com/oembed` answers every URL (even a
 * made-up id) with only an iframe, no thumbnail, title or author, and the
 * video page serves no cover to a server. So for TikTok this only resolves
 * vm./vt. short links to the canonical `/@user/video/:id` URL; the client
 * shows a branded card and plays the video in TikTok's embed player.
 *
 * Only whitelisted hosts are fetched, so the endpoint cannot be used as an
 * open proxy. The cache is per process: losing it on restart only costs one
 * oEmbed call per link.
 */
@Injectable()
export class PostLinkPreviewService {
  private readonly logger = new Logger(PostLinkPreviewService.name);
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<LinkPreview | null>>();

  async preview(rawUrl: string | undefined): Promise<LinkPreview | null> {
    const url = this.parse(rawUrl);
    const key = url.toString();

    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.value;

    const pending = this.inFlight.get(key);
    if (pending) return pending;

    const request = this.resolve(url)
      .catch((error: unknown) => {
        this.logger.warn(`Link preview failed for ${key}: ${String(error)}`);
        return null;
      })
      .then((value) => {
        this.remember(key, value);
        return value;
      })
      .finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, request);
    return request;
  }

  private parse(rawUrl: string | undefined): URL {
    let url: URL;
    try {
      url = new URL((rawUrl ?? '').trim());
    } catch {
      throw new BadRequestException('Invalid url');
    }
    const host = url.hostname.toLowerCase();
    if (
      (url.protocol !== 'https:' && url.protocol !== 'http:') ||
      (!TIKTOK_HOSTS.has(host) && !VIMEO_HOSTS.has(host))
    ) {
      throw new BadRequestException('Unsupported url');
    }
    url.protocol = 'https:';
    url.hash = '';
    return url;
  }

  private async resolve(url: URL): Promise<LinkPreview | null> {
    const host = url.hostname.toLowerCase();
    if (VIMEO_HOSTS.has(host)) {
      return this.oEmbed(
        'vimeo',
        url,
        `https://vimeo.com/api/oembed.json?width=960&url=${encodeURIComponent(url.toString())}`
      );
    }

    const canonical = TIKTOK_SHORT_HOSTS.has(host)
      ? await this.followTikTokShortLink(url)
      : url;
    if (!canonical) return null;
    // Share links carry tracking query params nobody needs.
    canonical.search = '';

    const match =
      /^\/(@[^/]+)\/video\/(\d+)/.exec(canonical.pathname) ??
      /^\/()v\/(\d+)/.exec(canonical.pathname);
    if (!match) return null;
    return {
      provider: 'tiktok',
      url: canonical.toString(),
      videoId: match[2],
      title: null,
      authorName: match[1] || null,
      thumbnailUrl: null,
      thumbnailWidth: null,
      thumbnailHeight: null,
    };
  }

  /** vm./vt.tiktok.com links redirect to the canonical /@user/video/:id page. */
  private async followTikTokShortLink(url: URL): Promise<URL | null> {
    let current = url;
    for (let hop = 0; hop < MAX_REDIRECTS; hop++) {
      const response = await fetch(current, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) return null;

      const next = new URL(location, current);
      if (!TIKTOK_HOSTS.has(next.hostname.toLowerCase())) return null;
      if (!TIKTOK_SHORT_HOSTS.has(next.hostname.toLowerCase())) return next;
      current = next;
    }
    return null;
  }

  private async oEmbed(
    provider: LinkPreviewProvider,
    videoUrl: URL,
    endpoint: string
  ): Promise<LinkPreview | null> {
    const response = await fetch(endpoint, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) return null;

    const body = (await response.json()) as OEmbedResponse;
    if (!body.thumbnail_url) return null;
    return {
      provider,
      url: videoUrl.toString(),
      videoId: body.video_id != null ? String(body.video_id) : null,
      title: body.title?.trim() || null,
      authorName: body.author_name?.trim() || null,
      thumbnailUrl: body.thumbnail_url,
      thumbnailWidth: body.thumbnail_width ?? null,
      thumbnailHeight: body.thumbnail_height ?? null,
    };
  }

  private remember(key: string, value: LinkPreview | null): void {
    if (this.cache.size >= MAX_ENTRIES) {
      // Map iterates in insertion order, so the first key is the oldest.
      const oldest = this.cache.keys().next().value as string | undefined;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, {
      value,
      expiresAt: Date.now() + (value ? HIT_TTL_MS : MISS_TTL_MS),
    });
  }
}
