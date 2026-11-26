import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findOrCreateContact: vi.fn(),
  setContactTags: vi.fn(),
  addContactTags: vi.fn(),
  setContactFieldsByName: vi.fn(),
  fillPlaceholderName: vi.fn(),
}));

vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: vi.fn(async () => ({ supabase: {}, accountId: 'account-1' })),
}));

vi.mock('@/lib/api/v1/contacts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/v1/contacts')>()),
  resolveAuditUserId: vi.fn(async () => 'owner-1'),
  findOrCreateContact: mocks.findOrCreateContact,
  setContactTags: mocks.setContactTags,
  addContactTags: mocks.addContactTags,
  setContactFieldsByName: mocks.setContactFieldsByName,
  fillPlaceholderName: mocks.fillPlaceholderName,
}));

import { POST } from './route';
import { MAX_BULK_CONTACTS } from '@/lib/api/v1/contact-upsert';

function req(body: unknown) {
  return new Request('https://x.test/api/v1/contacts/bulk', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
});

describe('POST /api/v1/contacts/bulk', () => {
  it('upserts each item and reports per-item results in order', async () => {
    mocks.findOrCreateContact
      .mockResolvedValueOnce({ id: 'c1', created: true })
      .mockResolvedValueOnce({ id: 'c2', created: false });

    const res = await POST(
      req({
        contacts: [
          { phone: '+919000000001', name: 'A', tags: ['Sheet A'], fields: { City: 'Delhi' } },
          { phone: '+919000000002', tags: ['Sheet A'] },
          { name: 'no phone' },
        ],
      })
    );
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.data.summary).toEqual({ total: 3, created: 1, updated: 1, failed: 1 });
    expect(json.data.results[0]).toEqual({ index: 0, ok: true, id: 'c1', created: true });
    expect(json.data.results[2]).toMatchObject({ index: 2, ok: false });
    expect(mocks.setContactTags).toHaveBeenCalledWith({}, 'account-1', 'owner-1', 'c1', ['Sheet A']);
    expect(mocks.addContactTags).toHaveBeenCalledWith({}, 'account-1', 'owner-1', 'c2', ['Sheet A']);
    expect(mocks.setContactFieldsByName).toHaveBeenCalledWith({}, 'account-1', 'owner-1', 'c1', { City: 'Delhi' });
    expect(mocks.findOrCreateContact).toHaveBeenCalledTimes(2);
  });

  it('rejects a body without a contacts array', async () => {
    const res = await POST(req({ phone: '+919000000001' }));
    expect(res.status).toBe(400);
    expect(mocks.findOrCreateContact).not.toHaveBeenCalled();
  });

  it('rejects more than the batch limit', async () => {
    const contacts = Array.from({ length: MAX_BULK_CONTACTS + 1 }, (_, i) => ({ phone: `+91900000${i}` }));
    const res = await POST(req({ contacts }));
    expect(res.status).toBe(400);
    expect(mocks.findOrCreateContact).not.toHaveBeenCalled();
  });
});
