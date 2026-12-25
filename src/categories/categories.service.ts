import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { CategoryType, CategoryFormat, MatchFormat } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { UpdateCategoryDto } from './dto/update-category.dto';
import { CreateCategoryDto } from './dto/create-category.dto';
import { CreateCategoryRegistrationDto } from './dto/create-category-registration.dto';
import { ConvertLegacyRegistrationDto } from '../tournaments/dto/tournament-pair.dto';
import { CreateCategoryMatchDto } from './dto/create-category-match.dto';
import { EndCategoryMatchDto } from './dto/end-category-match.dto';
import { UpdateMatchScoreDto } from './dto/update-match-score.dto';
import { UpdatePickleballServeDto } from './dto/update-pickleball-serve.dto';
import { UpdateSetScoreDto } from './dto/update-set-score.dto';
import { TournamentAccessService } from '../common/tournament-access/tournament-access.service';
import { getTournamentSportProfile } from '../tournaments/sport-profiles';
import { TournamentChangeNotifierService } from '../tournaments/services/tournament-change-notifier.service';
import {
  PARTICIPANTS_WITH_ROSTER,
  REGISTRATION_ROSTER_INCLUDE,
} from './category-includes';
import {
  buildCategoryUpdateData,
  CategoryUpdateData,
  registrationConfigForType,
} from './category-update.helper';
import { buildFormatForRound } from './services/bracket-layout';
import { CategoryAccessService } from './services/category-access.service';
import { CategoryLiveScoringService } from './services/category-live-scoring.service';
import { CategoryMatchLifecycleService } from './services/category-match-lifecycle.service';
import { CategoryRegistrationsService } from './services/category-registrations.service';
import { CategoryGroupsService } from './services/category-groups.service';
import {
  CategoryGroupMatchesService,
  MatchGenerationPreview,
} from './services/category-group-matches.service';
import { CategoryBracketService } from './services/category-bracket.service';

export type { MatchGenerationPreview };

/**
 * Facade for everything under a tournament category. Category and match CRUD
 * live here; every other operation delegates to a focused service in
 * ./services with an unchanged signature, so controllers and other callers
 * keep depending on CategoriesService alone.
 */
@Injectable()
export class CategoriesService {
  constructor(
    private prisma: PrismaService,
    private access: TournamentAccessService,
    private categoryAccess: CategoryAccessService,
    private liveScoring: CategoryLiveScoringService,
    private lifecycle: CategoryMatchLifecycleService,
    private registrations: CategoryRegistrationsService,
    private groups: CategoryGroupsService,
    private groupMatches: CategoryGroupMatchesService,
    private bracket: CategoryBracketService,
    private changeNotifier: TournamentChangeNotifierService
  ) {}

  // ─── Category CRUD ─────────────────────────────────────────

