import { Global, Module, OnModuleInit } from '@nestjs/common';
import { Pool } from 'pg';
import { Inject } from '@nestjs/common';
import { CONFIG, Config, PG_POOL, loadConfig } from './config';
import { migrate } from './database/migrate';
import { QueueService } from './queue/queue.service';

@Global()
@Module({
  providers: [
    { provide: CONFIG, useFactory: loadConfig },
    {
      provide: PG_POOL,
      inject: [CONFIG],
      useFactory: (cfg: Config) => new Pool({ connectionString: cfg.databaseUrl, max: cfg.poolSize }),
    },
    QueueService,
  ],
  exports: [CONFIG, PG_POOL, QueueService],
})
export class CoreModule implements OnModuleInit {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}
  async onModuleInit() {
    for (let i = 0; ; i++) {
      try {
        await migrate(this.pool);
        return;
      } catch (e) {
        if (i >= 30) throw e;
        await new Promise((r) => setTimeout(r, 1000)); // DB may still be starting
      }
    }
  }
}
