import {
  Global,
  Inject,
  Module,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Kafka, Producer } from 'kafkajs';
import type { Env } from '../config/env.validation';
import {
  connectProducer,
  createKafka,
  KAFKA,
  KAFKA_PRODUCER,
} from './kafka.client';

// @Global like RedisModule: any module can publish or consume without
// importing this one.
@Global()
@Module({
  providers: [
    {
      provide: KAFKA,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) =>
        createKafka(
          config.get('KAFKA_BROKERS', { infer: true }),
          config.get('KAFKA_CLIENT_ID', { infer: true }),
        ),
    },
    {
      provide: KAFKA_PRODUCER,
      inject: [KAFKA],
      useFactory: (kafka: Kafka) => connectProducer(kafka),
    },
  ],
  exports: [KAFKA, KAFKA_PRODUCER],
})
export class KafkaModule implements OnApplicationShutdown {
  constructor(@Inject(KAFKA_PRODUCER) private readonly producer: Producer) {}

  async onApplicationShutdown() {
    await this.producer.disconnect();
  }
}
