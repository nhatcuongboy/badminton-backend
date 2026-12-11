import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class CourtPassCleanupService {
  private readonly logger = new Logger(CourtPassCleanupService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Nightly removal of imported (crawled) passes whose slot has ended, like
   * `cleanupExpiredCrawledSessions`. Community posts are kept: they are the
   * owner's history in "Pass sân của tôi", and browse already hides them.
   */
  @Cron(CronExpression.EVERY_DAY_AT_MIDNIGHT)
  async cleanupExpiredCrawledPasses() {
    try {
      const result = await this.prisma.courtPass.deleteMany({
        where: { isCrawled: true, endTime: { lt: new Date() } },
      });
      if (result.count > 0) {
        this.logger.log(
          `[CourtPassCleanup] Removed ${result.count} expired crawled pass(es)`
        );
      }
    } catch (error) {
      this.logger.error(
        '[CourtPassCleanup] Error cleaning up crawled court passes',
        error
      );
    }
  }
}
