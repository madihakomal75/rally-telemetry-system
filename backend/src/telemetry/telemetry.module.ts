import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { GeofenceModule } from '../geofence/geofence.module';
import { TracksModule } from '../tracks/tracks.module';
import { LeaderboardController } from '../leaderboard/leaderboard.controller';
import { LeaderboardService } from '../leaderboard/leaderboard.service';
import { RedisModule } from '../redis/redis.module';
import { TelemetryCacheService } from './telemetry-cache.service';
import { TelemetryController } from './telemetry.controller';
import { TelemetryEntity } from './entities/telemetry.entity';
import { TelemetryGateway } from './telemetry.gateway';
import { PenaltyService } from './penalty.service';
import { TelemetryService } from './telemetry.service';

@Module({
  controllers: [LeaderboardController, TelemetryController],
  imports: [
    GeofenceModule,
    RedisModule,
    TracksModule,
    TypeOrmModule.forFeature([TelemetryEntity]),
  ],
  providers: [
    TelemetryGateway,
    PenaltyService,
    LeaderboardService,
    TelemetryService,
    TelemetryCacheService,
  ],
  exports: [TelemetryService, TelemetryCacheService],
})
export class TelemetryModule {}
