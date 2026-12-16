import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Delete,
  Param,
  Query,
  Body,
  UseGuards,
} from '@nestjs/common';
import { ClubsService } from './clubs.service';
import {
  CreateClubDto,
  UpdateClubDto,
  CreateClubFeeDto,
  UpsertClubMonthlyMemberDto,
  BrowseClubsDto,
  ClubMembersQueryDto,
  UpdateMemberRoleDto,
  RejectJoinRequestDto,
  JoinRequestDto,
  CreateAnnouncementDto,
  UpdateAnnouncementDto,
  UpdateOperationalStatusDto,
  UpdateActivityBadgesDto,
} from './dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../auth/guards/optional-jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { PlayerVipGuard } from '../auth/guards/player-vip.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Public } from '../auth/decorators/public.decorator';
import { Role } from '@prisma/client';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../auth/decorators/current-user.decorator';

interface JwtUser {
  userId: string;
  email: string;
  role: Role;
}

@Controller('clubs')
export class ClubsController {
  constructor(private readonly clubsService: ClubsService) {}

  // ===========================================
  // Public / Player Endpoints
  // ===========================================

  /**
   * Browse public clubs
   */
  @Public()
  @UseGuards(OptionalJwtAuthGuard)
  @Get()
  async browseClubs(
    @Query() query: BrowseClubsDto,
    @CurrentUser() user?: AuthenticatedUser
  ) {
    return this.clubsService.browsePublicClubs(query, user?.userId);
  }

  /**
   * Get club details by ID (Public)
   */
  @Public()
  @Get(':id/details')
  async getClubDetails(
    @Param('id') id: string,
    @Query('invite') invite?: string
  ) {
    return this.clubsService.getClubDetails(id, invite);
  }

  /**
   * Request to join a club
   */
  @Post(':id/join')
  @UseGuards(JwtAuthGuard)
  async requestToJoin(
    @Param('id') clubId: string,
    @CurrentUser() user: JwtUser,
    @Body() dto: JoinRequestDto
  ) {
    return this.clubsService.requestToJoinClub(
      clubId,
      user.userId,
      dto.message,
      dto.inviteCode
    );
  }

  /**
   * Leave a club
   */
  @Delete(':id/leave')
  @UseGuards(JwtAuthGuard)
  async leaveClub(@Param('id') clubId: string, @CurrentUser() user: JwtUser) {
    return this.clubsService.leaveClub(clubId, user.userId);
  }

  /**
   * Cancel / withdraw a pending join request
   */
  @Delete(':id/join-request')
  @UseGuards(JwtAuthGuard)
  async cancelJoinRequest(
    @Param('id') clubId: string,
    @CurrentUser() user: JwtUser
  ) {
    return this.clubsService.cancelJoinRequest(clubId, user.userId);
  }

  /**
   * Get clubs for current user
   */
  @Get('my/list')
  @UseGuards(JwtAuthGuard)
  async getMyClubs(@CurrentUser() user: JwtUser) {
    return this.clubsService.getUserClubs(user.userId);
  }

  /**
   * Get clubs for a specific user (public profile view)
   */
  @Public()
  @Get('user/:userId/list')
  async getUserClubs(@Param('userId') userId: string) {
    return this.clubsService.getUserClubs(userId, { withBadges: true });
  }

  /**
   * Get pending join requests for current user
   */
  @Get('my/requests')
  @UseGuards(JwtAuthGuard)
  async getMyJoinRequests(@CurrentUser() user: JwtUser) {
    return this.clubsService.getUserJoinRequests(user.userId);
  }

  // ===========================================
  // Club Management Endpoints (Host/Admin)
  // ===========================================

  @Get('manage')
  @UseGuards(JwtAuthGuard, RolesGuard, PlayerVipGuard)
  @Roles(Role.HOST, Role.ADMIN, Role.PLAYER)
  async getClubs(@CurrentUser() user: JwtUser) {
    return this.clubsService.getClubs(user.userId, user.role);
  }

  @Post()
  @UseGuards(JwtAuthGuard, RolesGuard, PlayerVipGuard)
  @Roles(Role.HOST, Role.ADMIN, Role.PLAYER)
  async createClub(@CurrentUser() user: JwtUser, @Body() dto: CreateClubDto) {
    return this.clubsService.createClub(user.userId, user.role, dto);
  }

