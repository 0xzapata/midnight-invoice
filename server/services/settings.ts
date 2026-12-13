/**
 * Settings writes (PUT /settings replaces, PATCH /settings merges). Reads stay
 * in services/invoices.ts (`getSettings`), which agents use for defaults.
 *
 * The workspace token may change everything. An agent needs `settings:write`
 * and may change only SETTINGS_DIRECT_FIELDS (currency, tax rate, notes)
 * directly: the sender name, email, address and payment details are the
 * trusted baseline of the email fraud guard and what clients pay to, so a
 * call that changes any of them changes nothing and becomes a
 * `settings.update` approval request instead (or, with
 * `request_approval=false`, a 403).
 */
import type { SettingsResponse } from '../../shared/api';
import { SETTINGS_APPROVAL_FIELDS, type SettingsUpdatePayload } from '../../shared/approvals';
import { DEFAULT_SETTINGS, type DefaultSettings } from '../../shared/settings';
import { requireScope } from '../auth';
import { ApiError, errors } from '../errors';
import { settingsSchema, zodDetails } from '../schemas';
import { raisePending } from '../approvals/service';
import { activityWriteIf, changedFields } from './activity';
import type { ServiceContext } from './invoices';

const SENSITIVE = new Set<string>(SETTINGS_APPROVAL_FIELDS);

const FIELD_LABELS: Record<keyof DefaultSettings, string> = {
  fromName: 'sender name',
  fromEmail: 'sender email',
  fromAddress: 'sender address',
  paymentDetails: 'payment details',
  notes: 'notes',
  taxRate: 'tax rate',
  currency: 'currency',
};

/** One-line summary of a settings change (field names only, never values). */
export const settingsSummary = (fields: string[]) =>
  `Change the default ${fields.map((f) => FIELD_LABELS[f as keyof DefaultSettings] ?? f).join(', ')}`;

/** PUT /settings: replaces the default settings (missing fields take their defaults). */
export async function putSettings(ctx: ServiceContext, body: unknown): Promise<SettingsResponse & { updatedAt: string }> {
  requireScope(ctx.principal, 'settings:write');
  const parsed = settingsSchema.safeParse({ ...DEFAULT_SETTINGS, ...(body as object) });
  if (!parsed.success) throw errors.validation(zodDetails(parsed.error));
  return writeSettings(ctx, parsed.data);
}

/** PATCH /settings: changes only the fields in the body. */
export async function patchSettings(ctx: ServiceContext, body: unknown): Promise<SettingsResponse & { updatedAt: string }> {
  requireScope(ctx.principal, 'settings:write');
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw errors.validation([{ path: '', message: 'Expected an object of settings fields' }]);
  const before = (await ctx.repo.getSettings(ctx.principal.workspaceId))?.settings ?? DEFAULT_SETTINGS;
  const parsed = settingsSchema.partial().strict().safeParse(body);
  if (!parsed.success) throw errors.validation(zodDetails(parsed.error));
  const next = settingsSchema.safeParse({ ...DEFAULT_SETTINGS, ...before, ...parsed.data });
  if (!next.success) throw errors.validation(zodDetails(next.error));
  return writeSettings(ctx, next.data, before);
}

/** Records `settings.updated` with the changed field names (nothing if unchanged). */
async function writeSettings(ctx: ServiceContext, next: DefaultSettings, known?: DefaultSettings): Promise<SettingsResponse & { updatedAt: string }> {
  const current = await ctx.repo.getSettings(ctx.principal.workspaceId);
  const before = known ?? current?.settings ?? DEFAULT_SETTINGS;
  const fields = changedFields(before, next, []);
  if (ctx.principal.type === 'agent') {
    const sensitive = fields.filter((f) => SENSITIVE.has(f));
    if (sensitive.length) {
      if (ctx.requestApproval !== false) {
        const changes = Object.fromEntries(fields.map((f) => [f, next[f as keyof DefaultSettings]])) as SettingsUpdatePayload['changes'];
        await raisePending(ctx, {
          kind: 'settings.update',
          payload: { changes } satisfies SettingsUpdatePayload,
          summary: settingsSummary(fields),
          reasons: ['sender_settings'],
          target: { type: 'settings', id: 'default', label: null },
        });
      }
      throw new ApiError(
        403,
        'forbidden',
        `Agents cannot change the ${sensitive.map((f) => FIELD_LABELS[f as keyof DefaultSettings]).join(', ')} directly: only the user can, because invoices and emails rely on them. Nothing was changed.`,
        {
          fields: sensitive,
          next: 'Call again without request_approval=false (or use request_approval with kind "settings.update"): the user then approves or denies the change in the app.',
        },
      );
    }
  }
  const { updatedAt } = await ctx.repo.putSettings(
    ctx.principal.workspaceId,
    next,
    activityWriteIf(ctx, fields.length ? { action: 'settings.updated', entity: { type: 'settings', id: 'default', label: null }, changes: { fields } } : null),
  );
  return { settings: next, updatedAt };
}
