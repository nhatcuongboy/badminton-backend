import { Transform, Type } from 'class-transformer';
import {
  IsEnum,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
} from 'class-validator';
import { SportType } from '@prisma/client';

export const COURT_PASS_SOURCES = ['all', 'community', 'facebook'] as const;
export type CourtPassSource = (typeof COURT_PASS_SOURCES)[number];

export const COURT_PASS_SORTS = ['soonest', 'newest', 'distance'] as const;
export type CourtPassSort = (typeof COURT_PASS_SORTS)[number];

const isoDay = /^\d{4}-\d{2}-\d{2}$/;

const trimToUndefined = ({ value }: { value: unknown }) =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

export class BrowseCourtPassesDto {
  @IsOptional() @IsString() search?: string;
  @IsOptional() @IsEnum(SportType) sportType?: SportType;
  @IsOptional() @IsString() city?: string;
  // Comma-separated wards/districts, like the classes and clubs filters.
  @IsOptional() @IsString() district?: string;
  // Vietnam calendar days (YYYY-MM-DD), inclusive on both ends.
  @IsOptional()
  @Transform(trimToUndefined)
  @Matches(isoDay, { message: 'dateFrom must be YYYY-MM-DD' })
  dateFrom?: string;
  @IsOptional()
  @Transform(trimToUndefined)
  @Matches(isoDay, { message: 'dateTo must be YYYY-MM-DD' })
  dateTo?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) maxPrice?: number;
  @IsOptional() @IsIn(COURT_PASS_SOURCES) source?: CourtPassSource;
  @IsOptional() @IsIn(COURT_PASS_SORTS) sortBy?: CourtPassSort;
  @IsOptional() @Type(() => Number) @IsNumber() lat?: number;
  @IsOptional() @Type(() => Number) @IsNumber() lng?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
}