  @Get('search-users')
  @UseGuards(JwtAuthGuard, RolesGuard, PlayerVipGuard)
  @Roles(Role.HOST, Role.ADMIN, Role.PLAYER)
  async searchUsers(
    @CurrentUser() user: JwtUser,
    @Query('q') query: string,
    @Query('clubId') clubId?: string
  ) {
    return this.clubsService.searchUsersForClub(
      user.userId,
      query || '',
      user.role,
      clubId
    );
  }

  @Get(':id')
  @UseGuards(JwtAuthGuard, RolesGuard, PlayerVipGuard)
  @Roles(Role.HOST, Role.ADMIN, Role.PLAYER)
  async getClub(@Param('id') clubId: string, @CurrentUser() user: JwtUser) {
    return this.clubsService.getClub(clubId, user.userId, user.role);
  }

  @Put(':id')
  @UseGuards(JwtAuthGuard, RolesGuard, PlayerVipGuard)
  @Roles(Role.HOST, Role.ADMIN, Role.PLAYER)
  async updateClub(
    @Param('id') clubId: string,
    @CurrentUser() user: JwtUser,
    @Body() dto: UpdateClubDto
  ) {
    return this.clubsService.updateClub(clubId, user.userId, user.role, dto);
  }

  @Delete(':id')
  @UseGuards(JwtAuthGuard, RolesGuard, PlayerVipGuard)
  @Roles(Role.HOST, Role.ADMIN, Role.PLAYER)
  async deleteClub(@Param('id') clubId: string, @CurrentUser() user: JwtUser) {
    return this.clubsService.deleteClub(clubId, user.userId, user.role);
  }

  // ===========================================
  // Member Endpoints
  // ===========================================

  @Public()
  @UseGuards(OptionalJwtAuthGuard)
  @Get(':id/members')
  async getClubMembersPaginated(
    @Param('id') clubId: string,
    @Query() query: ClubMembersQueryDto,
    @CurrentUser() user?: AuthenticatedUser
  ) {
    return this.clubsService.getClubMembersPaginated(
      clubId,
      query.page ?? 1,
      query.limit ?? 20,
      user?.userId
    );
  }

  /** userId → top-tier badge, for the marks on session player cards. */
  @Public()
  @Get(':id/members/hero-badges')
  async getHeroBadges(@Param('id') clubId: string) {
    return this.clubsService.getHeroBadges(clubId);
  }

  /** Most active members for the club page's "Thành viên tích cực" card. */
  @Public()
  @Get(':id/members/active')
  async getActiveMembers(@Param('id') clubId: string) {
    return this.clubsService.getActiveMembers(clubId);
  }

  /**
   * Full member list for club managers (all statuses, with email/phone and
   * attendance). Split from the public paginated `:id/members`.
   */
  @Get(':id/members/manage')
  @UseGuards(JwtAuthGuard, RolesGuard, PlayerVipGuard)
  @Roles(Role.HOST, Role.ADMIN, Role.PLAYER)
  async getClubMembers(
    @Param('id') clubId: string,
    @CurrentUser() user: JwtUser
  ) {
    return this.clubsService.getClubMembers(clubId, user.userId, user.role);
  }

  @Post(':id/members/:userId')
  @UseGuards(JwtAuthGuard, RolesGuard, PlayerVipGuard)
  @Roles(Role.HOST, Role.ADMIN, Role.PLAYER)
  async addMemberToClub(
    @Param('id') clubId: string,
    @Param('userId') userId: string,
    @CurrentUser() user: JwtUser
  ) {
    return this.clubsService.addMemberToClub(
      clubId,
      userId,
      user.userId,
      user.role
    );
  }

  @Delete(':id/members/:userId')
  @UseGuards(JwtAuthGuard, RolesGuard, PlayerVipGuard)
  @Roles(Role.HOST, Role.ADMIN, Role.PLAYER)
  async removeMemberFromClub(
    @Param('id') clubId: string,
    @Param('userId') userId: string,
    @CurrentUser() user: JwtUser
  ) {
    return this.clubsService.removeMemberFromClub(
      clubId,
      userId,
      user.userId,
      user.role
    );
  }

