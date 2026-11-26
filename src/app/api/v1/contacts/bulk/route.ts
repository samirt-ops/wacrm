// ============================================================
// POST /api/v1/contacts/bulk — upsert up to 50 contacts in one call
// (scope: contacts:write).
//
// Body: { "contacts": [ <same object as POST /api/v1/contacts>, ... ] }
//
// Each item runs the same find-or-create-by-phone steps as the single
// endpoint (tags added, named fields saved, placeholder name filled).
// Items run one after another, so a phone that appears twice in one
// batch still ends up as one contact. One bad item does not fail the
// batch: every item gets its own result, in input order.
//
// Built for sheet syncs: one request (one rate-limit hit) per 50 rows
// instead of 50.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { resolveAuditUserId, ContactError } from '@/lib/api/v1/contacts';
import {
  MAX_BULK_CONTACTS,
  parseContactPayload,
  upsertContactPayload,
} from '@/lib/api/v1/contact-upsert';

type ItemResult =
  | { index: number; ok: true; id: string; created: boolean }
  | { index: number; ok: false; error: string };

export async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'contacts:write');

    const body = (await request.json().catch(() => null)) as
      | { contacts?: unknown }
      | null;
    if (!body || typeof body !== 'object' || !Array.isArray(body.contacts)) {
      return fail('bad_request', "Body must be { \"contacts\": [ ... ] }", 400);
    }
    const items = body.contacts;
    if (items.length === 0) {
      return fail('bad_request', "'contacts' must not be empty", 400);
    }
    if (items.length > MAX_BULK_CONTACTS) {
      return fail(
        'bad_request',
        `At most ${MAX_BULK_CONTACTS} contacts per request`,
        400
      );
    }

    const auditUserId = await resolveAuditUserId(ctx.supabase, ctx.accountId);

    const results: ItemResult[] = [];
    for (let index = 0; index < items.length; index++) {
      try {
        const payload = parseContactPayload(items[index]);
        const { id, created } = await upsertContactPayload(
          ctx.supabase,
          ctx.accountId,
          auditUserId,
          payload
        );
        results.push({ index, ok: true, id, created });
      } catch (err) {
        if (err instanceof ContactError) {
          results.push({ index, ok: false, error: err.message });
        } else {
          console.error('[api/v1/contacts/bulk] item failed', err);
          results.push({ index, ok: false, error: 'Internal error' });
        }
      }
    }

    const summary = {
      total: results.length,
      created: results.filter((r) => r.ok && r.created).length,
      updated: results.filter((r) => r.ok && !r.created).length,
      failed: results.filter((r) => !r.ok).length,
    };
    return ok({ summary, results }, 200);
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
