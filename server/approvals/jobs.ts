/**
 * Hourly expiry of approval requests nobody decided (registered in
 * server/scheduled.ts, cron shared with accounts.cleanup). Marks pending
 * requests past `expires_at` expired and records one `approval.expired`
 * entry each (actor system). Reads treat an overdue request as expired
 * already, so the job only makes that durable. Idempotent.
 */
import type { ScheduledJob } from '../scheduled';
import { expireDueApprovals } from './service';

/** Batches per run (500 rows each); the rest waits for the next hour. */
const MAX_BATCHES = 10;

export const approvalsExpiryJob: ScheduledJob = {
  name: 'approvals.expire',
  cron: '17 * * * *',
  async run({ deps }) {
    for (let i = 0; i < MAX_BATCHES; i++) {
      if ((await expireDueApprovals({ deps })) < 500) break;
    }
  },
};