  @Put(':id/members/:userId/role')
  @UseGuards(JwtAuthGuard, RolesGuard, PlayerVipGuard)
  @Roles(Role.HOST, Role.ADMIN, Role.PLAYER)
  async updateMemberRole(
    @Param('id') clubId: string,
    @Param('userId') userId: string,
    @CurrentUser() user: JwtUser,
    @Body() dto: UpdateMemberRoleDto
  ) {
    return this.clubsService.updateMemberRole(
      clubId,
      userId,
      user.userId,
      dto.role,
      user.role
    );
  }

  // ===========================================
  // Join Request Management Endpoints
  // ===========================================

  @Get('admin/join-requests')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  async getAllPendingJoinRequests() {
    return this.clubsService.getAllPendingJoinRequests();
  }

  /**
   * Pending join requests across every club the current user manages
   * (host or ADMIN/MODERATOR member). Single query, avoids N+1 calls to
   * `:id/join-requests` from the notification bell / my-clubs pages.
   */
  @Get('my/join-requests')
  @UseGuards(JwtAuthGuard, RolesGuard, PlayerVipGuard)
  @Roles(Role.HOST, Role.ADMIN, Role.PLAYER)
  async getMyManagedJoinRequests(@CurrentUser() user: JwtUser) {
    return this.clubsService.getManagedJoinRequests(user.userId);
  }

  @Get(':id/join-requests')
  @UseGuards(JwtAuthGuard, RolesGuard, PlayerVipGuard)
  @Roles(Role.HOST, Role.ADMIN, Role.PLAYER)
  async getJoinRequests(
    @Param('id') clubId: string,
    @CurrentUser() user: JwtUser
  ) {
    return this.clubsService.getJoinRequests(clubId, user.userId, user.role);
  }

  @Get(':id/join-requests/:requestId')
  @UseGuards(JwtAuthGuard, RolesGuard, PlayerVipGuard)
  @Roles(Role.HOST, Role.ADMIN, Role.PLAYER)
  async getJoinRequestById(
    @Param('id') clubId: string,
    @Param('requestId') requestId: string,
    @CurrentUser() user: JwtUser
  ) {
    return this.clubsService.getJoinRequestById(
      clubId,
      requestId,
      user.userId,
      user.role
    );
  }

  @Post(':id/join-requests/:requestId/approve')
  @UseGuards(JwtAuthGuard, RolesGuard, PlayerVipGuard)
  @Roles(Role.HOST, Role.ADMIN, Role.PLAYER)
  async approveJoinRequest(
    @Param('id') clubId: string,
    @Param('requestId') requestId: string,
    @CurrentUser() user: JwtUser
  ) {
    return this.clubsService.approveJoinRequest(
      clubId,
      requestId,
      user.userId,
      user.role
    );
  }

  @Post(':id/join-requests/:requestId/reject')
  @UseGuards(JwtAuthGuard, RolesGuard, PlayerVipGuard)
  @Roles(Role.HOST, Role.ADMIN, Role.PLAYER)
  async rejectJoinRequest(
    @Param('id') clubId: string,
    @Param('requestId') requestId: string,
    @CurrentUser() user: JwtUser,
    @Body() dto: RejectJoinRequestDto
  ) {
    return this.clubsService.rejectJoinRequest(
      clubId,
      requestId,
      user.userId,
      dto.response,
      user.role
    );
  }

  // ===========================================
  // Fee Configuration Endpoints
  // ===========================================

  /**
   * Read-only fixed fee for this month and next, for anyone who can see the
   * club. The manager endpoints below return the full history and stay
   * host-only.
   */
  @Public()
  @UseGuards(OptionalJwtAuthGuard)
  @Get(':id/fees/current')
  async getClubCurrentFees(
    @Param('id') clubId: string,
    @CurrentUser() user?: AuthenticatedUser
  ) {
    return this.clubsService.getClubCurrentFees(clubId, user?.userId);
  }

  @Get(':id/fees')
  @UseGuards(JwtAuthGuard, RolesGuard, PlayerVipGuard)
  @Roles(Role.HOST, Role.ADMIN, Role.PLAYER)
  async getClubFees(@Param('id') clubId: string, @CurrentUser() user: JwtUser) {
    return this.clubsService.getClubFees(clubId, user.userId, user.role);
  }

