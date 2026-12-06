import { CloudinaryService } from '../../cloudinary/cloudinary.service';
import {
  SocialAvatarService,
  isExpiringAvatarUrl,
} from './social-avatar.service';

const FB_URL =
  'https://scontent-dfw5-1.xx.fbcdn.net/v/t39.30808-6/1_n.jpg?oh=00_AQ&oe=6750';
const GOOGLE_URL = 'https://lh3.googleusercontent.com/a/abc=s96-c';

describe('SocialAvatarService', () => {
  const uploadAvatarFromUrl = jest.fn();
  const service = new SocialAvatarService({
    uploadAvatarFromUrl,
  } as unknown as CloudinaryService);

  beforeEach(() => uploadAvatarFromUrl.mockReset());

  it('detects expiring provider hosts only', () => {
    expect(isExpiringAvatarUrl(FB_URL)).toBe(true);
    expect(isExpiringAvatarUrl('https://s120-ava-talk.zadn.vn/a.jpg')).toBe(
      true
    );
    expect(isExpiringAvatarUrl(GOOGLE_URL)).toBe(false);
    expect(isExpiringAvatarUrl('not a url')).toBe(false);
    expect(isExpiringAvatarUrl(null)).toBe(false);
  });

  it('keeps durable URLs without uploading', async () => {
    await expect(service.toDurableAvatar(GOOGLE_URL)).resolves.toEqual({
      image: GOOGLE_URL,
    });
    expect(uploadAvatarFromUrl).not.toHaveBeenCalled();
  });

  it('copies expiring URLs to Cloudinary', async () => {
    uploadAvatarFromUrl.mockResolvedValue({
      secureUrl: 'https://res.cloudinary.com/x/avatars/a.jpg',
      publicId: 'badminton/avatars/a',
    });
    await expect(service.toDurableAvatar(FB_URL)).resolves.toEqual({
      image: 'https://res.cloudinary.com/x/avatars/a.jpg',
      imagePublicId: 'badminton/avatars/a',
    });
  });

  it('stores nothing when the copy fails', async () => {
    uploadAvatarFromUrl.mockRejectedValue(new Error('403'));
    await expect(service.toDurableAvatar(FB_URL)).resolves.toBeNull();
  });

  it('replaces missing or expiring images only', () => {
    expect(service.shouldReplace(null, FB_URL)).toBe(true);
    expect(service.shouldReplace(FB_URL, FB_URL)).toBe(true);
    expect(service.shouldReplace(GOOGLE_URL, FB_URL)).toBe(false);
    expect(service.shouldReplace(null, undefined)).toBe(false);
  });
});
