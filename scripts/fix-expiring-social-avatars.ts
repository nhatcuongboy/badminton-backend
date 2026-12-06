/**
 * Repairs user avatars that were stored as raw Facebook/Zalo CDN URLs.
 *
 * Those URLs are signed (oe=/oh= on fbcdn) and start returning 403 after a
 * few weeks. For every user whose `image` points at such a host this script
 * tries to copy the picture into Cloudinary; if the URL has already expired
 * the copy fails and the image is cleared instead, so the app shows initials
 * until the next social sign-in stores a fresh, durable copy.
 *
 * Usage
 * -----
 *   pnpm fix:social-avatars            # dry run: lists affected users
 *   pnpm fix:social-avatars --apply    # writes changes
 *
 * Env: DATABASE_URL (target DB), CLOUDINARY_URL (cloudinary://key:secret@cloud)
 */
import { PrismaClient } from '@prisma/client';
import { v2 as cloudinary } from 'cloudinary';
import { isExpiringAvatarUrl } from '../src/auth/services/social-avatar.service';

const prisma = new PrismaClient();

// Pre-filter in SQL; isExpiringAvatarUrl does the exact host check.
const HOST_HINTS = ['fbcdn.net', 'facebook.com', 'zadn.vn', 'zalo.me'];

const copyToCloudinary = async (
  url: string
): Promise<{ image: string; imagePublicId: string } | null> => {
  try {
    const res = await cloudinary.uploader.upload(url, {
      folder: 'badminton/avatars',
      resource_type: 'image',
      timeout: 15_000,
      transformation: [
        { width: 1000, height: 1000, crop: 'fill', gravity: 'face' },
        { quality: 'auto:best' },
      ],
    });
    return { image: res.secure_url, imagePublicId: res.public_id };
  } catch {
    return null;
  }
};

async function main() {
  const apply = process.argv.includes('--apply');
  console.log(
    `Mode: ${apply ? 'APPLY (writing changes)' : 'DRY RUN (no writes)'}`
  );

  if (apply) {
    const url = process.env.CLOUDINARY_URL ?? '';
    if (!url.startsWith('cloudinary://')) {
      throw new Error('CLOUDINARY_URL is missing or not cloudinary://...');
    }
    cloudinary.config(true); // reads CLOUDINARY_URL from the environment
  }

  const candidates = await prisma.user.findMany({
    where: { OR: HOST_HINTS.map((hint) => ({ image: { contains: hint } })) },
    select: { id: true, name: true, image: true },
  });
  const users = candidates.filter((u) => isExpiringAvatarUrl(u.image));
  console.log(`Users with expiring provider avatars: ${users.length}`);

  let copied = 0;
  let cleared = 0;
  for (const user of users) {
    if (!apply) {
      console.log(
        `  ${user.id}  ${user.name ?? ''}  ${user.image?.slice(0, 80)}`
      );
      continue;
    }
    const avatar = await copyToCloudinary(user.image as string);
    await prisma.user.update({
      where: { id: user.id },
      data: avatar ?? { image: null, imagePublicId: null },
    });
    if (avatar) copied += 1;
    else cleared += 1;
    console.log(`  ${user.id}  ${avatar ? 'copied' : 'cleared (expired)'}`);
  }

  if (apply) console.log(`Done. Copied: ${copied}, cleared: ${cleared}`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