  @Get(':id/fees/:year/:month')
  @UseGuards(JwtAuthGuard, RolesGuard, PlayerVipGuard)
  @Roles(Role.HOST, Role.ADMIN, Role.PLAYER)
  async getClubFeeForMonth(
    @Param('id') clubId: string,
    @Param('year') year: string,
    @Param('month') month: string,
    @CurrentUser() user: JwtUser
  ) {
    return this.clubsService.getClubFeeForMonth(
      clubId,
      user.userId,
      parseInt(year, 10),
      parseInt(month, 10),
      user.role
    );
  }

  @Post(':id/fees')
  @UseGuards(JwtAuthGuard, RolesGuard, PlayerVipGuard)
  @Roles(Role.HOST, Role.ADMIN, Role.PLAYER)
  async upsertClubFee(
    @Param('id') clubId: string,
    @CurrentUser() user: JwtUser,
    @Body() dto: CreateClubFeeDto
  ) {
    return this.clubsService.upsertClubFee(clubId, user.userId, dto, user.role);
  }

  @Delete(':id/fees/:feeId')
  @UseGuards(JwtAuthGuard, RolesGuard, PlayerVipGuard)
  @Roles(Role.HOST, Role.ADMIN, Role.PLAYER)
  async deleteClubFee(
    @Param('feeId') feeId: string,
    @CurrentUser() user: JwtUser
  ) {
    return this.clubsService.deleteClubFee(feeId, user.userId, user.role);
  }

  @Get(':id/monthly-members/:year/:month')
  @UseGuards(JwtAuthGuard, RolesGuard, PlayerVipGuard)
  @Roles(Role.HOST, Role.ADMIN, Role.PLAYER)
  async getClubMonthlyMembers(
    @Param('id') clubId: string,
    @Param('year') year: string,
    @Param('month') month: string,
    @CurrentUser() user: JwtUser
  ) {
    return this.clubsService.getClubMonthlyMembers(
      clubId,
      user.userId,
      parseInt(year, 10),
      parseInt(month, 10),
      user.role
    );
  }

  @Post(':id/monthly-members')
  @UseGuards(JwtAuthGuard, RolesGuard, PlayerVipGuard)
  @Roles(Role.HOST, Role.ADMIN, Role.PLAYER)
  async upsertClubMonthlyMember(
    @Param('id') clubId: string,
    @CurrentUser() user: JwtUser,
    @Body() dto: UpsertClubMonthlyMemberDto
  ) {
    return this.clubsService.upsertClubMonthlyMember(
      clubId,
      user.userId,
      dto,
      user.role
    );
  }

  @Delete(':id/monthly-members/:userId/:year/:month')
  @UseGuards(JwtAuthGuard, RolesGuard, PlayerVipGuard)
  @Roles(Role.HOST, Role.ADMIN, Role.PLAYER)
  async deleteClubMonthlyMember(
    @Param('id') clubId: string,
    @Param('userId') memberUserId: string,
    @Param('year') year: string,
    @Param('month') month: string,
    @CurrentUser() user: JwtUser
  ) {
    return this.clubsService.deleteClubMonthlyMember(
      clubId,
      user.userId,
      memberUserId,
      parseInt(year, 10),
      parseInt(month, 10),
      user.role
    );
  }

  // ===========================================
  // Invite Link Endpoints
  // ===========================================

  @Get(':id/invite')
  @UseGuards(JwtAuthGuard, RolesGuard, PlayerVipGuard)
  @Roles(Role.HOST, Role.ADMIN, Role.PLAYER)
  async getClubInvite(
    @Param('id') clubId: string,
    @CurrentUser() user: JwtUser
  ) {
    return this.clubsService.getClubInvite(clubId, user.userId, user.role);
  }

  /** Creates the invite link, or replaces its code (old links stop working). */
  @Post(':id/invite')
  @UseGuards(JwtAuthGuard, RolesGuard, PlayerVipGuard)
  @Roles(Role.HOST, Role.ADMIN, Role.PLAYER)
  async resetClubInvite(
    @Param('id') clubId: string,
    @CurrentUser() user: JwtUser
  ) {
    return this.clubsService.resetClubInvite(clubId, user.userId, user.role);
  }

  @Delete(':id/invite')
  @UseGuards(JwtAuthGuard, RolesGuard, PlayerVipGuard)
  @Roles(Role.HOST, Role.ADMIN, Role.PLAYER)
  async disableClubInvite(
    @Param('id') clubId: string,
    @CurrentUser() user: JwtUser
  ) {
    return this.clubsService.disableClubInvite(clubId, user.userId, user.role);
  }

