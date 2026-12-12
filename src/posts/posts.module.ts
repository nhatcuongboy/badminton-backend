import { Module } from '@nestjs/common';
import { PostsService } from './posts.service';
import { PostsController } from './posts.controller';
import { PrismaModule } from '../prisma/prisma.module';
import { CloudinaryModule } from '../cloudinary/cloudinary.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { ActivitiesModule } from '../activities/activities.module';
import { SessionsGatewayModule } from '../sessions/sessions-gateway.module';
import { NewsfeedEngagementBoostModule } from '../newsfeed-engagement-boost/newsfeed-engagement-boost.module';

import { PostNotificationsService } from './services/post-notifications.service';
import { PostFeedService } from './services/post-feed.service';
import { PostInteractionsService } from './services/post-interactions.service';
import { PostLinkPreviewService } from './services/post-link-preview.service';
@Module({
  imports: [
    PrismaModule,
    CloudinaryModule,
    NotificationsModule,
    ActivitiesModule,
    SessionsGatewayModule,
    NewsfeedEngagementBoostModule,
  ],
  controllers: [PostsController],
  providers: [
    PostsService,
    PostNotificationsService,
    PostFeedService,
    PostInteractionsService,
    PostLinkPreviewService,
  ],
  exports: [PostsService],
})
export class PostsModule {}
