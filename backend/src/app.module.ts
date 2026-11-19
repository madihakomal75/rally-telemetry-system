import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import * as dotenv from 'dotenv';
import { VehiclesModule } from './vehicles/vehicles.module';
import { TracksModule } from './tracks/tracks.module';
import { TelemetryModule } from './telemetry/telemetry.module';
import { GeofenceModule } from './geofence/geofence.module';

dotenv.config();

@Module({
  imports: [
    TypeOrmModule.forRoot({
      type: 'postgres',
      host: process.env.DB_HOST || 'localhost',
      port: parseInt(process.env.DB_PORT || '5432', 10),
      username: process.env.DB_USER || 'postgres',
      password: process.env.DB_PASSWORD || 'postgres',
      database: process.env.DB_NAME || 'rally_telemetry',
      autoLoadEntities: true,
      migrations: [__dirname + '/telemetry/migrations/*{.ts,.js}'],
      synchronize: false,
    }),
    VehiclesModule,
    TracksModule,
    TelemetryModule,
    GeofenceModule,
  ],
})
export class AppModule {}