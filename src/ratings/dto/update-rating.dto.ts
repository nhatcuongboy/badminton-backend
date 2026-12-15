import {
  IsString,
  IsNumber,
  IsOptional,
  Min,
  Max,
  MaxLength,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class UpdateRatingDto {
  @ApiProperty({ minimum: 1, maximum: 5, description: 'Rating (1-5 stars)' })
  @IsNumber()
  @Min(1)
  @Max(5)
  rating: number;

  // The whole review is replaced: an omitted or blank comment clears it.
  @ApiPropertyOptional({
    maxLength: 500,
    description: 'Comment; omit or send blank to clear',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  comment?: string;
}
