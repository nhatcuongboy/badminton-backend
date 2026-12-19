import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CloudinaryService } from '../cloudinary/cloudinary.service';
import { SessionsGateway } from '../sessions/sessions.gateway';
import { CreatePostDto } from './dto/create-post.dto';
import { UpdatePostDto } from './dto/update-post.dto';
import { NewsfeedEngagementBoostService } from '../newsfeed-engagement-boost/newsfeed-engagement-boost.service';
import { normalizePost } from './post-normalize.util';
import { PostFeedService } from './services/post-feed.service';
import { PostInteractionsService } from './services/post-interactions.service';

export type {
  PostCount,
  NormalizablePost,
  NormalizedPost,
} from './post-normalize.util';

@Injectable()
export class PostsService {
  private readonly logger = new Logger(PostsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cloudinary: CloudinaryService,
    private readonly sessionsGateway: SessionsGateway,
    private readonly engagementBoostService: NewsfeedEngagementBoostService,
    private readonly feed: PostFeedService,
    private readonly interactions: PostInteractionsService
  ) {}

  async create(userId: string, createPostDto: CreatePostDto) {
    const images = createPostDto.images ?? [];
    const engagementBoost = await this.engagementBoostService.buildCreateData();

    const post = await this.prisma.post.create({
      data: {
        content: createPostDto.content,
        videoUrl: createPostDto.videoUrl,
        location: createPostDto.location,
        authorId: userId,
        engagementBoost: engagementBoost
          ? { create: engagementBoost }
          : undefined,
        images:
          images.length > 0
            ? {
                create: images.map((image, index) => ({
                  url: image.url,
                  publicId: image.publicId,
                  order: image.order ?? index,
                })),
              }
            : undefined,
      },
      include: {
        author: {
          select: { id: true, name: true, image: true },
        },
        images: { orderBy: { order: 'asc' } },
        _count: {
          select: { likes: true, comments: true, shares: true },
        },
        engagementBoost: { select: { currentCount: true } },
      },
    });

    // Emit Socket.io event to notify all users (except author) about new post
    // This will increment the newsfeed badge count in real-time
    try {
      await this.sessionsGateway.notifyNewPostCreated(post.id, userId);
    } catch (error) {
      this.logger.warn(
        `Failed to emit new post created event for post ${post.id}: ${String(error)}`
      );
    }

    return normalizePost(post, userId);
  }

  findAll(...args: Parameters<PostFeedService['findAll']>) {
    return this.feed.findAll(...args);
  }

  findByAuthor(...args: Parameters<PostFeedService['findByAuthor']>) {
    return this.feed.findByAuthor(...args);
  }

  findImagesByAuthor(
    ...args: Parameters<PostFeedService['findImagesByAuthor']>
  ) {
    return this.feed.findImagesByAuthor(...args);
  }

  findOne(...args: Parameters<PostFeedService['findOne']>) {
    return this.feed.findOne(...args);
  }

  async reportPost(postId: string, reporterId: string, reason?: string) {
    const post = await this.prisma.post.findUnique({ where: { id: postId } });
    if (!post) {
      throw new NotFoundException('Post not found');
    }
    if (post.authorId === reporterId) {
      throw new ForbiddenException('You cannot report your own post');
    }

    const trimmedReason = reason?.trim();
    const report = await this.prisma.postReport.upsert({
      where: {
        postId_reporterId: {
          postId,
          reporterId,
        },
      },
      update:
        trimmedReason && trimmedReason.length > 0
          ? { reason: trimmedReason }
          : {},
      create: {
        postId,
        reporterId,
        reason:
          trimmedReason && trimmedReason.length > 0 ? trimmedReason : null,
      },
    });

    return {
      id: report.id,
      postId: report.postId,
      reporterId: report.reporterId,
      reason: report.reason,
      createdAt: report.createdAt,
      message: 'Post reported successfully',
    };
  }

