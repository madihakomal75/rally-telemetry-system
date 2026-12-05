import { Logger, UsePipes, ValidationPipe } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
  WsException,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { GeofenceService } from '../geofence/geofence.service';
import { LeaderboardService } from '../leaderboard/leaderboard.service';
import { ChannelStatsDto } from './channel-stats.dto';
import { TelemetryPacketDto } from './telemetry-packet.dto';
import { PenaltyService } from './penalty.service';
import { TelemetryService } from './telemetry.service';

const TELEMETRY_STREAM_ROOM = 'telemetry:stream';
const TELEMETRY_INGESTOR_ROOM = 'telemetry:submit';
const MAX_CHANNEL_STATS_BYTES = 16 * 1024;

@WebSocketGateway({ cors: { origin: '*' } })
export class TelemetryGateway implements OnGatewayConnection, OnGatewayDisconnect {
  private readonly logger = new Logger(TelemetryGateway.name);
  private readonly lastChannelStatsAt = new Map<string, number>();

  @WebSocketServer()
  server!: Server;

  constructor(
    private readonly telemetryService: TelemetryService,
    private readonly geofenceService: GeofenceService,
    private readonly penaltyService: PenaltyService,
    private readonly leaderboardService: LeaderboardService,
  ) {}

  handleConnection(client: Socket): void {
    this.logger.log(`Client connected: ${client.id}`);
  }

  handleDisconnect(client: Socket): void {
    this.lastChannelStatsAt.delete(client.id);
    this.logger.log(`Client disconnected: ${client.id}`);
  }

  @SubscribeMessage('telemetry:stream')
  async subscribeToTelemetry(@ConnectedSocket() client: Socket): Promise<void> {
    await client.join(TELEMETRY_STREAM_ROOM);
    this.logger.log(`Client ${client.id} subscribed to ${TELEMETRY_STREAM_ROOM}`);
  }

  @UsePipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
      exceptionFactory: (errors) =>
        new WsException({
          message: 'Invalid channel stats',
          errors: errors.map((error) => ({
            property: error.property,
            constraints: error.constraints ? Object.values(error.constraints) : [],
          })),
        }),
    }),
  )
  @SubscribeMessage('channel:stats')
  handleChannelStats(
    @ConnectedSocket() client: Socket,
    @MessageBody() stats: ChannelStatsDto,
  ): void {
    if (!client.rooms.has(TELEMETRY_INGESTOR_ROOM)) return;

    if (Buffer.byteLength(JSON.stringify(stats), 'utf8') > MAX_CHANNEL_STATS_BYTES) {
      throw new WsException('Channel stats payload exceeds the size limit');
    }

    const now = Date.now();
    const lastEmittedAt = this.lastChannelStatsAt.get(client.id);
    if (lastEmittedAt !== undefined && now - lastEmittedAt < 1_000) return;

    this.lastChannelStatsAt.set(client.id, now);
    this.server.to(TELEMETRY_STREAM_ROOM).emit('channel:stats', stats);
  }

  @UsePipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
      exceptionFactory: (errors) =>
        new WsException({
          message: 'Invalid telemetry packet',
          errors: errors.map((error) => ({
            property: error.property,
            constraints: error.constraints ? Object.values(error.constraints) : [],
          })),
        }),
    }),
  )
  @SubscribeMessage('telemetry:submit')
  async handleTelemetrySubmit(
    @ConnectedSocket() client: Socket,
    @MessageBody() packet: TelemetryPacketDto,
  ): Promise<void> {
    await client.join(TELEMETRY_INGESTOR_ROOM);

    const normalizedPacket = {
      vehicleId: packet.vehicleId,
      latitude: packet.latitude,
      longitude: packet.longitude,
      ...(packet.altitude === undefined ? {} : { altitude: packet.altitude }),
      speedKmh: packet.speedKmh,
      heading: packet.heading,
      rssi: packet.rssi,
      snr: packet.snr,
      timestamp:
        typeof packet.timestamp === 'number'
          ? packet.timestamp
          : Date.parse(packet.timestamp),
    };

    const isOnTrack = await this.geofenceService.isVehicleOnTrack(
      1,
      packet.latitude,
      packet.longitude,
    );
    const penaltyEvent = this.penaltyService.processPoint(
      packet.vehicleId,
      normalizedPacket.timestamp,
      isOnTrack,
    );
    this.logger.log(`Received packet from ${packet.vehicleId}`);
    this.telemetryService.ingest(normalizedPacket);
    if (penaltyEvent) {
      this.server
        .to(TELEMETRY_STREAM_ROOM)
        .emit(penaltyEvent.event, penaltyEvent.payload);
    }
    this.server.to(TELEMETRY_STREAM_ROOM).emit('telemetry:update', {
      ...normalizedPacket,
      is_on_track: isOnTrack,
    });
    this.publishLeaderboardUpdate(
      packet.vehicleId,
      normalizedPacket.timestamp,
      packet.latitude,
      packet.longitude,
    );
  }

  private publishLeaderboardUpdate(
    vehicleId: string,
    timestamp: number,
    latitude: number,
    longitude: number,
  ): void {
    void this.leaderboardService
      .processPoint(vehicleId, timestamp, latitude, longitude)
      .then((leaderboard) => {
        if (leaderboard) {
          this.server
            .to(TELEMETRY_STREAM_ROOM)
            .emit('leaderboard:update', leaderboard);
        }
      })
      .catch((error: unknown) => {
        this.logger.error(
          `Leaderboard update failed for ${vehicleId}`,
          error instanceof Error ? error.stack : String(error),
        );
      });
  }
}
