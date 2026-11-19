// backend/src/geofence/geofence.controller.ts
import {
  Controller,
  DefaultValuePipe,
  Get,
  NotFoundException,
  Param,
  ParseFloatPipe,
  ParseIntPipe,
  Query,
} from '@nestjs/common';
import { GeofenceService } from './geofence.service';

@Controller('api/v1/geofence')
export class GeofenceController {
  constructor(private readonly geofenceService: GeofenceService) {}

  @Get('check')
  async checkPoint(
    @Query('trackId', new DefaultValuePipe(1), ParseIntPipe) trackId: number,
    @Query('lat', ParseFloatPipe) lat: number,
    @Query('lon', ParseFloatPipe) lon: number,
  ) {
    const isInside = await this.geofenceService.isVehicleOnTrack(trackId, lat, lon);
    return { is_inside: isInside };
  }

  @Get('track/:id')
  async getTrackGeofence(@Param('id', ParseIntPipe) id: number) {
    const track = await this.geofenceService.getTrackGeofenceGeoJSON(id);
    if (!track) {
      throw new NotFoundException(`Track ${id} was not found`);
    }
    return track;
  }
}