  async update(id: string, userId: string, updatePostDto: UpdatePostDto) {
    const post = await this.prisma.post.findUnique({ where: { id } });
    if (!post) {
      throw new NotFoundException('Post not found');
    }
    if (post.authorId !== userId) {
      throw new ForbiddenException('You can only edit your own posts');
    }
    if (post.type === 'ACTIVITY') {
      throw new ForbiddenException('Activity posts cannot be edited');
    }

    const updatedPost = await this.prisma.post.update({
      where: { id },
      data: updatePostDto,
      include: {
        author: {
          select: { id: true, name: true, image: true },
        },
        images: { orderBy: { order: 'asc' } },
        _count: {
          select: { likes: true, comments: true, shares: true },
        },
        engagementBoost: { select: { currentCount: true } },
        likes: { where: { userId } },
      },
    });
    return normalizePost(updatedPost, userId);
  }

  async remove(id: string, userId: string, role?: string) {
    const post = await this.prisma.post.findUnique({
      where: { id },
      include: { images: true },
    });
    if (!post) {
      throw new NotFoundException('Post not found');
    }
    if (post.authorId !== userId && role !== 'ADMIN') {
      throw new ForbiddenException('You can only delete your own posts');
    }

    // Delete post-only images from Cloudinary. Images selected from the user's
    // shared gallery are owned by user_images and should remain reusable.
    if (post.images.length > 0) {
      const reusableImages = await this.prisma.userImage.findMany({
        where: {
          publicId: { in: post.images.map((image) => image.publicId) },
        },
        select: { publicId: true },
      });
      const reusablePublicIds = new Set(
        reusableImages.map((image) => image.publicId)
      );

      await Promise.all(
        post.images
          .filter((img) => !reusablePublicIds.has(img.publicId))
          .map((img) =>
            this.cloudinary.deleteImage(img.publicId).catch(() => {})
          )
      );
    }

    // Deleting a repost frees the PostShare slot so the user can share again.
    if (post.originalPostId) {
      await this.prisma.postShare.deleteMany({
        where: { postId: post.originalPostId, userId: post.authorId },
      });
    }

    // Deleting an original also removes its (contentless) reposts — the
    // relation has no cascade, so they would otherwise linger in the feed
    // with originalPostId set to NULL.
    await this.prisma.post.deleteMany({ where: { originalPostId: id } });

    await this.prisma.post.delete({ where: { id } });
    return { message: 'Post deleted successfully' };
  }

  async uploadImages(
    postId: string,
    userId: string,
    files: Express.Multer.File[]
  ) {
    if (!files || files.length === 0) {
      throw new BadRequestException('No files provided');
    }

    const post = await this.prisma.post.findUnique({ where: { id: postId } });
    if (!post) {
      throw new NotFoundException('Post not found');
    }
    if (post.authorId !== userId) {
      throw new ForbiddenException(
        'You can only upload images to your own posts'
      );
    }

    const uploadPromises = files.map((file, index) =>
      this.cloudinary.uploadImage(file, 'posts').then((result) => ({
        url: result.secureUrl,
        publicId: result.publicId,
        order: index,
      }))
    );

    const uploadedImages = await Promise.all(uploadPromises);

    const images = await this.prisma.$transaction(
      uploadedImages.map((img) =>
        this.prisma.postImage.create({
          data: {
            postId,
            url: img.url,
            publicId: img.publicId,
            order: img.order,
          },
        })
      )
    );

    return { images };
  }

  toggleLike(...args: Parameters<PostInteractionsService['toggleLike']>) {
    return this.interactions.toggleLike(...args);
  }

  getLikes(...args: Parameters<PostInteractionsService['getLikes']>) {
    return this.interactions.getLikes(...args);
  }

  createComment(...args: Parameters<PostInteractionsService['createComment']>) {
    return this.interactions.createComment(...args);
  }

  getComments(...args: Parameters<PostInteractionsService['getComments']>) {
    return this.interactions.getComments(...args);
  }

  deleteComment(...args: Parameters<PostInteractionsService['deleteComment']>) {
    return this.interactions.deleteComment(...args);
  }

  sharePost(...args: Parameters<PostInteractionsService['sharePost']>) {
    return this.interactions.sharePost(...args);
  }
}