  async findByTournament(tournamentId: string) {
    return this.prisma.category.findMany({
      where: { tournamentId },
      include: {
        _count: {
          select: { registrations: true, matches: true, groups: true },
        },
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  async createCategory(
    tournamentId: string,
    dto: CreateCategoryDto,
    userId: string,
    role?: string
  ) {
    const tournament = await this.prisma.tournament.findUnique({
      where: { id: tournamentId },
    });
    if (!tournament) throw new NotFoundException('Tournament not found');
    await this.access.assertManageAccess({
      tournamentId,
      hostId: tournament.hostId,
      userId,
      role,
      scope: 'STRUCTURE',
    });

    const type = dto.type as CategoryType;
    const registrationConfig = registrationConfigForType(
      type,
      dto.registrationMode,
      dto.teamSize
    );
    const defaultScoring = getTournamentSportProfile(
      tournament.sportType
    ).defaultScoring;

    return this.prisma.category.create({
      data: {
        tournamentId,
        name: dto.name,
        type,
        ...registrationConfig,
        matchFormat: (dto.matchFormat ??
          defaultScoring.matchFormat) as MatchFormat,
        pointsToWin: dto.pointsToWin ?? defaultScoring.pointsToWin,
        winByTwo: dto.winByTwo ?? defaultScoring.winByTwo,
        pointCap:
          dto.pointCap !== undefined ? dto.pointCap : defaultScoring.pointCap,
        ...(dto.format && {
          format: dto.format as CategoryFormat,
          hasGroupStage: dto.format !== 'SINGLE_ELIMINATION',
        }),
        ...(dto.knockoutPointsToWin !== undefined && {
          knockoutPointsToWin: dto.knockoutPointsToWin,
        }),
        ...(dto.knockoutWinByTwo !== undefined && {
          knockoutWinByTwo: dto.knockoutWinByTwo,
        }),
        ...(dto.knockoutPointCap !== undefined && {
          knockoutPointCap: dto.knockoutPointCap,
        }),
        ...(dto.finalPointsToWin !== undefined && {
          finalPointsToWin: dto.finalPointsToWin,
        }),
        ...(dto.finalWinByTwo !== undefined && {
          finalWinByTwo: dto.finalWinByTwo,
        }),
        ...(dto.finalPointCap !== undefined && {
          finalPointCap: dto.finalPointCap,
        }),
        ...(dto.registrationEnabled !== undefined && {
          registrationEnabled: dto.registrationEnabled,
        }),
        ...(dto.maxRegistrations !== undefined && {
          maxRegistrations: dto.maxRegistrations,
        }),
      },
      include: {
        _count: {
          select: { registrations: true, matches: true, groups: true },
        },
      },
    });
  }

  async findOne(id: string) {
    const category = await this.prisma.category.findUnique({
      where: { id },
      include: {
        tournament: { select: { id: true, name: true, hostId: true } },
        registrations: {
          include: REGISTRATION_ROSTER_INCLUDE,
          orderBy: { createdAt: 'asc' },
        },
        groups: {
          include: {
            registrations: {
              include: {
                categoryRegistration: { include: REGISTRATION_ROSTER_INCLUDE },
              },
            },
            _count: { select: { registrations: true, matches: true } },
          },
          orderBy: { groupNumber: 'asc' },
        },
        matches: {
          include: {
            participants: PARTICIPANTS_WITH_ROSTER,
            court: true,
          },
          orderBy: { matchNumber: 'asc' },
        },
        _count: {
          select: { registrations: true, matches: true, groups: true },
        },
      },
    });

    if (!category) throw new NotFoundException('Category not found');
    return category;
  }

  async update(
    id: string,
    dto: UpdateCategoryDto,
    userId: string,
    role?: string
  ) {
    const category = await this.categoryAccess.getCategoryWithOwnership(
      id,
      userId,
      role,
      'STRUCTURE'
    );

    const updateData: CategoryUpdateData = {};

    if (dto.name !== undefined) {
      updateData.name = dto.name;
    }
    if (
      dto.type !== undefined ||
      dto.registrationMode !== undefined ||
      dto.teamSize !== undefined
    ) {
      const type = (dto.type ?? category.type) as CategoryType;
      const config = registrationConfigForType(
        type,
        dto.registrationMode ?? category.registrationMode,
        dto.teamSize ?? category.teamSize
      );
      if (
        (type !== category.type ||
          config.registrationMode !== category.registrationMode ||
          config.teamSize !== category.teamSize) &&
        (await this.prisma.categoryRegistration.count({
          where: { categoryId: id },
        })) > 0
      ) {
        throw new BadRequestException(
          'Cannot change registration mode or team size after registrations exist'
        );
      }
      updateData.type = type;
      updateData.registrationMode = config.registrationMode;
      updateData.teamSize = config.teamSize;
    }
    Object.assign(updateData, buildCategoryUpdateData(dto));

    const formatChanged =
      dto.matchFormat !== undefined ||
      dto.eliminationMatchFormat !== undefined ||
      dto.formatConfig !== undefined;

    const updated = await this.prisma.category.update({
      where: { id },
      data: updateData,
      include: {
        tournament: { select: { id: true, name: true } },
        _count: {
          select: { registrations: true, matches: true, groups: true },
        },
      },
    });

    // `matchFormat` is denormalized onto each match at generation time. When the
    // host changes the category's format afterwards, re-sync the still-unplayed
    // matches so the schedule/score badges and live scoring reflect the new
    // config — mirroring how the per-set scoring rules are always read live.
    if (formatChanged) {
      await this.syncScheduledMatchFormats(id);
    }

    return updated;
  }

  /**
   * Re-apply the category's per-round match format to its SCHEDULED matches.
   * Group matches inherit `category.matchFormat`; elimination rounds use the
   * elimination format (with `formatConfig.roundFormats` overrides). Matches
   * that are in progress or finished keep the format they were played under.
   */
  private async syncScheduledMatchFormats(categoryId: string) {
    const category = await this.prisma.category.findUnique({
      where: { id: categoryId },
      select: {
        matchFormat: true,
        eliminationMatchFormat: true,
        formatConfig: true,
      },
    });
    if (!category) return;

    const formatForRound = buildFormatForRound(category);
    const groupFormat = category.matchFormat ?? MatchFormat.BEST_OF_1;

    const matches = await this.prisma.categoryMatch.findMany({
      where: { categoryId, status: 'SCHEDULED' },
      select: { id: true, round: true, groupId: true, matchFormat: true },
    });

    await Promise.all(
      matches.flatMap((m) => {
        const next =
          m.groupId || m.round === 'GROUP'
            ? groupFormat
            : formatForRound(m.round);
        if (m.matchFormat === next) return [];
        return [
          this.prisma.categoryMatch.update({
            where: { id: m.id },
            data: { matchFormat: next },
          }),
        ];
      })
    );
  }

  async remove(id: string, userId: string, role?: string) {
    await this.categoryAccess.getCategoryWithOwnership(
      id,
      userId,
      role,
      'STRUCTURE'
    );
    await this.prisma.category.delete({ where: { id } });
    return { message: 'Category deleted successfully' };
  }

  // ─── Match CRUD ────────────────────────────────────────────

  async getMatches(categoryId: string) {
    const category = await this.prisma.category.findUnique({
      where: { id: categoryId },
    });
    if (!category) throw new NotFoundException('Category not found');

    return this.prisma.categoryMatch.findMany({
      where: { categoryId },
      include: {
        participants: PARTICIPANTS_WITH_ROSTER,
        court: true,
        group: true,
      },
      orderBy: { matchNumber: 'asc' },
    });
  }

  async createMatch(
    categoryId: string,
    dto: CreateCategoryMatchDto,
    userId: string,
    role?: string
  ) {
    const category = await this.categoryAccess.getCategoryWithOwnership(
      categoryId,
      userId,
      role,
      'STRUCTURE'
    );
    const nextMatchNumber =
      await this.categoryAccess.getNextTournamentMatchNumber(
        category.tournamentId
      );

    return this.prisma.categoryMatch.create({
      data: {
        categoryId,
        groupId: dto.groupId,
        round: dto.round,
        matchNumber: Math.max(dto.matchNumber, nextMatchNumber),
        matchCode: dto.matchCode,
        status: 'SCHEDULED',
        courtId: dto.courtId,
        startTime: dto.startTime ? new Date(dto.startTime) : undefined,
        matchFormat: dto.matchFormat as MatchFormat | undefined,
        participants: {
          create: dto.participants.map((p) => ({
            categoryRegistrationId: p.categoryRegistrationId,
            position: p.position,
          })),
        },
      },
      include: {
        participants: PARTICIPANTS_WITH_ROSTER,
        court: true,
      },
    });
  }

  async getMatchById(id: string) {
    const match = await this.prisma.categoryMatch.findUnique({
      where: { id },
      include: {
        participants: PARTICIPANTS_WITH_ROSTER,
        court: true,
        group: true,
        category: true,
      },
    });
    if (!match) throw new NotFoundException('Match not found');
    return match;
  }

  async updateMatch(
    id: string,
    data: {
      courtId?: string;
      round?: string;
      matchNumber?: number;
      matchCode?: string;
      startTime?: string;
      matchFormat?: string;
      groupId?: string;
    },
    userId: string,
    role?: string
  ) {
    const existingMatch = await this.categoryAccess.getMatchWithOwnership(
      id,
      userId,
      role,
      'SCHEDULE'
    );
    if (data.matchNumber !== undefined) {
      const duplicate = await this.prisma.categoryMatch.findFirst({
        where: {
          id: { not: id },
          matchNumber: data.matchNumber,
          category: { tournamentId: existingMatch.category.tournamentId },
        },
        select: { id: true },
      });
      if (duplicate) {
        throw new ConflictException(
          'Match number already exists in this tournament'
        );
      }
    }

    const isRescheduling =
      data.startTime !== undefined || data.courtId !== undefined;
    const notifyMoved = isRescheduling
      ? await this.changeNotifier.prepareMatches([id], userId)
      : null;
    const updated = await this.prisma.categoryMatch.update({
      where: { id },
      data: {
        ...(data.courtId !== undefined && { courtId: data.courtId }),
        ...(data.round !== undefined && { round: data.round }),
        ...(data.matchNumber !== undefined && {
          matchNumber: data.matchNumber,
        }),
        ...(data.matchCode !== undefined && { matchCode: data.matchCode }),
        ...(data.startTime !== undefined && {
          startTime: new Date(data.startTime),
        }),
        ...(data.matchFormat !== undefined && {
          matchFormat: data.matchFormat as MatchFormat,
        }),
        ...(data.groupId !== undefined && { groupId: data.groupId }),
      },
      include: {
        participants: PARTICIPANTS_WITH_ROSTER,
        court: true,
        group: true,
      },
    });
    void notifyMoved?.();
    return updated;
  }

  async deleteMatch(id: string, userId: string, role?: string) {
    await this.categoryAccess.getMatchWithOwnership(
      id,
      userId,
      role,
      'STRUCTURE'
    );
    await this.prisma.categoryMatch.delete({ where: { id } });
    return { message: 'Match deleted successfully' };
  }

  async bulkUpdateSchedule(
    updates: Array<{
      matchId: string;
      courtId?: string | null;
      startTime?: string | null;
      endTime?: string | null;
    }>,
    userId: string,
    role?: string
  ) {
    if (updates.length === 0) return [];

    // Verify ownership via the first match's tournament
    const firstMatch = await this.prisma.categoryMatch.findUnique({
      where: { id: updates[0].matchId },
      include: {
        category: { include: { tournament: { select: { hostId: true } } } },
      },
    });
    if (!firstMatch) throw new NotFoundException('Match not found');
    await this.access.assertManageAccess({
      tournamentId: (firstMatch.category as { tournamentId: string })
        .tournamentId,
      hostId: firstMatch.category.tournament.hostId,
      userId,
      role,
      scope: 'SCHEDULE',
    });

    const tournamentId = (firstMatch.category as { tournamentId: string })
      .tournamentId;

    const notifyMoved = await this.changeNotifier.prepareMatches(
      updates.map((update) => update.matchId),
      userId
    );
    const saved = await this.prisma.$transaction(async (tx) => {
      const results: Awaited<ReturnType<typeof tx.categoryMatch.update>>[] = [];
      for (const update of updates) {
        // Verify match belongs to same tournament
        const match = await tx.categoryMatch.findUnique({
          where: { id: update.matchId },
          include: { category: { select: { tournamentId: true } } },
        });
        if (!match) continue;
        if (match.category.tournamentId !== tournamentId) continue;

        // Calculate estimatedEndTime and scheduledDuration from startTime + endTime
        let estimatedEndTime: Date | null = null;
        let scheduledDuration: number | null = null;
        if (update.startTime && update.endTime) {
          estimatedEndTime = new Date(update.endTime);
          scheduledDuration = Math.round(
            (estimatedEndTime.getTime() -
              new Date(update.startTime).getTime()) /
              60000
          );
        }

        const updated = await tx.categoryMatch.update({
          where: { id: update.matchId },
          data: {
            ...(update.courtId !== undefined && {
              courtId: update.courtId || null,
            }),
            ...(update.startTime !== undefined && {
              startTime: update.startTime ? new Date(update.startTime) : null,
            }),
            ...(update.endTime !== undefined && {
              endTime: update.endTime ? new Date(update.endTime) : null,
            }),
            ...(estimatedEndTime && { estimatedEndTime }),
            ...(scheduledDuration !== null && { scheduledDuration }),
          },
          include: {
            participants: PARTICIPANTS_WITH_ROSTER,
            court: true,
            group: true,
            category: true,
          },
        });
        results.push(updated);
      }
      return results;
    });
    void notifyMoved();
    return saved;
  }

  // ─── Live scoring ────────────────────────────────────────────

  updateMatchScore(
    id: string,
    dto: UpdateMatchScoreDto,
    userId: string,
    role?: string
  ) {
    return this.liveScoring.updateMatchScore(id, dto, userId, role);
  }

  undoLastPoint(id: string, userId: string, role?: string) {
    return this.liveScoring.undoLastPoint(id, userId, role);
  }

  updatePickleballServe(
    id: string,
    dto: UpdatePickleballServeDto,
    userId: string,
    role?: string
  ) {
    return this.liveScoring.updatePickleballServe(id, dto, userId, role);
  }

  updateSetScore(
    id: string,
    setNumber: number,
    dto: UpdateSetScoreDto,
    userId: string,
    role?: string
  ) {
    return this.liveScoring.updateSetScore(id, setNumber, dto, userId, role);
  }

  // ─── Match lifecycle & referees ──────────────────────────────

  assignReferee(
    matchId: string,
    refereeId: string,
    userId: string,
    role?: string
  ) {
    return this.lifecycle.assignReferee(matchId, refereeId, userId, role);
  }

  unassignReferee(matchId: string, userId: string, role?: string) {
    return this.lifecycle.unassignReferee(matchId, userId, role);
  }

  getMyAssignments(
    userId: string,
    filters: { tournamentId?: string; status?: string }
  ) {
    return this.lifecycle.getMyAssignments(userId, filters);
  }

  startMatch(id: string, userId: string, role?: string) {
    return this.lifecycle.startMatch(id, userId, role);
  }

  endMatch(
    id: string,
    dto: EndCategoryMatchDto,
    userId: string,
    role?: string
  ) {
    return this.lifecycle.endMatch(id, dto, userId, role);
  }

  resetMatchResult(id: string, userId: string, role?: string) {
    return this.lifecycle.resetMatchResult(id, userId, role);
  }

  // ─── Registrations ───────────────────────────────────────────

  getRegistrations(categoryId: string) {
    return this.registrations.getRegistrations(categoryId);
  }

  getRegistration(categoryId: string, registrationId: string) {
    return this.registrations.getRegistration(categoryId, registrationId);
  }

  getRegistrationMatches(categoryId: string, registrationId: string) {
    return this.registrations.getRegistrationMatches(
      categoryId,
      registrationId
    );
  }

  createRegistration(
    categoryId: string,
    dto: CreateCategoryRegistrationDto,
    userId: string,
    role?: string
  ) {
    return this.registrations.createRegistration(categoryId, dto, userId, role);
  }

  bulkCreateRegistrations(
    categoryId: string,
    input: { names?: string[]; tournamentPlayerIds?: string[] },
    userId: string,
    role?: string
  ) {
    return this.registrations.bulkCreateRegistrations(
      categoryId,
      input,
      userId,
      role
    );
  }

  deleteRegistration(
    categoryId: string,
    registrationId: string,
    userId: string,
    role?: string
  ) {
    return this.registrations.deleteRegistration(
      categoryId,
      registrationId,
      userId,
      role
    );
  }

  convertLegacyRegistrationToPair(
    categoryId: string,
    registrationId: string,
    dto: ConvertLegacyRegistrationDto,
    userId: string,
    role?: string
  ) {
    return this.registrations.convertLegacyRegistrationToPair(
      categoryId,
      registrationId,
      dto,
      userId,
      role
    );
  }

  // ─── Groups, assignment & standings ──────────────────────────

  getGroups(categoryId: string) {
    return this.groups.getGroups(categoryId);
  }

  createGroups(categoryId: string, userId: string, role?: string) {
    return this.groups.createGroups(categoryId, userId, role);
  }

  updateGroup(
    categoryId: string,
    groupId: string,
    data: { name?: string },
    userId: string,
    role?: string
  ) {
    return this.groups.updateGroup(categoryId, groupId, data, userId, role);
  }

  deleteGroup(
    categoryId: string,
    groupId: string,
    userId: string,
    role?: string
  ) {
    return this.groups.deleteGroup(categoryId, groupId, userId, role);
  }

  assignRegistrationToGroup(
    categoryId: string,
    groupId: string,
    categoryRegistrationId: string,
    userId: string,
    role?: string
  ) {
    return this.groups.assignRegistrationToGroup(
      categoryId,
      groupId,
      categoryRegistrationId,
      userId,
      role
    );
  }

  bulkAssignRegistrations(
    categoryId: string,
    groupId: string,
    categoryRegistrationIds: string[],
    userId: string,
    role?: string
  ) {
    return this.groups.bulkAssignRegistrations(
      categoryId,
      groupId,
      categoryRegistrationIds,
      userId,
      role
    );
  }

  autoAssignRegistrations(
    categoryId: string,
    options: { shuffle?: boolean; strategy?: string },
    userId: string,
    role?: string
  ) {
    return this.groups.autoAssignRegistrations(
      categoryId,
      options,
      userId,
      role
    );
  }

  removeRegistrationFromGroup(
    categoryId: string,
    groupId: string,
    registrationId: string,
    userId: string,
    role?: string
  ) {
    return this.groups.removeRegistrationFromGroup(
      categoryId,
      groupId,
      registrationId,
      userId,
      role
    );
  }

  getGroupStandings(categoryId: string, groupId: string) {
    return this.groups.getGroupStandings(categoryId, groupId);
  }

  calculateGroupStandings(
    categoryId: string,
    groupId: string,
    userId: string,
    role?: string
  ) {
    return this.groups.calculateGroupStandings(
      categoryId,
      groupId,
      userId,
      role
    );
  }

  getGroupWinners(categoryId: string, groupId: string) {
    return this.groups.getGroupWinners(categoryId, groupId);
  }

  getStandings(categoryId: string) {
    return this.groups.getStandings(categoryId);
  }

  // ─── Group-stage match generation ────────────────────────────

  generateGroupMatches(
    categoryId: string,
    groupId: string,
    userId: string,
    role?: string
  ) {
    return this.groupMatches.generateGroupMatches(
      categoryId,
      groupId,
      userId,
      role
    );
  }

  getGroupMatches(categoryId: string, groupId: string) {
    return this.groupMatches.getGroupMatches(categoryId, groupId);
  }

  getMatchGenerationPreview(
    categoryId: string,
    userId: string,
    role?: string
  ): Promise<MatchGenerationPreview> {
    return this.groupMatches.getMatchGenerationPreview(
      categoryId,
      userId,
      role
    );
  }

  generateAllGroupMatches(
    categoryId: string,
    options: { forceReplaceScheduledMatches?: boolean } | undefined,
    userId: string,
    role?: string
  ) {
    return this.groupMatches.generateAllGroupMatches(
      categoryId,
      options,
      userId,
      role
    );
  }

  // ─── Elimination bracket ─────────────────────────────────────

  getEliminationMatches(categoryId: string) {
    return this.bracket.getEliminationMatches(categoryId);
  }

  getGroupStageCompletion(categoryId: string, userId: string, role?: string) {
    return this.bracket.getGroupStageCompletion(categoryId, userId, role);
  }

  completeGroupStage(categoryId: string, userId: string, role?: string) {
    return this.bracket.completeGroupStage(categoryId, userId, role);
  }

  ensurePlayoffMatches(categoryId: string): Promise<void> {
    return this.bracket.ensurePlayoffMatches(categoryId);
  }

  regenerateEliminationShells(
    categoryId: string,
    userId: string,
    role?: string
  ) {
    return this.bracket.regenerateEliminationShells(categoryId, userId, role);
  }

  ensureEliminationShells(categoryId: string): Promise<void> {
    return this.bracket.ensureEliminationShells(categoryId);
  }
}
