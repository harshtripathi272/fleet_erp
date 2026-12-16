import { AsyncLocalStorage } from 'node:async_hooks';
import mongoose from 'mongoose';
import { NotFoundError, ValidationError } from '../../core/errors/index.js';
import { sha256 } from '../../core/security/tokens.js';
import { runAsTenant, type Tenant } from '../../core/tenancy/context.js';
import { supportSession } from '../auth/auth.service.js';
import { Session } from '../auth/session.model.js';
import { Role } from '../roles/role.model.js';
import { User } from '../users/user.model.js';
import { SupportAccess, type SupportAccessRecord } from './platform.models.js';
import { logPlatform, type Actor } from './tenants.service.js';

/**
 * Support access (multi-tenant): a developer opens a company as one of its people, to look (read-only, the usual
 * way) or, for an admin, to change things for them. A reason is always asked for, and written in the company's own
 * log and the platform's. The session is marked here by its family (a refresh keeps the family), so every request
 * made with it is held to it on the server (authenticate.ts), not only on the screen, and it ends after a few hours.
 */

export const SUPPORT_HOURS = 2;

export interface SupportView { id: string; readOnly: boolean; developerEmail: string; reason: string; expiresAt: Date; ended: boolean }

/** The support access of the request being handled, for the company's notice. */
export const supportContext = new AsyncLocalStorage<SupportView>();

/*
 * Whether a session family is a support one, kept in memory: a family is marked before its tokens are handed out,
 * so "not support" never turns into "support" later. An ending is read again after a short while.
 */
const known = new Map<string, { at: number; view: SupportView | null }>();
const FRESH_MS = 15_000;

const viewOf = (r: SupportAccessRecord): SupportView => ({
  id: String(r._id), readOnly: r.readOnly, developerEmail: r.developerEmail, reason: r.reason, expiresAt: r.expiresAt, ended: Boolean(r.endedAt) || r.expiresAt <= new Date(),
});

export async function supportFor(tenantId: string, familyId: string): Promise<SupportView | null> {
  const key = `${tenantId}\u0000${familyId}`;
  const cached = known.get(key);
  if (cached && (!cached.view || Date.now() - cached.at < FRESH_MS)) {
    if (cached.view && !cached.view.ended && cached.view.expiresAt <= new Date()) cached.view.ended = true;
    return cached.view;
  }
  const record = await SupportAccess().findOne({ tenantId, familyId }).lean<SupportAccessRecord>();
  const view = record ? viewOf(record) : null;
  if (known.size > 20_000) known.clear();
  known.set(key, { at: Date.now(), view });
  return view;
}

/** The company's first active Owner. */
export async function ownerOf() {
  const role = await Role.findOne({ key: 'owner' }).select('_id').lean();
  const owner = role ? await User.findOne({ roleIds: role._id, status: 'active' }).sort({ createdAt: 1 }).select('_id email name').lean() : null;
  if (!owner) throw new NotFoundError('This company has no active Owner');
  return owner;
}

export interface OpenInput { userId?: string; readOnly: boolean; reason: string }

/** Opens the company as one of its people (its Owner when none is named), marked, with the reason in both logs. */
export async function openSupport(tenant: Tenant, input: OpenInput, actor: Actor & { developerEmail: string }, client: { ip?: string; userAgent?: string }) {
  const reason = input.reason.trim();
  if (reason.length < 5) throw new ValidationError('Say why you are opening the company: it goes in its own log', { reason: ['At least 5 characters'] });
  const expiresAt = new Date(Date.now() + SUPPORT_HOURS * 3_600_000);
  const session = await runAsTenant(tenant, async () => {
    const userId = input.userId ?? String((await ownerOf())._id);
    if (!mongoose.isValidObjectId(userId)) throw new NotFoundError('No such user');
    const user = await User.findById(userId).select('status email').lean();
    if (!user) throw new NotFoundError('No such user');
    if (user.status !== 'active') throw new ValidationError('That person is switched off; switch them on first');
    // The company's own log reads: "Signed in for support by the platform developer a@b.c, read-only, because: …".
    const made = await supportSession(new mongoose.Types.ObjectId(userId), client, `${actor.developerEmail}, ${input.readOnly ? 'read-only' : 'with changes allowed'}, because: ${reason}`);
    const family = await Session.findOne({ tokenHash: sha256(made.refreshToken) }).select('familyId').lean();
    if (!family) throw new Error('The support session was not recorded');
    await SupportAccess().create({
      tenantId: tenant.id, tenantSlug: tenant.slug, familyId: family.familyId, userId, userEmail: user.email,
      developerId: actor.developerId, developerEmail: actor.developerEmail, reason, readOnly: input.readOnly, expiresAt,
    });
    return made;
  });
  await logPlatform(actor, 'support', tenant, `${actor.developerEmail} opened ${tenant.name} as ${session.user.email}, ${input.readOnly ? 'read-only' : 'with changes allowed'}, for ${SUPPORT_HOURS} hours`, { reason });
  return { company: tenant.slug, readOnly: input.readOnly, expiresAt, ...session };
}

/** Support access to the company, newest first: who, as whom, why, and whether it is still open. */
export async function supportHistory(tenant: Tenant) {
  const rows = await SupportAccess().find({ tenantId: tenant.id }).sort({ startedAt: -1 }).limit(100).lean<SupportAccessRecord[]>();
  return rows.map((r) => ({
    id: String(r._id), developerEmail: r.developerEmail, userEmail: r.userEmail, reason: r.reason, readOnly: r.readOnly,
    startedAt: r.startedAt, expiresAt: r.expiresAt, endedAt: r.endedAt ?? null, endedBy: r.endedBy ?? null, open: !r.endedAt && r.expiresAt > new Date(),
  }));
}

/** Ends a support access now: its sessions are signed out in the company, and the record says who ended it. */
export async function endSupport(tenant: Tenant, accessId: string, actor: Actor & { developerEmail: string }) {
  if (!mongoose.isValidObjectId(accessId)) throw new NotFoundError('No such support access');
  const record = await SupportAccess().findOne({ _id: accessId, tenantId: tenant.id }).lean<SupportAccessRecord>();
  if (!record) throw new NotFoundError('No such support access');
  await runAsTenant(tenant, () => Session.updateMany({ familyId: record.familyId, revokedAt: null }, { $set: { revokedAt: new Date(), revokedReason: 'support-ended' } }));
  if (!record.endedAt) await SupportAccess().updateOne({ _id: record._id }, { $set: { endedAt: new Date(), endedBy: actor.developerEmail } });
  known.delete(`${tenant.id}\u0000${record.familyId}`);
  await logPlatform(actor, 'support', tenant, `${actor.developerEmail} ended the support access of ${record.developerEmail} to ${tenant.name}`);
  return { ended: true };
}
