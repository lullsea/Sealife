import { Logger } from '@nestjs/common';
import {
  Kafka,
  logLevel,
  Partitioners,
  type logCreator,
  type Producer,
} from 'kafkajs';

// Two tokens, like REDIS: the client (it makes producers, consumers and
// admins) and the one producer the whole app shares.
export const KAFKA = Symbol('KAFKA');
export const KAFKA_PRODUCER = Symbol('KAFKA_PRODUCER');

const logger = new Logger('kafkajs');

// kafkajs prints JSON lines to the console. Send them through Nest's logger
// instead, so they look like the rest of the log.
const nestLogCreator: logCreator =
  () =>
  ({ level, log: { message, error } }) => {
    const text = error ? `${message}: ${error}` : message;
    if (level === logLevel.ERROR) logger.error(text);
    else if (level === logLevel.WARN) logger.warn(text);
    else logger.log(text);
  };

export function createKafka(brokers: string, clientId: string): Kafka {
  return new Kafka({
    clientId,
    // Any one broker is enough to start; the client learns the rest.
    brokers: brokers.split(','),
    // INFO would log every connection. Only show problems.
    logLevel: logLevel.WARN,
    logCreator: nestLogCreator,
  });
}

export async function connectProducer(kafka: Kafka): Promise<Producer> {
  const producer = kafka.producer({
    // Hash keys the way Java's client and the kafka-* tools do (§4.2).
    // Also silences kafkajs's warning about its v1 partitioner.
    createPartitioner: Partitioners.DefaultPartitioner,
    // 2 retries instead of the default 5, so a send to a dead broker fails
    // within seconds (about 6 s, §7.1).
    retry: { retries: 2 },
  });
  // kafkajs refuses send() until the first connect() has succeeded. After
  // that it reconnects by itself. If Kafka isn't up, startup fails here.
  await producer.connect();
  return producer;
}
