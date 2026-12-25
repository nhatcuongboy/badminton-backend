import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { MatchStatus, Prisma, ScheduleType } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { ScheduleService } from '../../tournaments/services/schedule.service';
import { TournamentPeopleNotifierService } from '../../tournaments/services/tournament-people-notifier.service';
import { PointsService } from '../../points/points.service';
import { TournamentEventType } from '../../tournaments/realtime/tournaments.gateway';
import { EndCategoryMatchDto } from '../dto/end-category-match.dto';
import { MATCH_SCORING_INCLUDE } from '../scoring/match-include';
import { isPickleballDoubles } from '../scoring/match-rules';
import { CategoryAccessService } from './category-access.service';
import { CategoryLiveScoringService } from './category-live-scoring.service';
import { CategoryBracketProgressionService } from './category-bracket-progression.service';

/**
 * Match lifecycle: referee assignment, start, end (with bracket advancement,
 * ranking points and next-court auto-assignment) and result reset.
 */
@Injectable()
export class CategoryMatchLifecycleService {
  constructor(
    private prisma: PrismaService,
    private categoryAccess: CategoryAccessService,
    private liveScoring: CategoryLiveScoringService,
    private progression: CategoryBracketProgressionService,
    private scheduleService: ScheduleService,
    private pointsService: PointsService,
    private peopleNotifier: TournamentPeopleNotifierService
  ) {}

  /** Assign a tournament umpire as the referee for a match (host/admin only). */
  async assignReferee(
    matchId: string,
    refereeId: string,
    userId: string,
    role?: string
  ) {
    const match = await this.categoryAccess.getMatchWithOwnership(
      matchId,
      userId,
      role,
      'SCHEDULE'
    );
    const umpire = await this.prisma.tournamentUmpire.findUnique({
      where: { id: refereeId },
      select: { id: true, tournamentId: true },
    });
    if (!umpire) throw new NotFoundException('Referee not found');
    if (umpire.tournamentId !== match.category.tournamentId) {
      throw new BadRequestException(
        'Referee belongs to a different tournament'
      );
    }
    const updated = await this.prisma.categoryMatch.update({
      where: { id: matchId },
      data: { refereeId },
      include: MATCH_SCORING_INCLUDE,
    });
    this.liveScoring.broadcastMatch(
      updated,
      TournamentEventType.TOURNAMENT_MATCH_REFEREE_ASSIGNED
    );
    void this.peopleNotifier.refereeChanged(
      match,
      refereeId,
      match.category.tournamentId,
      userId
    );
    return updated;
  }

  async unassignReferee(matchId: string, userId: string, role?: string) {
    const match = await this.categoryAccess.getMatchWithOwnership(
      matchId,
      userId,
      role,
      'SCHEDULE'
    );
    const updated = await this.prisma.categoryMatch.update({
      where: { id: matchId },
      data: { refereeId: null },
      include: MATCH_SCORING_INCLUDE,
    });
    this.liveScoring.broadcastMatch(
      updated,
      TournamentEventType.TOURNAMENT_MATCH_REFEREE_ASSIGNED
    );
    void this.peopleNotifier.refereeChanged(
      match,
      null,
      match.category.tournamentId,
      userId
    );
    return updated;
  }

  /** Matches assigned to the requesting user (resolved via referee.userId). */
  async getMyAssignments(
    userId: string,
    filters: { tournamentId?: string; status?: string }
  ) {
    return this.prisma.categoryMatch.findMany({
      where: {
        referee: { userId },
        ...(filters.tournamentId && {
          category: { tournamentId: filters.tournamentId },
        }),
        ...(filters.status && {
          status: filters.status as MatchStatus,
        }),
      },
      include: MATCH_SCORING_INCLUDE,
      orderBy: [{ status: 'asc' }, { matchNumber: 'asc' }],
    });
  }

