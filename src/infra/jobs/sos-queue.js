import { Queue, Worker } from 'bullmq';

export const SOS_QUEUE_NAME = 'sos-escalation';
export const DEFAULT_ESCALATION_DELAY_MS = 12_000;

export function parseRedisConnection(redisUrl = process.env.REDIS_URL || 'redis://localhost:6379') {
  const parsed = new URL(redisUrl);
  const dbPath = parsed.pathname.replace('/', '');
  const familyParam = parsed.searchParams.get('family');
  const familyOption = ['0', '4', '6'].includes(familyParam)
    ? { family: Number(familyParam) }
    : parsed.hostname.endsWith('.railway.internal')
      ? { family: 0 }
      : {};

  return {
    host: parsed.hostname || 'localhost',
    port: parsed.port ? Number(parsed.port) : 6379,
    username: parsed.username ? decodeURIComponent(parsed.username) : undefined,
    password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
    db: dbPath ? Number(dbPath) : 0,
    tls: parsed.protocol === 'rediss:' ? {} : undefined,
    ...familyOption,
    maxRetriesPerRequest: null,
  };
}

export function escalationJobId(eventId, step) {
  return `sos-${eventId}-step-${step}`;
}

export function createNoopSosQueue() {
  return {
    async scheduleEscalation() {
      return null;
    },
    async cancelEscalations() {
      return 0;
    },
    async close() {},
  };
}

export function createSosQueue({
  redisUrl = process.env.REDIS_URL || 'redis://localhost:6379',
  connection = parseRedisConnection(redisUrl),
  defaultDelayMs = DEFAULT_ESCALATION_DELAY_MS,
} = {}) {
  const queue = new Queue(SOS_QUEUE_NAME, { connection });

  queue.on('error', (err) => {
    console.error('[sos-queue] queue error:', err);
  });

  return {
    queue,

    async scheduleEscalation({
      eventId,
      userId,
      fromPriority,
      toPriority = null,
      exhausted = false,
      delayMs = defaultDelayMs,
    }) {
      const stepKey = exhausted || toPriority == null ? 'exhausted' : String(toPriority);
      const jobId = escalationJobId(eventId, stepKey);

      return queue.add(
        'escalate',
        { eventId, userId, fromPriority, toPriority, exhausted },
        {
          jobId,
          delay: delayMs,
          removeOnComplete: true,
          removeOnFail: 100,
        }
      );
    },

    async cancelEscalations(eventId) {
      let removed = 0;
      const knownSteps = ['1', '2', '3', 'exhausted'];

      for (const step of knownSteps) {
        const job = await queue.getJob(escalationJobId(eventId, step));
        if (job) {
          try {
            await job.remove();
            removed += 1;
          } catch {
            // Job may already be active or removed; DB state-guard handles in-flight jobs.
          }
        }
      }

      return removed;
    },

    async close() {
      await queue.close();
    },
  };
}

export function createSosWorker({
  redisUrl = process.env.REDIS_URL || 'redis://localhost:6379',
  connection = parseRedisConnection(redisUrl),
  processor,
  concurrency = 5,
}) {
  const worker = new Worker(SOS_QUEUE_NAME, processor, {
    connection,
    concurrency,
  });

  worker.on('error', (err) => {
    console.error('[sos-worker] worker error:', err);
  });

  worker.on('failed', (job, err) => {
    console.error(`[sos-worker] job ${job?.id} failed:`, err);
  });

  return {
    worker,
    async close() {
      await worker.close();
    },
  };
}