  // ===========================================
  // Announcement Endpoints
  // ===========================================

  @Public()
  @Get(':id/announcements')
  async getClubAnnouncements(@Param('id') clubId: string) {
    return this.clubsService.getClubAnnouncements(clubId);
  }

  @Post(':id/announcements')
  @UseGuards(JwtAuthGuard, RolesGuard, PlayerVipGuard)
  @Roles(Role.HOST, Role.ADMIN, Role.PLAYER)
  async createAnnouncement(
    @Param('id') clubId: string,
    @CurrentUser() user: JwtUser,
    @Body() dto: CreateAnnouncementDto
  ) {
    return this.clubsService.createAnnouncement(
      clubId,
      user.userId,
      dto,
      user.role
    );
  }

  @Put(':id/announcements/:announcementId')
  @UseGuards(JwtAuthGuard, RolesGuard, PlayerVipGuard)
  @Roles(Role.HOST, Role.ADMIN, Role.PLAYER)
  async updateAnnouncement(
    @Param('id') clubId: string,
    @Param('announcementId') announcementId: string,
    @CurrentUser() user: JwtUser,
    @Body() dto: UpdateAnnouncementDto
  ) {
    return this.clubsService.updateAnnouncement(
      clubId,
      announcementId,
      user.userId,
      dto,
      user.role
    );
  }

  @Delete(':id/announcements/:announcementId')
  @UseGuards(JwtAuthGuard, RolesGuard, PlayerVipGuard)
  @Roles(Role.HOST, Role.ADMIN, Role.PLAYER)
  async deleteAnnouncement(
    @Param('id') clubId: string,
    @Param('announcementId') announcementId: string,
    @CurrentUser() user: JwtUser
  ) {
    return this.clubsService.deleteAnnouncement(
      clubId,
      announcementId,
      user.userId,
      user.role
    );
  }

  // ===========================================
  // Helper Endpoints
  // ===========================================

  @Get('user/:userId/clubs-for-host')
  @UseGuards(JwtAuthGuard, RolesGuard, PlayerVipGuard)
  @Roles(Role.HOST, Role.ADMIN, Role.PLAYER)
  async getUserClubsForHost(
    @Param('userId') userId: string,
    @CurrentUser() user: JwtUser
  ) {
    return this.clubsService.getUserClubsForHost(userId, user.userId);
  }

  // ===========================================
  // Admin Club Approval Endpoints
  // ===========================================

  @Get('admin/pending')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  async getPendingClubs() {
    return this.clubsService.getPendingClubs();
  }

  @Post(':id/approve')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  async approveClub(@Param('id') id: string) {
    return this.clubsService.approveClub(id);
  }

  @Post(':id/reject')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  async rejectClub(@Param('id') id: string, @Body('reason') reason: string) {
    return this.clubsService.rejectClub(id, reason);
  }

  // ===========================================
  // Operational Status Endpoint
  // ===========================================

  /** Turns the club's member activity badges on or off. */
  @Patch(':id/activity-badges')
  @UseGuards(JwtAuthGuard, RolesGuard, PlayerVipGuard)
  @Roles(Role.HOST, Role.ADMIN, Role.PLAYER)
  async updateActivityBadges(
    @Param('id') clubId: string,
    @CurrentUser() user: JwtUser,
    @Body() dto: UpdateActivityBadgesDto
  ) {
    return this.clubsService.updateActivityBadges(
      clubId,
      user.userId,
      user.role,
      dto.enabled
    );
  }

  /**
   * Update a club's operational status.
   * Host: ACTIVE <-> INACTIVE. Admin only: DISSOLVED.
   */
  @Patch(':id/operational-status')
  @UseGuards(JwtAuthGuard, RolesGuard, PlayerVipGuard)
  @Roles(Role.HOST, Role.ADMIN, Role.PLAYER)
  async updateOperationalStatus(
    @Param('id') clubId: string,
    @CurrentUser() user: JwtUser,
    @Body() dto: UpdateOperationalStatusDto
  ) {
    return this.clubsService.updateClubOperationalStatus(
      clubId,
      user.userId,
      user.role,
      dto.operationalStatus
    );
  }
}
