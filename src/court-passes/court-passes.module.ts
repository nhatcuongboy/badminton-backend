import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { CourtPassesController } from './court-passes.controller';
import { CourtPassesService } from './court-passes.service';
import { CrawledCourtPassService } from './crawled-court-pass.service';
import { CourtPassCleanupService } from './court-pass-cleanup.service';

@Module({
  imports: [PrismaModule],
  controllers: [CourtPassesController],
  providers: [
    CourtPassesService,
    CrawledCourtPassService,
    CourtPassCleanupService,
  ],
  // The future crawl (WebhooksModule) imports this to store pass-sân posts.
  exports: [CrawledCourtPassService],
})
export class CourtPassesModule {}
