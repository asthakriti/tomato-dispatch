import { Redis } from 'ioredis';
import { config } from '../config.js';

/** Shared command connection. */
export const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 3 });
redis.on('error', (err) => console.error('redis error', err.message));

/** Separate connections: BullMQ workers block, subscribers cannot run commands. */
export const newRedis = () => {
  const r = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
  r.on('error', (err) => console.error('redis error', err.message));
  return r;
};
