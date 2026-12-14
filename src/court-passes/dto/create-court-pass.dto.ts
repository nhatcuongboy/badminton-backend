import {
  ArrayMaxSize,
  IsArray,
  IsDateString,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUrl,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { SportType } from '@prisma/client';
import { CustomClassLocationDto } from '../../classes/dto/create-class.dto';

/** Same free-form place shape the class form sends. */
export class CustomCourtPassLocationDto extends CustomClassLocationDto {}

export const COURT_PASS_MAX_IMAGES = 3;

export class CreateCourtPassDto {
  @IsEnum(SportType)
  sportType: SportType;

  @IsOptional()
  @IsString()
  venueId?: string | null;

  @IsOptional()
  @ValidateNested()
  @Type(() => CustomCourtPassLocationDto)
  customLocation?: CustomCourtPassLocationDto | null;

  @IsDateString()
  startTime: string;

  @IsDateString()
  endTime: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(50)
  courtCount?: number;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  courtNames?: string | null;

  // Whole VND; omitted/null means "thoả thuận".
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100_000_000)
  price?: number | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100_000_000)
  originalPrice?: number | null;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  note?: string | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(COURT_PASS_MAX_IMAGES)
  @IsString({ each: true })
  images?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(COURT_PASS_MAX_IMAGES)
  @IsString({ each: true })
  imagePublicIds?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(100)
  contactName?: string | null;

  @IsString()
  @MaxLength(20)
  contactPhone: string;

  @IsOptional()
  @ValidateIf((_object, value) => value !== null && value !== '')
  @IsUrl({ protocols: ['http', 'https'], require_protocol: true })
  zaloUrl?: string | null;
}
