import { Module } from '@nestjs/common';
import { ClubsController } from './clubs.controller';
import { ClubsService } from './clubs.service';
import { ClubAccessService } from './services/club-access.service';
import { ClubDiscoveryService } from './services/club-discovery.service';
import { ClubReadService } from './services/club-read.service';
import { ClubUserService } from './services/club-user.service';
import { ClubJoinRequestsService } from './services/club-join-requests.service';
import { ClubMembersService } from './services/club-members.service';
import { ClubFeesService } from './services/club-fees.service';
import { ClubAnnouncementsService } from './services/club-announcements.service';
import { ClubModerationService } from './services/club-moderation.service';
import { ClubMemberBadgesService } from './services/club-member-badges.service';
import { ClubChangeNotifierService } from './services/club-change-notifier.service';
import { ClubBadgeAwardsService } from './services/club-badge-awards.service';
import { PrismaModule } from '../prisma/prisma.module';
import { AuthModule } from '../auth/auth.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { FavoritesModule } from '../favorites/favorites.module';
import { ActivitiesModule } from '../activities/activities.module';
import { RecommendationsModule } from '../recommendations/recommendations.module';

@Module({
  imports: [
    PrismaModule,
    AuthModule,
    NotificationsModule,
    FavoritesModule,
    ActivitiesModule,
    RecommendationsModule,
  ],
  controllers: [ClubsController],
  providers: [
    ClubsService,
    ClubAccessService,
    ClubDiscoveryService,
    ClubReadService,
    ClubUserService,
    ClubJoinRequestsService,
    ClubMembersService,
    ClubFeesService,
    ClubAnnouncementsService,
    ClubModerationService,
    ClubMemberBadgesService,
    ClubBadgeAwardsService,
    ClubChangeNotifierService,
  ],
  exports: [ClubsService],
})
export class ClubsModule {}
