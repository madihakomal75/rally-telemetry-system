import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsBoolean,
  IsDefined,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

const MAX_VEHICLES_PER_EVENT = 64;
const MAX_COUNTER_VALUE = 1_000_000_000;

export class VehicleChannelStatsDto {
  @IsDefined()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  vehicleId!: string;

  @IsDefined()
  @IsIn([7, 9, 12])
  sf!: number;

  @IsDefined()
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(10_000)
  airtimeMs!: number;

  @IsDefined()
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(1)
  dutyCycle!: number;

  @IsDefined()
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(86_400)
  nextTxInS!: number;

  @IsDefined()
  @IsInt()
  @Min(0)
  @Max(MAX_COUNTER_VALUE)
  sent!: number;

  @IsDefined()
  @IsInt()
  @Min(0)
  @Max(MAX_COUNTER_VALUE)
  dropped!: number;

  @IsDefined()
  @IsInt()
  @Min(0)
  @Max(MAX_COUNTER_VALUE)
  collided!: number;

  @IsDefined()
  @IsInt()
  @Min(0)
  @Max(MAX_COUNTER_VALUE)
  notSent!: number;
}

export class ChannelStatsDto {
  @IsDefined()
  @IsIn(['random', 'slotted', 'jitter', 'none'])
  access!: 'random' | 'slotted' | 'jitter' | 'none';

  @IsDefined()
  @IsBoolean()
  collisionsEnabled!: boolean;

  @IsDefined()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_VEHICLES_PER_EVENT)
  @ValidateNested({ each: true })
  @Type(() => VehicleChannelStatsDto)
  vehicles!: VehicleChannelStatsDto[];
}