  async startMatch(id: string, userId: string, role?: string) {
    const match = await this.categoryAccess.getMatchForScoring(
      id,
      userId,
      role
    );

    if (match.status !== 'SCHEDULED') {
      throw new BadRequestException(
        'Match can only be started from SCHEDULED status'
      );
    }

    this.assertMatchParticipantsResolved(match);
    await this.assertMatchRostersReady(match.participants);

    // Pickleball doubles opens at 0-0-2: side 1 serving, second server.
    // Everything else (badminton, pickleball singles) carries no serve state.
    const pickleballDoubles = isPickleballDoubles(match);

    const updated = await this.prisma.categoryMatch.update({
      where: { id },
      data: {
        status: 'IN_PROGRESS',
        startTime: new Date(),
        servingSide: pickleballDoubles ? 1 : null,
        serverNumber: pickleballDoubles ? 2 : null,
      },
      include: MATCH_SCORING_INCLUDE,
    });
    this.liveScoring.broadcastMatch(
      updated,
      TournamentEventType.TOURNAMENT_MATCH_STARTED
    );
    return updated;
  }

  async endMatch(
    id: string,
    dto: EndCategoryMatchDto,
    userId: string,
    role?: string
  ) {
    const match = await this.categoryAccess.getMatchForScoring(
      id,
      userId,
      role
    );

    // Allow recording a result directly from SCHEDULED (host manual entry) or
    // from IN_PROGRESS (live scoring). A finished match cannot be re-ended.
    if (match.status !== 'IN_PROGRESS' && match.status !== 'SCHEDULED') {
      throw new BadRequestException(
        'Match can only be ended from SCHEDULED or IN_PROGRESS status'
      );
    }

    this.assertMatchParticipantsResolved(match);
    await this.assertMatchRostersReady(match.participants);

    // Auto-calculate total scores from sets if provided
    let { player1Score, player2Score, player3Score, player4Score } = dto;
    if (dto.sets && dto.sets.length > 0 && player1Score === undefined) {
      player1Score = dto.sets.reduce((sum, s) => sum + s.player1Score, 0);
      player2Score = dto.sets.reduce((sum, s) => sum + s.player2Score, 0);
      if (dto.sets.some((s) => s.player3Score !== undefined)) {
        player3Score = dto.sets.reduce(
          (sum, s) => sum + (s.player3Score || 0),
          0
        );
        player4Score = dto.sets.reduce(
          (sum, s) => sum + (s.player4Score || 0),
          0
        );
      }
    }

    const updatedMatch = await this.prisma.categoryMatch.update({
      where: { id },
      data: {
        status: 'FINISHED',
        startTime: match.startTime ?? new Date(),
        endTime: new Date(),
        score: dto.score,
        sets: dto.sets
          ? (JSON.parse(JSON.stringify(dto.sets)) as Prisma.InputJsonValue)
          : undefined,
        winnerId: dto.winnerId,
        isDraw: dto.isDraw || false,
        isForfeit: dto.isForfeit || false,
        player1Score,
        player2Score,
        player3Score,
        player4Score,
        player1Points: dto.player1Points,
        player2Points: dto.player2Points,
        notes: dto.notes,
        refereeName: dto.refereeName ?? null,
        // Serve state only applies to live matches.
        servingSide: null,
        serverNumber: null,
      },
      include: MATCH_SCORING_INCLUDE,
    });

    // Auto-advance winner in elimination rounds
    if (updatedMatch.round !== 'GROUP' && dto.winnerId && !dto.isDraw) {
      await this.progression.advanceFromResult(updatedMatch);
    }

    this.liveScoring.broadcastMatch(
      updatedMatch,
      TournamentEventType.TOURNAMENT_MATCH_ENDED
    );

    // Ranking points are best-effort and never block recording the result.
    void this.pointsService.awardTournamentMatch(updatedMatch.id);

    // "Next Available Court" mode: when a match finishes, free its court and
    // pull the next queued match onto the next available court. Never let a
    // scheduling failure block recording the result.
    await this.maybeAutoAssignNextOnFinish(
      updatedMatch.id,
      updatedMatch.categoryId
    );

    return updatedMatch;
  }

