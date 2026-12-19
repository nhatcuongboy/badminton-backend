import { Module } from '@nestjs/common';
import { TournamentsController } from './tournaments.controller';
import { TournamentPlayersController } from './tournament-players.controller';
import { TournamentPairsController } from './tournament-pairs.controller';
import { TournamentsService } from './tournaments.service';
import { TournamentCommonService } from './services/tournament-common.service';
import { TournamentDiscoveryService } from './services/tournament-discovery.service';
import { TournamentQueryService } from './services/tournament-query.service';
import { TournamentDuplicationService } from './services/tournament-duplication.service';
import { TournamentVenuesService } from './services/tournament-venues.service';
import { TournamentParticipantsService } from './services/tournament-participants.service';
import { PrismaModule } from '../prisma/prisma.module';
import { CategoriesModule } from '../categories/categories.module';
import { TournamentAccessModule } from '../common/tournament-access/tournament-access.module';
import { ScheduleGeneratorController } from './controllers/schedule.controller';
import { ScheduleGeneratorService } from './services/schedule-generator.service';
import { ScheduleValidationService } from './services/schedule-validation.service';
import { ScheduleAlgorithmService } from './services/schedule-algorithm.service';
import { TournamentMatchGenerationService } from './services/tournament-match-generation.service';
import { ScheduleModule } from './schedule.module';
import { TournamentsGatewayModule } from './realtime/tournaments-gateway.module';
import { FavoritesModule } from '../favorites/favorites.module';
import { ActivitiesModule } from '../activities/activities.module';
import { PointsModule } from '../points/points.module';
import { TournamentSchedulerService } from './tournament-scheduler.service';

import { RecommendationsModule } from '../recommendations/recommendations.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { TournamentCancellationNotifierService } from './services/tournament-cancellation-notifier.service';

@Module({
  imports: [
    PrismaModule,
    CategoriesModule,
    TournamentAccessModule,
    ScheduleModule,
    TournamentsGatewayModule,
    FavoritesModule,
    ActivitiesModule,
    PointsModule,
    RecommendationsModule,
    NotificationsModule,
  ],
  controllers: [
    TournamentsController,
    TournamentPlayersController,
    TournamentPairsController,
    ScheduleGeneratorController,
  ],
  providers: [
    TournamentCancellationNotifierService,
    TournamentsService,
    TournamentCommonService,
    TournamentDiscoveryService,
    TournamentQueryService,
    TournamentDuplicationService,
    TournamentVenuesService,
    TournamentParticipantsService,
    ScheduleGeneratorService,
    ScheduleValidationService,
    ScheduleAlgorithmService,
    TournamentMatchGenerationService,
    TournamentSchedulerService,
  ],
  exports: [TournamentsService, ScheduleModule],
})
export class TournamentsModule {}
