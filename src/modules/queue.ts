import { Queue } from 'bullmq';
import { config } from '../config.js';
import { newRedis } from '../lib/redis.js';

export const QUEUE = 'dispatch';
export type JobData = { orderId?: string; offerId?: string };

const connection = newRedis();
export const queue = new Queue<JobData>(QUEUE, {
  connection,
  prefix: config.queuePrefix,
  defaultJobOptions: { removeOnComplete: true, removeOnFail: 1000, attempts: 3, backoff: { type: 'exponential', delay: 200 } },
});
queue.on('error', (e) => console.error('queue error', e.message));

/** Duplicates are harmless: the job re-checks the locked order row before doing anything. */
export const enqueueDispatch = (orderId: string) => queue.add('dispatch', { orderId });

export const enqueueDispatchMany = (ids: string[]) =>
  queue.addBulk(ids.map((orderId) => ({
    name: 'dispatch', data: { orderId }, opts: { jobId: `sweep-${orderId}`, removeOnFail: true },
  })));

export const enqueueExpiry = (offerId: string, delayMs: number) => queue.add('expire', { offerId }, { delay: delayMs + 50 });

export async function closeQueue() {
  await queue.close();
  connection.disconnect();
}
