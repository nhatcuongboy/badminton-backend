import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../auth/decorators/current-user.decorator';
import { OptionalJwtAuthGuard } from '../auth/guards/optional-jwt-auth.guard';
import { Public } from '../auth/decorators/public.decorator';
import { CourtPassesService } from './court-passes.service';
import { BrowseCourtPassesDto } from './dto/browse-court-passes.dto';
import { CreateCourtPassDto } from './dto/create-court-pass.dto';
import { UpdateCourtPassDto } from './dto/update-court-pass.dto';
import { UpdateCourtPassStatusDto } from './dto/update-court-pass-status.dto';

@ApiTags('court-passes')
@ApiBearerAuth('JWT-auth')
@Controller('court-passes')
export class CourtPassesController {
  constructor(private readonly courtPasses: CourtPassesService) {}

  @Public()
  @Get()
  browse(@Query() query: BrowseCourtPassesDto) {
    return this.courtPasses.browse(query);
  }

  @Get('mine')
  mine(@CurrentUser() user: AuthenticatedUser) {
    return this.courtPasses.mine(user.userId);
  }

  @Post()
  create(
    @Body() dto: CreateCourtPassDto,
    @CurrentUser() user: AuthenticatedUser
  ) {
    return this.courtPasses.create(dto, user.userId);
  }

  @Public()
  @UseGuards(OptionalJwtAuthGuard)
  @Get(':identifier')
  findOne(
    @Param('identifier') identifier: string,
    @CurrentUser() user?: AuthenticatedUser
  ) {
    return this.courtPasses.findOne(identifier, user);
  }

  @Put(':id')
  update(
    @Param('id') id: string,
    @Body() dto: UpdateCourtPassDto,
    @CurrentUser() user: AuthenticatedUser
  ) {
    return this.courtPasses.update(id, dto, user);
  }

  @Patch(':id/status')
  updateStatus(
    @Param('id') id: string,
    @Body() dto: UpdateCourtPassStatusDto,
    @CurrentUser() user: AuthenticatedUser
  ) {
    return this.courtPasses.updateStatus(id, dto.status, user);
  }

  @Delete(':id')
  remove(@Param('id') id: string, @CurrentUser() user: AuthenticatedUser) {
    return this.courtPasses.remove(id, user);
  }
}
