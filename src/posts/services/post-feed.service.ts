import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { hydrateClubActivityPosts } from '../../activities/club-activity-hydrator';
import { normalizePost } from '../post-normalize.util';

/** Reading posts: the newsfeed, an author's posts and a single post. */
@Injectable()
export class PostFeedService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Single extension point for feed scoping. When the friend system lands,
   * filter here, e.g.:
   *   { OR: [{ visibility: 'PUBLIC' }, { authorId: { in: friendIds }, visibility: 'FRIENDS' }] }
   */
  private async buildFeedWhere(
    viewerId?: string
  ): Promise<Prisma.PostWhereInput> {
    const blockedIds = viewerId
      ? await this.prisma.userBlock.findMany({
          where: { blockerId: viewerId },
          select: { blockedId: true },
        })
      : [];

    return {
      visibility: 'PUBLIC',
      ...(blockedIds.length > 0
        ? { authorId: { notIn: blockedIds.map((entry) => entry.blockedId) } }
        : {}),
    };
  }

  async findAll(page = 1, limit = 10, userId?: string) {
    const skip = (page - 1) * limit;
    const where = await this.buildFeedWhere(userId);
    const [posts, total] = await Promise.all([
      this.prisma.post.findMany({
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        where,
        include: {
          author: {
            select: { id: true, name: true, image: true },
          },
          images: { orderBy: { order: 'asc' } },
          originalPost: {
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
          },
          _count: {
            select: { likes: true, comments: true, shares: true },
          },
          engagementBoost: { select: { currentCount: true } },
          likes: userId ? { where: { userId } } : false,
        },
      }),
      this.prisma.post.count({ where }),
    ]);

    // hasMore counts the fetched rows: hydration may drop club posts whose club
    // is gone or private, which must not end pagination early.
    const hasMore = skip + posts.length < total;
    const visiblePosts = await hydrateClubActivityPosts(this.prisma, posts);

    return {
      posts: visiblePosts.map((post) => normalizePost(post, userId)),
      total,
      page,
      limit,
      hasMore,
    };
  }

  /**
   * Posts authored by a specific user, for their profile page. The owner sees
   * all their posts; other viewers see only PUBLIC ones.
   */
  async findByAuthor(
    authorId: string,
    page = 1,
    limit = 10,
    viewerId?: string
  ) {
    const skip = (page - 1) * limit;

    if (viewerId && viewerId !== authorId) {
      const blocked = await this.prisma.userBlock.findUnique({
        where: {
          blockerId_blockedId: {
            blockerId: viewerId,
            blockedId: authorId,
          },
        },
        select: { id: true },
      });

      if (blocked) {
        return {
          posts: [],
          total: 0,
          page,
          limit,
          hasMore: false,
        };
      }
    }

    const where: Prisma.PostWhereInput = {
      authorId,
      ...(viewerId === authorId ? {} : { visibility: 'PUBLIC' }),
    };

    const [posts, total] = await Promise.all([
      this.prisma.post.findMany({
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        where,
        include: {
          author: {
            select: { id: true, name: true, image: true },
          },
          images: { orderBy: { order: 'asc' } },
          originalPost: {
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
          },
          _count: {
            select: { likes: true, comments: true, shares: true },
          },
          engagementBoost: { select: { currentCount: true } },
          likes: viewerId ? { where: { userId: viewerId } } : false,
        },
      }),
      this.prisma.post.count({ where }),
    ]);

    const hasMore = skip + posts.length < total;
    const visiblePosts = await hydrateClubActivityPosts(this.prisma, posts);

    return {
      posts: visiblePosts.map((post) => normalizePost(post, viewerId)),
      total,
      page,
      limit,
      hasMore,
    };
  }

  /**
   * Photos from a user's own posts, newest post first, for the app profile's
   * "Thư viện" tab. One flat list so a page is a full grid, which paging
   * through posts (many without photos) cannot give.
   *
   * Visibility mirrors [findByAuthor] exactly. Only USER posts count:
   * activity posts carry no uploaded photos, and leaving them out also
   * skips the club-privacy filtering they need. A repost's photos belong to
   * the original author, so they are not included either.
   */
  async findImagesByAuthor(
    authorId: string,
    page = 1,
    limit = 30,
    viewerId?: string
  ) {
    const take = Math.min(Math.max(limit, 1), 60);
    const skip = (Math.max(page, 1) - 1) * take;
    const empty = { images: [], total: 0, page, limit: take, hasMore: false };

    if (viewerId && viewerId !== authorId) {
      const blocked = await this.prisma.userBlock.findUnique({
        where: {
          blockerId_blockedId: {
            blockerId: viewerId,
            blockedId: authorId,
          },
        },
        select: { id: true },
      });
      if (blocked) return empty;
    }

    const where: Prisma.PostImageWhereInput = {
      post: {
        authorId,
        type: 'USER',
        ...(viewerId === authorId ? {} : { visibility: 'PUBLIC' }),
      },
    };

    const [rows, total] = await Promise.all([
      this.prisma.postImage.findMany({
        skip,
        take,
        where,
        // `id` breaks ties so pages never overlap or skip a photo.
        orderBy: [
          { post: { createdAt: 'desc' } },
          { order: 'asc' },
          { id: 'asc' },
        ],
        select: {
          id: true,
          url: true,
          postId: true,
          post: { select: { createdAt: true } },
        },
      }),
      this.prisma.postImage.count({ where }),
    ]);

    return {
      images: rows.map((row) => ({
        id: row.id,
        url: row.url,
        postId: row.postId,
        createdAt: row.post.createdAt,
      })),
      total,
      page,
      limit: take,
      hasMore: skip + rows.length < total,
    };
  }

  async findOne(id: string, userId?: string) {
    const post = await this.prisma.post.findUnique({
      where: { id },
      include: {
        author: {
          select: { id: true, name: true, image: true },
        },
        images: { orderBy: { order: 'asc' } },
        originalPost: {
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
        },
        _count: {
          select: { likes: true, comments: true, shares: true },
        },
        engagementBoost: { select: { currentCount: true } },
        likes: userId ? { where: { userId } } : false,
      },
    });

    if (!post) {
      throw new NotFoundException('Post not found');
    }

    if (userId && userId !== post.authorId) {
      const blocked = await this.prisma.userBlock.findUnique({
        where: {
          blockerId_blockedId: {
            blockerId: userId,
            blockedId: post.authorId,
          },
        },
        select: { id: true },
      });

      if (blocked) {
        throw new NotFoundException('Post not found');
      }
    }

    const [visiblePost] = await hydrateClubActivityPosts(this.prisma, [post]);
    if (!visiblePost) {
      throw new NotFoundException('Post not found');
    }

    return normalizePost(visiblePost, userId);
  }
}
