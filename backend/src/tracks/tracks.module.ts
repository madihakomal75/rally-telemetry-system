import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Track } from './track.entity';
import { TracksService } from './tracks.service';
import { TracksController } from './tracks.controller';
import { TrackGeometryService } from './track-geometry.service';
import { TrackImportResetService } from './track-import-reset.service';
import { RedisModule } from '../redis/redis.module';

@Module({
  imports: [TypeOrmModule.forFeature([Track]), RedisModule],
  providers: [TracksService, TrackGeometryService, TrackImportResetService],
  controllers: [TracksController],
  exports: [TrackGeometryService, TrackImportResetService],
})
export class TracksModule {}
