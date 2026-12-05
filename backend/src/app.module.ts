import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import * as dotenv from 'dotenv';
import { VehiclesModule } from './vehicles/vehicles.module';
import { TracksModule } from './tracks/tracks.module';
import { TelemetryModule } from './telemetry/telemetry.module';
import { GeofenceModule } from './geofence/geofence.module';
import { AppController } from './app.controller';
import { AppService } from './app.service';

dotenv.config();

const databasePassword = process.env.DB_PASSWORD;
if (!databasePassword) {
  throw new Error('DB_PASSWORD environment variable is required');
}

@Module({
  imports: [
    TypeOrmModule.forRoot({
      type: 'postgres',
      host: process.env.DB_HOST || 'localhost',
      port: parseInt(process.env.DB_PORT || '5432', 10),
      username: process.env.DB_USER || 'postgres',
      password: databasePassword,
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
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}