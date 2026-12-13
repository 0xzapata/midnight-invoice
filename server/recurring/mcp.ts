/**
 * MCP tools for recurring invoices, registered by server/mcp.ts through its
 * scope-gated `tool` helper (hidden unless the credential has the scope; the
 * extra scopes a write needs are checked by the service).
 */
import { z } from 'zod';
import { RECURRING_LIMITS } from '../../shared/recurring';
import { recurringBrief } from '../agentViews';
import { AGENT_PAGE, decodeCursor, encodeCursor, queryFingerprint } from '../cursor';
import { errors } from '../errors';
import { detailArg, IDEMPOTENCY_KEY_DOC, json, pageArgs, type ToolRegistrar } from '../mcpTool';
import { parseIdempotencyKey, withIdempotency } from '../services/idempotency';
import { requestApprovalArg } from '../approvals/mcp';
import { isoDate } from '../schemas';
import type { ServiceContext } from '../services/invoices';
import { RECURRING_FIELDS } from './schemas';
import * as recurring from './service';

const CONFIRM =
  'Before calling, confirm with the user in plain words: the cadence (e.g. "every month on the 1st"), the start date, the time zone the dates are counted in, ' +
  'when it ends, and that each invoice will be created automatically.';

const DOCS: Record<string, string> = {
  name: 'Name the user will recognise, e.g. "Globex retainer".',
  templateId: 'Template every invoice is generated from (id from list_templates; create the template first with create_template if needed).',
  clientId: 'Saved client to bill instead of the template’s default client (id from list_clients; requires clients:read), or null to use the template’s.',
  frequency: 'weekly, biweekly (every 2 weeks), monthly, quarterly (every 3 months) or yearly.',
  startDate:
    'First run date, YYYY-MM-DD, also the anchor: weekly schedules run on its weekday, monthly/quarterly/yearly ones on its day of the month (the 31st → the last day of shorter months; 29 Feb → 28 Feb in other years). ' +
    'Today or later; an invoice is generated on each run date and dated with it.',
  timezone: 'IANA time zone the run dates are counted in, e.g. "Europe/Berlin" (default UTC). Ask the user; generation happens shortly after local midnight there.',
  endDate: 'Last possible run date (inclusive), YYYY-MM-DD, or null for no end date.',
  maxOccurrences: `Stop after this many invoices (1-${RECURRING_LIMITS.maxOccurrences}), or null for no limit.`,
  autoAction:
    'What happens to each generated invoice: "draft" (default; the user reviews and sends it) or "mark_sent" (marked sent on its run date). ' +
    '"send_email" (emailed to the client every period) is the user’s decision: with invoices:send, choosing it (or changing, resuming or running such a schedule) only creates an approval request (status "pending_approval") the user approves or denies in the app.',
  overrides: 'Optional values that win over the template: notes (may use placeholders such as {{month_name}}) and taxRate (percent); null = the template’s.',
};

const describe = <T extends z.ZodRawShape>(shape: T): T =>
  Object.fromEntries(Object.entries(shape).map(([k, s]) => [k, DOCS[k] ? (s as z.ZodType).describe(DOCS[k]) : s])) as T;

const idInput = z.object({ id: z.string().describe('Recurring schedule id (UUID, from list_recurring).') });
const revision = z.number().int().optional().describe('Optional optimistic-concurrency check: fail if the schedule changed since you read it (its revision).');

const createShape = describe({
  name: RECURRING_FIELDS.name,
  templateId: RECURRING_FIELDS.templateId,
  clientId: RECURRING_FIELDS.clientId.optional(),
  frequency: RECURRING_FIELDS.frequency,
  startDate: RECURRING_FIELDS.startDate,
  timezone: RECURRING_FIELDS.timezone.optional(),
  endDate: RECURRING_FIELDS.endDate.optional(),
  maxOccurrences: RECURRING_FIELDS.maxOccurrences.optional(),
  autoAction: RECURRING_FIELDS.autoAction.optional(),
  overrides: RECURRING_FIELDS.overrides.optional(),
});

