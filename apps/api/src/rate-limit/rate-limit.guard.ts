import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import { REDIS, type Redis } from '../redis/redis.client';

export const RATE_LIMIT_KEY = 'rateLimit';

// The rate-limit decorator consumes this guard.
// Keeps a tally on specific requests

export type RateLimitRule = {
  // Part of the Redis key, rl:<name>:<id>, so it must be unique per rule.
  name: string;
  // At most `limit` requests per `windowSeconds`...
  limit: number;
  windowSeconds: number;
  // ...per whatever this returns (an IP, an email). undefined skips the rule.
  key: (req: Request) => string | undefined;
};

@Injectable()
export class RateLimitGuard implements CanActivate {
  private readonly logger = new Logger(RateLimitGuard.name);

  constructor(
    private readonly reflector: Reflector,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const rules =
      this.reflector.get<RateLimitRule[] | undefined>(
        RATE_LIMIT_KEY,
        context.getHandler(),
      ) ?? [];
    if (rules.length === 0) return true;

    // Fail open (§6). Checked up front because MULTI, unlike single commands,
    // ignores disableOfflineQueue and would wait for a reconnect attempt first.
    if (!this.redis.isReady) {
      this.logger.warn('Redis unavailable, rate limits skipped');
      return true;
    }

    const http = context.switchToHttp();
    const req = http.getRequest<Request>();

    for (const rule of rules) {
      const id = rule.key(req);
      if (!id) continue;
      const key = `rl:${rule.name}:${id}`;

      let count: number;
      let ttl: number;
      try {
        // One round trip, run as a unit (§3.2): count this request, start the
        // window on its first request (NX: only if there's no TTL yet), and
        // read how much of the window is left.
        [count, , ttl] = await this.redis
          .multi() // Define a multi-line query
          .incr(key) // Increment the keys value
          .expire(key, rule.windowSeconds, 'NX') // Sets the expiry for the key as windowSeconds
          .ttl(key) // returns the Time-to-Live of the key
          .execTyped(); // typed per command: [number, number, number] (Executes multi query)
      } catch (err) {
        // Redis went away mid-request. Same decision: fail open.
        this.logger.warn(`${rule.name} skipped: ${String(err)}`);
        continue;
      }

      // As long as key is still alove meaning ttl > 0
      // Check if the current keys count is greater than the defined rule.limit
      // If limit is reached throw an error, user can only retry after ttl is crossed

      if (count > rule.limit) {
        http.getResponse<Response>().setHeader('Retry-After', ttl);
        throw new HttpException(
          'Too many requests',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    }
    return true;
  }
}
