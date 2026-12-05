import {
  BadRequestException, Body, ConflictException, Controller, Get, HttpCode, Logger,
  NotFoundException, Param, Post, Query,
} from '@nestjs/common';
import { QueueService } from '../queue/queue.service';

@Controller()
export class EventsController {
  private readonly log = new Logger('Api');
  constructor(private readonly q: QueueService) {}

  @Get('health')
  health() {
    return { ok: true };
  }

  @Post('webhooks')
  @HttpCode(202)
  async receive(@Body() body: any) {
    const { eventId, type, data } = body ?? {};
    if (typeof eventId !== 'string' || !eventId) throw new BadRequestException('eventId must be a non-empty string');
    if (typeof type !== 'string' || !type) throw new BadRequestException('type must be a non-empty string');
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new BadRequestException('data must be an object');
    if (typeof data.orderId !== 'string' || !data.orderId) throw new BadRequestException('data.orderId must be a non-empty string');

    const r = await this.q.ingest(eventId, type, data); // persisted before we answer
    if (r.payloadMismatch) this.log.warn(`event ${eventId} re-delivered with a different payload; keeping the first`);
    return { status: 'accepted', eventId, duplicate: r.duplicate };
  }

  @Get('events')
  list(@Query('limit') limit?: string) {
    const n = Math.min(Math.max(parseInt(limit ?? '200', 10) || 200, 1), 1000);
    return this.q.list(n);
  }

  @Get('events/:id')
  async one(@Param('id') id: string) {
    const e = await this.q.get(id);
    if (!e) throw new NotFoundException();
    return e;
  }

  @Post('events/:id/retry')
  @HttpCode(202)
  async retry(@Param('id') id: string) {
    const r = await this.q.manualRetry(id);
    if (r === 'not_found') throw new NotFoundException();
    if (r === 'not_failed') throw new ConflictException('only permanently failed events can be retried');
    return { status: 'requeued', eventId: id };
  }
}
