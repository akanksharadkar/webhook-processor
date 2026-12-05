import { Module } from '@nestjs/common';
import { CoreModule } from './core.module';
import { EventsController } from './api/events.controller';

@Module({ imports: [CoreModule], controllers: [EventsController] })
export class AppModule {}
