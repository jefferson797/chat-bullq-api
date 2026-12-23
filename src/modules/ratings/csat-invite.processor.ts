import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { CSAT_QUEUE, RatingsService } from './ratings.service';

/** Manda o convite da pesquisa na hora marcada (ver RatingsService.requestRating). */
@Processor(CSAT_QUEUE, { concurrency: 2 })
export class CsatInviteProcessor extends WorkerHost {
  private readonly logger = new Logger(CsatInviteProcessor.name);

  constructor(private readonly ratings: RatingsService) {
    super();
  }

  async process(job: Job<{ ratingId: string }>): Promise<string> {
    const r = await this.ratings.sendInvite(job.data.ratingId);
    this.logger.log(`CSAT job rating=${job.data.ratingId}: ${r}`);
    return r;
  }
}
