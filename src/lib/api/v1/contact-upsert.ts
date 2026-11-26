// ============================================================
// One contact upsert as the public API understands it, shared by
// `POST /api/v1/contacts` and `POST /api/v1/contacts/bulk`.
//
// Find-or-create by phone, then tags (set on create, added on an
// existing contact), named custom fields, and a real name for a
// contact that only had its phone number as a placeholder.
// Kept in its own module so both routes run the exact same steps.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import {
  ContactError,
  addContactTags,
  fillPlaceholderName,
  findOrCreateContact,
  normalizeFieldInput,
  setContactFieldsByName,
  setContactTags,
} from '@/lib/api/v1/contacts';

/** Most contacts accepted by one `POST /api/v1/contacts/bulk` call. */
export const MAX_BULK_CONTACTS = 50;

export interface ContactPayload {
  phone: string;
  name?: string;
  email?: string;
  company?: string;
  tags: string[] | null;
  fields: Record<string, string> | null;
}

/** Validate one contact payload. Throws `ContactError` (400) and writes nothing. */
export function parseContactPayload(body: unknown): ContactPayload {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ContactError('Each contact must be a JSON object', 400);
  }
  const b = body as Record<string, unknown>;
  const phone = typeof b.phone === 'string' ? b.phone.trim() : '';
  if (!phone) throw new ContactError("'phone' is required", 400);
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  return {
    phone,
    name: str(b.name),
    email: str(b.email),
    company: str(b.company),
    tags: Array.isArray(b.tags) ? b.tags.filter((t): t is string => typeof t === 'string') : null,
    fields: normalizeFieldInput(b.fields),
  };
}

export async function upsertContactPayload(
  db: SupabaseClient,
  accountId: string,
  auditUserId: string,
  p: ContactPayload
): Promise<{ id: string; created: boolean }> {
  const { id, created } = await findOrCreateContact(db, accountId, auditUserId, {
    phone: p.phone,
    name: p.name,
    email: p.email,
    company: p.company,
  });

  if (p.tags) {
    const applyTags = created ? setContactTags : addContactTags;
    await applyTags(db, accountId, auditUserId, id, p.tags);
  }
  if (p.fields && Object.keys(p.fields).length > 0) {
    await setContactFieldsByName(db, accountId, auditUserId, id, p.fields);
  }
  if (!created && p.name) {
    await fillPlaceholderName(db, accountId, id, p.name);
  }
  return { id, created };
}
