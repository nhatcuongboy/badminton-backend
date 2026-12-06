import { Injectable, Logger } from '@nestjs/common';
import { CloudinaryService } from '../../cloudinary/cloudinary.service';

// Hosts that serve signed, short-lived profile-picture URLs. Stored verbatim
// they start returning 403 a few weeks later (oe=/oh= params on fbcdn).
const EXPIRING_AVATAR_HOSTS = [
  /(^|\.)fbcdn\.net$/i,
  /(^|\.)facebook\.com$/i,
  /(^|\.)zadn\.vn$/i,
  /(^|\.)zalo\.me$/i,
];

const getHostname = (url: string): string | null => {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
};

export const isExpiringAvatarUrl = (
  url: string | null | undefined
): boolean => {
  if (!url) return false;
  const host = getHostname(url);
  return !!host && EXPIRING_AVATAR_HOSTS.some((re) => re.test(host));
};

/** User fields to write for an avatar; spread straight into Prisma data. */
export interface IDurableAvatar {
  image: string;
  imagePublicId?: string;
}

/**
 * Turns a social-login profile picture into a URL we can keep forever.
 * Never throws: a failed copy must not block sign-in.
 */
@Injectable()
export class SocialAvatarService {
  private readonly logger = new Logger(SocialAvatarService.name);

  constructor(private readonly cloudinary: CloudinaryService) {}

  /**
   * Returns a durable URL for `url`: expiring provider URLs are copied to
   * Cloudinary; if that copy fails we store nothing (the UI shows initials)
   * rather than a URL that will 403.
   */
  async toDurableAvatar(
    url: string | null | undefined
  ): Promise<IDurableAvatar | null> {
    if (!url) return null;
    // Durable provider URLs (e.g. Google's lh3) are fine to keep as-is.
    if (!isExpiringAvatarUrl(url)) return { image: url };
    try {
      const uploaded = await this.cloudinary.uploadAvatarFromUrl(url);
      return { image: uploaded.secureUrl, imagePublicId: uploaded.publicId };
    } catch (error) {
      this.logger.warn(
        `Could not copy social avatar to Cloudinary: ${(error as Error)?.message ?? String(error)}`
      );
      return null;
    }
  }

  /**
   * Whether a login should (re)write the user's image: they have none, or the
   * stored one is a provider URL that has expired or will.
   */
  shouldReplace(
    currentImage: string | null | undefined,
    incomingImage: string | null | undefined
  ): boolean {
    if (!incomingImage) return false;
    return !currentImage || isExpiringAvatarUrl(currentImage);
  }
}
