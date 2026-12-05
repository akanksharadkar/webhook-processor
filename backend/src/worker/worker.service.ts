import { Inject, Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import * as os from 'os';
import { CONFIG, Config } from '../config';
import { QueueService } from '../queue/queue.service';
import { processClaim } from './process-claim';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

@Injectable()
export class WorkerService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly log = new Logger('Worker');
  private running = true;
  private loops: Promise<void>[] = [];

  constructor(private readonly q: QueueService, @Inject(CONFIG) private readonly cfg: Config) {}

  onApplicationBootstrap() {
    // hostname == container id under Docker, so `docker kill <id>` maps to a worker id.
    for (let i = 0; i < this.cfg.workerConcurrency; i++) {
      this.loops.push(this.loop(`${os.hostname()}#${i}`));
    }
    this.log.log(`started ${this.cfg.workerConcurrency} loop(s) on ${os.hostname()}`);
  }

  async onApplicationShutdown() {
    this.running = false;
    await Promise.all(this.loops);
  }

  private async loop(workerId: string) {
    while (this.running) {
      try {
        const claim = await this.q.claim(workerId);
        if (!claim) {
          await sleep(this.cfg.pollMs);
          continue;
        }
        this.log.log(`${workerId} claimed ${claim.eventId} attempt ${claim.attempt}`);
        const outcome = await processClaim(this.q, this.cfg, claim);
        this.log.log(`${workerId} ${claim.eventId} attempt ${claim.attempt} -> ${outcome}`);
      } catch (err) {
        this.log.error(`loop error: ${(err as Error).message}`);
        await sleep(1000);
      }
    }
  }
}
