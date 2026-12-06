import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  ParseIntPipe,
} from '@nestjs/common';
import { TracksService } from './tracks.service';
import { Track } from './track.entity';
import { TrackGeometryService } from './track-geometry.service';

@Controller('api/v1/tracks')
export class TracksController {
  constructor(
    private readonly tracksService: TracksService,
    private readonly trackGeometryService: TrackGeometryService,
  ) {}

  @Get()
  findAll(): Promise<Track[]> {
    return this.tracksService.findAll();
  }

  @Get(':id/route')
  getRoute(@Param('id', ParseIntPipe) id: number) {
    return this.trackGeometryService.getTrackRoute(id);
  }

  @Post()
  create(@Body() trackData: Partial<Track>): Promise<Track> {
    return this.tracksService.create(trackData);
  }
}
