// ============================================================
// Shared contact logic for the public API (v1) contact endpoints.
//
// Kept out of the route files so `GET/POST /api/v1/contacts` and
// `GET/PATCH /api/v1/contacts/{id}` share one serializer, one
// find-or-create (built on the same `findExistingContact` dedupe the
// webhook and send path use), and one tag-sync routine.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { findExistingContact, isUniqueViolation } from '@/lib/contacts/dedupe';
import { resolveImportTagIds } from '@/lib/contacts/resolve-import-tags';
import { addContactTagAndDispatch } from '@/lib/contacts/tag-events';
import { parseInternationalPhone } from '@/lib/whatsapp/phone-utils';

/** Row select that embeds the contact's tags for serialization. */
export const CONTACT_SELECT = '*, contact_tags(tags(*))';

export interface ApiContact {
  id: string;
  phone: string;
  name: string | null;
  email: string | null;
  company: string | null;
  avatar_url: string | null;
  tags: { id: string; name: string; color: string }[];
  created_at: string;
  updated_at: string;
}

/** Thrown by the helpers below; routes map `.status`/`.message`. */
export class ContactError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ContactError';
    this.status = status;
  }
}

type RawTagJoin = { tags: { id: string; name: string; color: string } | null };

/** Flatten a `CONTACT_SELECT` row into the public contact shape. */
export function serializeContact(row: Record<string, unknown>): ApiContact {
  const joins = (row.contact_tags as RawTagJoin[] | undefined) ?? [];
  return {
    id: row.id as string,
    phone: row.phone as string,
    name: (row.name as string | null) ?? null,
    email: (row.email as string | null) ?? null,
    company: (row.company as string | null) ?? null,
    avatar_url: (row.avatar_url as string | null) ?? null,
    tags: joins
      .map((j) => j.tags)
      .filter((t): t is NonNullable<RawTagJoin['tags']> => t != null)
      .map((t) => ({ id: t.id, name: t.name, color: t.color })),
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
  };
}

/**
 * Resolve the audit `user_id` for API-created rows — the SINGLE source
 * of truth used by every public-API write (contacts, messages,
 * broadcasts, resolve-conversation), so the same key's writes are
 * always attributed to the same human. API callers have no logged-in
 * user, so — like the inbound webhook — we attribute writes to the
 * **WhatsApp config owner** (the webhook's own convention). Contacts
 * can be created before WhatsApp is connected, so we fall back to the
 * account owner when there's no config yet.
 */
export async function resolveAuditUserId(
  db: SupabaseClient,
  accountId: string
): Promise<string> {
  const { data: config } = await db
    .from('whatsapp_config')
    .select('user_id')
    .eq('account_id', accountId)
    .maybeSingle();
  const configOwner = config?.user_id as string | undefined;
  if (configOwner) return configOwner;

  const { data: account } = await db
    .from('accounts')
    .select('owner_user_id')
    .eq('id', accountId)
    .maybeSingle();
  const owner = account?.owner_user_id as string | undefined;
  if (!owner) {
    throw new ContactError('Account owner could not be resolved', 500);
  }
  return owner;
}

export interface ContactInput {
  phone: string;
  name?: string | null;
  email?: string | null;
  company?: string | null;
}

/**
 * Find (by fuzzy phone match) or create a contact in `accountId`.
 * Returns the contact id and whether it was created. Reuses the shared
 * `findExistingContact` dedupe + unique-violation race backstop so an
 * API-created contact is indistinguishable from a webhook-created one.
 */
export async function findOrCreateContact(
  db: SupabaseClient,
  accountId: string,
  auditUserId: string,
  input: ContactInput
): Promise<{ id: string; created: boolean }> {
  // Raw integrator input: the leading `+` is required so the country
  // code is explicit. A national-format number ("4155551212") would
  // otherwise be persisted and then misdelivered on every later send
  // (issue #586).
  const sanitized = parseInternationalPhone(input.phone);
  if (!sanitized) {
    throw new ContactError(
      "'phone' must be an international phone number with a leading + and country code (e.g. +14155550123)",
      400
    );
  }

  const existing = await findExistingContact(db, accountId, sanitized);
  if (existing) return { id: existing.id, created: false };

  const { data: created, error } = await db
    .from('contacts')
    .insert({
      account_id: accountId,
      user_id: auditUserId,
      phone: sanitized,
      name: input.name ?? sanitized,
      email: input.email ?? null,
      company: input.company ?? null,
    })
    .select('id')
    .single();

  if (error || !created) {
    // Lost a race against a concurrent create — the unique index
    // rejected the duplicate. Re-resolve to the winner.
    if (isUniqueViolation(error)) {
      const raced = await findExistingContact(db, accountId, sanitized);
      if (raced) return { id: raced.id, created: false };
    }
    console.error('[api/v1/contacts] create error:', error);
    throw new ContactError('Failed to create contact', 500);
  }

  return { id: created.id, created: true };
}

