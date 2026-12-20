import { Module } from '@nestjs/common';
import { SessionsController } from './sessions.controller';
import { SessionsService } from './sessions.service';
import { PrismaModule } from '../prisma/prisma.module';
import { SessionsGatewayModule } from './sessions-gateway.module';
import { CloudinaryModule } from '../cloudinary/cloudinary.module';
import { ClubsModule } from '../clubs/clubs.module';
import { UserImagesModule } from '../user-images/user-images.module';
import { SessionExpensesModule } from './expenses/session-expenses.module';
import { SessionSchedulerService } from './session-scheduler.service';
import { SessionInputService } from './services/session-input.service';
import { SessionListingService } from './services/session-listing.service';
import { SessionDiscoveryService } from './services/session-discovery.service';
import { SessionSuggestionsService } from './services/session-suggestions.service';
import { SessionRecommendationsService } from './services/session-recommendations.service';
import { SessionLifecycleService } from './services/session-lifecycle.service';
import { SessionLiveService } from './services/session-live.service';
import { SessionQueueService } from './services/session-queue.service';
import { SessionMediaService } from './services/session-media.service';
import { SessionBulkService } from './services/session-bulk.service';
import { CrawledSessionService } from './services/crawled-session.service';
import { NotificationsModule } from '../notifications/notifications.module';
import { SessionChangeNotifierService } from './services/session-change-notifier.service';
import { SessionAccessModule } from '../common/session-access/session-access.module';
import { FavoritesModule } from '../favorites/favorites.module';
import { ActivitiesModule } from '../activities/activities.module';
import { FeatureFlagsModule } from '../feature-flags/feature-flags.module';
import { PointsModule } from '../points/points.module';
import { RecommendationsModule } from '../recommendations/recommendations.module';

@Module({
  imports: [
    PrismaModule,
    CloudinaryModule,
    ClubsModule,
    UserImagesModule,
    SessionExpensesModule,
    SessionsGatewayModule,
    NotificationsModule,
    SessionAccessModule,
    FavoritesModule,
    ActivitiesModule,
    FeatureFlagsModule,
    PointsModule,
    RecommendationsModule,
  ],
  controllers: [SessionsController],
  providers: [
    SessionChangeNotifierService,
    SessionsService,
    SessionSchedulerService,
    SessionInputService,
    SessionListingService,
    SessionDiscoveryService,
    SessionSuggestionsService,
    SessionRecommendationsService,
    SessionLifecycleService,
    SessionLiveService,
    SessionQueueService,
    SessionMediaService,
    SessionBulkService,
    CrawledSessionService,
  ],
  exports: [SessionsService, SessionsGatewayModule],
})
export class SessionsModule {}
