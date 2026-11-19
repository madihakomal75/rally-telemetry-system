import { Controller, Get } from '@nestjs/common';
import { LeaderboardEntry, LeaderboardService } from './leaderboard.service';

@Controller('api/v1/leaderboard')
export class LeaderboardController {
  constructor(private readonly leaderboardService: LeaderboardService) {}

  @Get()
  getLeaderboard(): Promise<LeaderboardEntry[]> {
    return this.leaderboardService.getLeaderboard();
  }
}