/** Limits for the `fields` object accepted by `POST /api/v1/contacts`. */
export const MAX_API_FIELDS = 30;
export const MAX_API_FIELD_NAME = 60;
export const MAX_API_FIELD_VALUE = 1000;

/**
 * Validate and normalise the `fields` object of a contact upsert:
 * `{ "Field name": "value" }`. Names are trimmed, values are trimmed
 * strings (numbers and booleans are stringified), empty values are
 * dropped so an import never wipes a value it simply did not carry.
 * Returns `null` when `fields` was not sent at all.
 */
export function normalizeFieldInput(raw: unknown): Record<string, string> | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ContactError("'fields' must be an object of field name to value", 400);
  }
  const out: Record<string, string> = {};
  for (const [key, rawValue] of Object.entries(raw as Record<string, unknown>)) {
    const name = key.trim();
    if (!name || rawValue === undefined || rawValue === null) continue;
    if (name.length > MAX_API_FIELD_NAME) {
      throw new ContactError(`Field name is too long (max ${MAX_API_FIELD_NAME} characters)`, 400);
    }
    let value: string;
    if (typeof rawValue === 'string') value = rawValue.trim();
    else if (typeof rawValue === 'number' || typeof rawValue === 'boolean') value = String(rawValue);
    else throw new ContactError(`Field '${name}' must be a string`, 400);
    if (!value) continue;
    out[name] = value.slice(0, MAX_API_FIELD_VALUE);
  }
  if (Object.keys(out).length > MAX_API_FIELDS) {
    throw new ContactError(`Too many fields (max ${MAX_API_FIELDS})`, 400);
  }
  return out;
}

/**
 * Upsert a contact's custom field values by field *name* (case-
 * insensitive). Fields the account does not have yet are created as
 * text fields, so a new sheet column simply becomes a new field.
 * Only the given fields are written; other values are left untouched.
 */
export async function setContactFieldsByName(
  db: SupabaseClient,
  accountId: string,
  auditUserId: string,
  contactId: string,
  fields: Record<string, string>
): Promise<void> {
  const names = Object.keys(fields);
  if (names.length === 0) return;

  const readFields = async () => {
    const { data, error } = await db
      .from('custom_fields')
      .select('id, field_name')
      .eq('account_id', accountId);
    if (error) throw new ContactError('Failed to read custom fields', 500);
    const map = new Map<string, string>();
    for (const row of (data ?? []) as { id: string; field_name: string }[]) {
      const key = String(row.field_name).trim().toLowerCase();
      if (!map.has(key)) map.set(key, row.id);
    }
    return map;
  };

  let idByKey = await readFields();
  const missing = names.filter((n) => !idByKey.has(n.toLowerCase()));
  if (missing.length > 0) {
    const { error } = await db.from('custom_fields').insert(
      missing.map((field_name) => ({
        account_id: accountId,
        user_id: auditUserId,
        field_name,
        field_type: 'text',
      }))
    );
    if (error) console.error('[api/v1/contacts] custom field create error:', error);
    // Re-read either way: covers a concurrent request that created the
    // same field first, and keeps the first field when names collide.
    idByKey = await readFields();
  }

  const rows = names
    .map((n) => ({
      contact_id: contactId,
      custom_field_id: idByKey.get(n.toLowerCase()),
      value: fields[n],
    }))
    .filter((r): r is { contact_id: string; custom_field_id: string; value: string } =>
      Boolean(r.custom_field_id)
    );
  if (rows.length === 0) return;

  const { error } = await db
    .from('contact_custom_values')
    .upsert(rows, { onConflict: 'contact_id,custom_field_id' });
  if (error) {
    console.error('[api/v1/contacts] custom value upsert error:', error);
    throw new ContactError('Failed to save custom fields', 500);
  }
}