  /**
   * If the tournament runs in NEXT_AVAILABLE schedule mode, release the court
   * the just-finished match was on and auto-assign the next queued match.
   * No-op for ASSIGNED mode. Errors are swallowed so scoring is never blocked.
   */
  private async maybeAutoAssignNextOnFinish(
    matchId: string,
    categoryId: string
  ): Promise<void> {
    try {
      const category = await this.prisma.category.findUnique({
        where: { id: categoryId },
        select: {
          tournament: { select: { id: true, scheduleType: true } },
        },
      });
      const tournament = category?.tournament;
      if (
        !tournament ||
        tournament.scheduleType !== ScheduleType.NEXT_AVAILABLE
      ) {
        return;
      }
      await this.scheduleService.releaseCourtAfterMatch(matchId);
      await this.scheduleService.autoAssignNextMatch(tournament.id);
    } catch {
      // Scheduling is best-effort; the match result has already been saved.
    }
  }

  /**
   * Reset a match back to its initial (not-yet-played) state. Clears the result
   * (status → SCHEDULED, scores/sets/winner/forfeit), the live-scoring scratch
   * state (pointLog), and timing. For finished elimination matches we also undo
   * the auto-advancement so the downstream bracket doesn't keep a participant
   * that no longer has a result feeding it.
   */
  async resetMatchResult(id: string, userId: string, role?: string) {
    const match = await this.categoryAccess.getMatchForScoring(
      id,
      userId,
      role
    );

    if (
      match.status === 'FINISHED' &&
      match.round !== 'GROUP' &&
      match.winnerId
    ) {
      await this.progression.revertResult(match);
    }

    const updated = await this.prisma.categoryMatch.update({
      where: { id },
      data: {
        status: 'SCHEDULED',
        startTime: null,
        endTime: null,
        score: null,
        sets: Prisma.DbNull,
        winnerId: null,
        isDraw: false,
        isForfeit: false,
        player1Score: null,
        player2Score: null,
        player3Score: null,
        player4Score: null,
        player1Points: null,
        player2Points: null,
        pointLog: Prisma.DbNull,
        notes: null,
        refereeName: null,
        servingSide: null,
        serverNumber: null,
      },
      include: MATCH_SCORING_INCLUDE,
    });

    this.liveScoring.broadcastMatch(
      updated,
      TournamentEventType.TOURNAMENT_MATCH_ENDED
    );

    // The result no longer exists — revoke any points it granted.
    void this.pointsService.removeForRef('CATEGORY_MATCH', id);

    return updated;
  }

  /**
   * Ensures a registration is ready for play: for TEAM categories the pair
   * must have its full roster (>= teamSize members).
   *
   * Roster completeness is NOT enforced when building the tournament structure
   * (assigning groups, generating group/bracket matches or the schedule) so
   * organizers can draft brackets early and fill rosters later. It is enforced
   * at play time (starting/ending a match) and before publishing.
   */
  private async assertRegistrationReady(registrationId: string) {
    const registration = await this.prisma.categoryRegistration.findUnique({
      where: { id: registrationId },
      include: {
        category: true,
        pair: { include: { members: true } },
      },
    });
    if (!registration) throw new NotFoundException('Registration not found');
    if (
      registration.category.registrationMode === 'TEAM' &&
      (!registration.pair ||
        registration.pair.members.length < registration.category.teamSize)
    ) {
      throw new BadRequestException(
        'Team roster is incomplete. Add all required members first.'
      );
    }
  }

  /** Ensures every participant of a match has a complete roster before play. */
  private async assertMatchRostersReady(
    participants: { categoryRegistrationId: string }[]
  ) {
    await Promise.all(
      participants.map((participant) =>
        this.assertRegistrationReady(participant.categoryRegistrationId)
      )
    );
  }

  /**
   * Later-round elimination matches are created as empty shells and only get
   * their two participants once both feeding matches finish (see advanceWinner).
   * Block starting/scoring such a match until both sides are determined —
   * otherwise we would record a "TBD vs TBD" result and possibly advance a
   * bogus winner. Group matches always carry both participants from the start,
   * so they are unaffected.
   */
  private assertMatchParticipantsResolved(match: {
    round: string;
    groupId: string | null;
    participants: unknown[];
  }) {
    const isElimination = match.round !== 'GROUP' && !match.groupId;
    if (isElimination && match.participants.length < 2) {
      throw new BadRequestException(
        'Match participants are not determined yet. Wait for the feeding matches to finish.'
      );
    }
  }
}