export function registerRecurringTools(tool: ToolRegistrar, ctx: ServiceContext): void {
  tool(
    'list_recurring',
    'recurring:read',
    {
      title: 'List recurring invoice schedules',
      description:
        'List the user’s recurring invoice schedules (e.g. "monthly retainer for Globex on the 1st") with their cadence summary, status (active, paused, ended), next run date, last result and any error. ' +
        'Call this before creating a schedule so you do not create a duplicate. Generated invoices are listed by list_invoices with recurring_id.',
      inputSchema: z.object({
        status: z.array(z.enum(['active', 'paused', 'ended'])).min(1).optional().describe('Only schedules with these statuses.'),
        template_id: RECURRING_FIELDS.templateId.optional().describe('Only schedules using this template.'),
        ...pageArgs,
        ...detailArg,
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ status, template_id, limit, cursor, detail }) => {
      const res = await recurring.listRecurring(ctx, { status, templateId: template_id });
      const fingerprint = queryFingerprint({ status: status ?? null, template_id: template_id ?? null });
      const at = cursor ? decodeCursor(cursor, 'recurring', 'offset') : null;
      if (at && at.q !== fingerprint) throw errors.badRequest('This cursor belongs to a different listing: repeat the same filters, or start without a cursor');
      const offset = at?.o ?? 0;
      const size = limit ?? AGENT_PAGE.default;
      const page = res.recurring.slice(offset, offset + size);
      const more = res.recurring.length > offset + size;
      return json({
        recurring: detail === 'full' ? page : page.map((r) => recurringBrief(r, ctx.appUrl)),
        email: res.email,
        nextCursor: more ? encodeCursor({ k: 'offset', l: 'recurring', o: offset + size, q: fingerprint }) : null,
        truncated: more,
      });
    },
  );

  tool(
    'get_recurring',
    'recurring:read',
    { title: 'Get recurring schedule', description: 'Get one recurring invoice schedule by id.', inputSchema: idInput, annotations: { readOnlyHint: true } },
    async ({ id }) => json({ recurring: await recurring.getRecurring(ctx, id) }),
  );

  tool(
    'preview_recurring',
    'recurring:read',
    {
      title: 'Preview recurring schedule',
      description:
        'Show the next run dates of a schedule and its next invoice as it would be generated (placeholders resolved for that run date, totals computed), plus any problem that would stop it. ' +
        'Pass id for a saved schedule, or schedule (the create_recurring fields) to preview one before saving it — do that and show the user the dates before create_recurring. Also requires templates:read.',
      inputSchema: z.object({
        id: z.string().optional().describe('Recurring schedule id (UUID, from list_recurring). Omit and pass schedule instead to preview an unsaved one.'),
        schedule: z
          .object(createShape)
          .partial({ name: true })
          .optional()
          .describe('An unsaved schedule (same fields as create_recurring; name optional). Nothing is stored.'),
        count: z.number().int().min(1).max(RECURRING_LIMITS.previewMax).optional().describe('How many upcoming dates (default 6).'),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ id, schedule, count }) => {
      if (id && schedule) throw errors.badRequest('Pass either id (a saved schedule) or schedule (an unsaved one), not both');
      if (id) return json(await recurring.previewRecurring(ctx, id, count ?? 6));
      if (!schedule) throw errors.badRequest('Pass id (a saved schedule) or schedule (an unsaved one)');
      return json(await recurring.previewRecurringDraft(ctx, schedule, count ?? 6));
    },
  );

  tool(
    'create_recurring',
    'recurring:write',
    {
      title: 'Create recurring invoice schedule',
      description:
        `Set up a schedule that generates an invoice from a template automatically every period (as drafts unless autoAction is "mark_sent"). ${CONFIRM} ` +
        'Find the template with list_templates (and the client with list_clients). Then show the user the result’s summary and nextRunDate, or preview_recurring. ' +
        'Also requires invoices:write and templates:read (plus clients:read with clientId).',
      inputSchema: z.object({ ...createShape, idempotencyKey: z.string().min(1).max(255).optional().describe(IDEMPOTENCY_KEY_DOC), request_approval: requestApprovalArg }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ idempotencyKey, request_approval: _ask, ...args }) => {
      const r = await withIdempotency(ctx, { endpoint: 'mcp:create_recurring', key: parseIdempotencyKey(idempotencyKey), request: args }, async () => ({
        status: 201,
        body: { recurring: await recurring.createRecurring(ctx, args) },
      }));
      return json(r.replayed ? { ...r.body, replayed: true } : r.body);
    },
  );

  tool(
    'update_recurring',
    'recurring:write',
    {
      title: 'Update recurring schedule',
      description:
        `Change some fields of a recurring schedule; omitted fields are kept. Changing frequency, startDate or timezone recomputes the next run date from today. ${CONFIRM} ` +
        'Invoices already generated never change. Also requires invoices:write and templates:read (plus clients:read with clientId).',
      inputSchema: z.object({ id: z.string().describe('Recurring schedule id (UUID).'), expected_revision: revision, ...describe(createShape), request_approval: requestApprovalArg }).partial({
        name: true,
        templateId: true,
        frequency: true,
        startDate: true,
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ id, expected_revision, request_approval: _ask, ...patch }) => json({ recurring: await recurring.patchRecurring(ctx, id, patch, { ifMatch: expected_revision }) }),
  );

  tool(
    'pause_recurring',
    'recurring:write',
    {
      title: 'Pause recurring schedule',
      description: 'Pause a schedule: no invoices are generated until it is resumed. Pausing a paused schedule succeeds.',
      inputSchema: idInput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ id }) => json({ recurring: await recurring.pauseRecurring(ctx, id) }),
  );

  tool(
    'resume_recurring',
    'recurring:write',
    {
      title: 'Resume recurring schedule',
      description:
        'Resume a paused schedule. Periods missed while paused are skipped, except the most recent one, which is generated next (tell the user which date that is). ' +
        'Also requires invoices:write and templates:read.',
      inputSchema: idInput.extend({ request_approval: requestApprovalArg }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ id }) => json({ recurring: await recurring.resumeRecurring(ctx, id) }),
  );

  tool(
    'run_recurring_now',
    'recurring:write',
    {
      title: 'Generate next recurring invoice now',
      description:
        'Generate the schedule’s next invoice now instead of waiting for its run date (the invoice is dated with that run date). Pass period = the schedule’s nextRunDate: ' +
        'retrying with the same period returns the invoice already generated instead of generating the following one. Ask the user first. Also requires invoices:write and templates:read.',
      inputSchema: idInput.extend({ period: isoDate.optional().describe('The run date to generate (the schedule’s nextRunDate), YYYY-MM-DD.'), request_approval: requestApprovalArg }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ id, period }) => json(await recurring.runRecurringNow(ctx, id, period ? { period } : {})),
  );

  tool(
    'delete_recurring',
    'recurring:write',
    {
      title: 'Delete recurring schedule',
      description: 'Delete a recurring schedule: no more invoices are generated. Invoices it already generated are kept. Prefer pause_recurring if the user may want it again. Deleting twice succeeds.',
      inputSchema: idInput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ id }) => {
      await recurring.deleteRecurring(ctx, id, {});
      return json({ deleted: true, id });
    },
  );
}