/**
 * Give an existing contact a real name when it only has its phone
 * number as a placeholder (contacts created from an inbound message
 * start that way). A name someone already set is never overwritten.
 */
export async function fillPlaceholderName(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
  name: string
): Promise<void> {
  const clean = name.trim();
  if (!clean) return;
  const { data } = await db
    .from('contacts')
    .select('name, phone')
    .eq('account_id', accountId)
    .eq('id', contactId)
    .maybeSingle();
  if (!data) return;
  const current = String(data.name ?? '').trim();
  if (current && current !== String(data.phone ?? '').trim()) return;
  await db.from('contacts').update({ name: clean }).eq('account_id', accountId).eq('id', contactId);
}

/**
 * Replace a contact's tags to exactly match `tagNames` (case-
 * insensitive; missing tags are created). Pass `[]` to clear all tags.
 * Reuses `resolveImportTagIds` so API and CSV-import tag handling stay
 * consistent.
 */
export async function setContactTags(
  db: SupabaseClient,
  accountId: string,
  auditUserId: string,
  contactId: string,
  tagNames: string[]
): Promise<void> {
  await syncContactTags(db, accountId, auditUserId, contactId, tagNames, true);
}

export async function addContactTags(
  db: SupabaseClient,
  accountId: string,
  auditUserId: string,
  contactId: string,
  tagNames: string[]
): Promise<void> {
  await syncContactTags(db, accountId, auditUserId, contactId, tagNames, false);
}

async function syncContactTags(
  db: SupabaseClient,
  accountId: string,
  auditUserId: string,
  contactId: string,
  tagNames: string[],
  removeUnrequested: boolean
): Promise<void> {
  const { tagIdByKey } = await resolveImportTagIds(db, {
    accountId,
    userId: auditUserId,
    tagNames,
    canCreateTags: true,
  });
  // Same normalization `resolveImportTagIds` applies to `tagNames`
  // (trim, lowercase, skip empty) so every requested name resolves.
  const desired = new Set<string>();
  for (const raw of tagNames) {
    const key = raw.trim().toLowerCase();
    if (!key) continue;
    const tagId = tagIdByKey.get(key);
    if (tagId) desired.add(tagId);
  }

  // Diff against the current joins rather than delete-all-then-insert:
  // a diff only touches tags that actually change, so a mid-operation
  // failure can never wipe tags that were meant to stay. Every write
  // is error-checked and surfaced as a ContactError (→ 500) instead of
  // being swallowed behind a misleading 200.
  const { data: current, error: readErr } = await db
    .from('contact_tags')
    .select('tag_id')
    .eq('contact_id', contactId);
  if (readErr) {
    throw new ContactError('Failed to read contact tags', 500);
  }
  const existing = new Set(
    (current ?? []).map((r) => r.tag_id as string)
  );

  const toAdd = [...desired].filter((id) => !existing.has(id));
  const toRemove = removeUnrequested
    ? [...existing].filter((id) => !desired.has(id))
    : [];

  if (toRemove.length > 0) {
    const { error } = await db
      .from('contact_tags')
      .delete()
      .eq('contact_id', contactId)
      .in('tag_id', toRemove);
    if (error) throw new ContactError('Failed to update contact tags', 500);
  }
  if (toAdd.length > 0) {
    for (const tagId of toAdd) {
      try {
        await addContactTagAndDispatch({
          db,
          accountId,
          contactId,
          tagId,
        });
      } catch (error) {
        console.error('[api/v1/contacts] tag add failed:', error);
        throw new ContactError('Failed to update contact tags', 500);
      }
    }
  }
}

/** Fetch + serialize a single contact scoped to the account, or null. */
export async function getContactById(
  db: SupabaseClient,
  accountId: string,
  contactId: string
): Promise<ApiContact | null> {
  const { data, error } = await db
    .from('contacts')
    .select(CONTACT_SELECT)
    .eq('id', contactId)
    .eq('account_id', accountId)
    .maybeSingle();
  if (error || !data) return null;
  return serializeContact(data as Record<string, unknown>);
}

export { contactSearchFilter } from '@/lib/contacts/search-filter';
