// src/config/typeorm.config.ts
import { DataSource } from 'typeorm';
import * as dotenv from 'dotenv';

dotenv.config();

const databasePassword = process.env.DB_PASSWORD;
if (!databasePassword) {
  throw new Error('DB_PASSWORD environment variable is required');
}

export default new DataSource({
  type: 'postgres',
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432', 10),
  username: process.env.DB_USER || 'postgres',
  password: databasePassword,
  database: process.env.DB_NAME || 'rally_telemetry',
  entities: [__dirname + '/../**/*.entity{.ts,.js}'],
  migrations: [__dirname + '/../telemetry/migrations/*{.ts,.js}'],
  synchronize: false, // Production/Final Year projects ke liye migrations best hain
});