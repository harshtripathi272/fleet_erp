import type { RequestHandler } from 'express';
import mongoose from 'mongoose';
import { env } from '../../config/env.js';
import { ConflictError, ForbiddenError, UnauthorizedError, ValidationError } from '../../core/errors/index.js';
import { logger } from '../../core/logger/index.js';
import { PLATFORM_AUDIENCE, signAccessToken, verifyAccessToken } from '../../core/security/jwt.js';
import { dummyPasswordHash, hashPassword, verifyPassword } from '../../core/security/password.js';
import { randomToken } from '../../core/security/tokens.js';
import { DEVELOPER_ROLES, Developers, PlatformLog, type DeveloperRecord, type DeveloperRole } from './platform.models.js';

/**
 * The developers who run the platform (multi-tenant): their own accounts in the platform's database, never a
 * company's. Their tokens are for the dashboard only (a separate audience), and last a working day.
 */

const TOKEN_HOURS = 12;
const MAX_FAILURES = 5;
const LOCK_MINUTES = 15;

// Developers from before roles existed ran everything: they are owners.
const roleOf = (d: Pick<DeveloperRecord, 'role'>): DeveloperRole => d.role ?? 'owner';

const present = (d: Pick<DeveloperRecord, '_id' | 'email' | 'name' | 'status' | 'mustChangePassword' | 'lastLoginAt' | 'role'>) => ({
  id: String(d._id), email: d.email, name: d.name, role: roleOf(d), status: d.status, mustChangePassword: d.mustChangePassword, lastLoginAt: d.lastLoginAt ?? null,
});

/** What each role may do, from least to most. */
const RANK: Record<DeveloperRole, number> = { viewer: 0, support: 1, admin: 2, owner: 3 };
export type Need = 'read' | 'support' | 'admin' | 'owner';
const NEED_RANK: Record<Need, number> = { read: 0, support: 1, admin: 2, owner: 3 };

/** Refuses a developer whose role does not reach what the route needs. */
export const requireRole = (need: Need): RequestHandler => (req, _res, next) => {
  const role = req.developer?.role ?? 'viewer';
  if (RANK[role] < NEED_RANK[need]) throw new ForbiddenError(`Your platform role (${role}) can't do this; it needs ${need === 'read' ? 'any role' : `a ${need}`}.`);
  next();
};

export const strongPassword = (password: string) => password.length >= 12 && /[A-Za-z]/.test(password) && /\d/.test(password);

/** The first developer, from PLATFORM_EMAIL and PLATFORM_PASSWORD, when there is none yet. */
export async function ensureFirstDeveloper() {
  if (!env.PLATFORM_EMAIL || !env.PLATFORM_PASSWORD) return { created: false };
  if (await Developers().exists({})) return { created: false };
  await Developers().create({ email: env.PLATFORM_EMAIL, name: env.PLATFORM_EMAIL.split('@')[0]!, role: 'owner', passwordHash: await hashPassword(env.PLATFORM_PASSWORD), mustChangePassword: true });
  logger.info({}, 'First platform developer created from PLATFORM_EMAIL; the password must be changed at first sign-in');
  return { created: true };
}

function tokenFor(developer: Pick<DeveloperRecord, '_id' | 'tokenVersion'>) {
  return signAccessToken({ sub: String(developer._id), sid: randomToken(12), tv: developer.tokenVersion ?? 0 }, TOKEN_HOURS * 3600, env.JWT_SECRET, PLATFORM_AUDIENCE);
}

export async function login(emailAddress: string, password: string, ip?: string) {
  const developer = await Developers().findOne({ email: emailAddress.trim().toLowerCase() }).select('+passwordHash').lean<DeveloperRecord>();
  if (!developer) {
    await verifyPassword(password, await dummyPasswordHash());
    throw new UnauthorizedError('E-mail or password is wrong');
  }
  if (developer.lockedUntil && developer.lockedUntil > new Date()) throw new UnauthorizedError(`Too many tries. Try again after ${LOCK_MINUTES} minutes.`);
  if (developer.status !== 'active' || !(await verifyPassword(password, developer.passwordHash))) {
    const failures = (developer.failedLogins ?? 0) + 1;
    await Developers().updateOne({ _id: developer._id }, { $set: failures >= MAX_FAILURES ? { failedLogins: 0, lockedUntil: new Date(Date.now() + LOCK_MINUTES * 60000) } : { failedLogins: failures } });
    throw new UnauthorizedError('E-mail or password is wrong');
  }
  await Developers().updateOne({ _id: developer._id }, { $set: { lastLoginAt: new Date(), failedLogins: 0 }, $unset: { lockedUntil: 1 } });
  await PlatformLog().create({ developerId: String(developer._id), developerEmail: developer.email, ip, action: 'sign-in', summary: `${developer.email} signed in to the platform` });
  const token = tokenFor(developer);
  return { token: token.token, expiresAt: token.expiresAt, developer: present(developer) };
}

/** Requires a developer's token on the platform's routes. Until the first password is changed, only that is allowed. */
export const requireDeveloper: RequestHandler = async (req, _res, next) => {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) throw new UnauthorizedError('Sign in to the platform to continue');
  const claims = verifyAccessToken(header.slice(7).trim(), env.JWT_SECRET, PLATFORM_AUDIENCE);
  if (!claims || !mongoose.isValidObjectId(claims.sub)) throw new UnauthorizedError('Session expired. Sign in again.');
  const developer = await Developers().findById(claims.sub).lean<DeveloperRecord>();
  if (!developer || developer.status !== 'active' || (developer.tokenVersion ?? 0) !== claims.tv) throw new UnauthorizedError('Session expired. Sign in again.');
  if (developer.mustChangePassword && !req.path.startsWith('/me')) throw new ForbiddenError('Choose a new password first');
  req.developer = { id: String(developer._id), email: developer.email, name: developer.name, role: roleOf(developer) };
  next();
};

export async function me(id: string) {
  const developer = await Developers().findById(id).lean<DeveloperRecord>();
  if (!developer) throw new UnauthorizedError();
  return present(developer);
}

export async function changePassword(id: string, current: string, next: string) {
  const developer = await Developers().findById(id).select('+passwordHash').lean<DeveloperRecord>();
  if (!developer || !(await verifyPassword(current, developer.passwordHash))) throw new ValidationError('The current password is wrong', { current: ['Wrong password'] });
  if (!strongPassword(next)) throw new ValidationError('Use at least 12 characters, with a letter and a digit', { password: ['Too weak'] });
  if (next === current) throw new ValidationError('Choose a password different from the current one', { password: ['Same as before'] });
  await Developers().updateOne({ _id: id }, { $set: { passwordHash: await hashPassword(next), mustChangePassword: false }, $inc: { tokenVersion: 1 } });
  const fresh = await Developers().findById(id).lean<DeveloperRecord>();
  await PlatformLog().create({ developerId: id, developerEmail: developer.email, action: 'password', summary: `${developer.email} changed their password` });
  const token = tokenFor(fresh!);
  return { token: token.token, expiresAt: token.expiresAt, developer: present(fresh!) };
}

/** Signs out of every device. */
export async function signOutEverywhere(id: string) {
  await Developers().updateOne({ _id: id }, { $inc: { tokenVersion: 1 } });
}

export async function listDevelopers() {
  return (await Developers().find().sort({ createdAt: 1 }).lean<DeveloperRecord[]>()).map(present);
}

/** Another developer, with a first password they change at their first sign-in. */
export async function addDeveloper(input: { email: string; name: string; password?: string; role?: DeveloperRole }, by: { id: string; email: string }) {
  const email = input.email.trim().toLowerCase();
  if (await Developers().exists({ email })) throw new ConflictError('A developer already has that e-mail');
  const password = input.password ?? `${randomToken(12)}4k`;
  if (!strongPassword(password)) throw new ValidationError('Use at least 12 characters, with a letter and a digit', { password: ['Too weak'] });
  const created = await Developers().create({ email, name: input.name.trim(), role: input.role ?? 'viewer', passwordHash: await hashPassword(password), mustChangePassword: true });
  await PlatformLog().create({ developerId: by.id, developerEmail: by.email, action: 'developer', summary: `${by.email} added the developer ${email} (${input.role ?? 'viewer'})` });
  return { developer: present(created.toObject()), password: input.password ? undefined : password };
}

export async function setDeveloperStatus(id: string, status: 'active' | 'disabled', by: { id: string; email: string }) {
  if (!mongoose.isValidObjectId(id)) throw new ValidationError('No developer with that id');
  if (id === by.id && status === 'disabled') throw new ForbiddenError('You can\'t switch off your own account');
  if (status === 'disabled' && (await Developers().countDocuments({ status: 'active', _id: { $ne: id } })) === 0) throw new ForbiddenError('The platform needs at least one active developer');
  const developer = await Developers().findByIdAndUpdate(id, { $set: { status }, $inc: { tokenVersion: 1 } }, { new: true }).lean<DeveloperRecord>();
  if (!developer) throw new ValidationError('No developer with that id');
  await PlatformLog().create({ developerId: by.id, developerEmail: by.email, action: 'developer', summary: `${by.email} ${status === 'disabled' ? 'switched off' : 'switched on'} ${developer.email}` });
  return present(developer);
}

async function activeOwners(exceptId: string) {
  return Developers().countDocuments({ status: 'active', _id: { $ne: exceptId }, $or: [{ role: 'owner' }, { role: { $exists: false } }] });
}

/** Changes a developer's role or name. The platform always keeps one active owner. */
export async function changeDeveloper(id: string, changes: { role?: DeveloperRole; name?: string }, by: { id: string; email: string }) {
  if (!mongoose.isValidObjectId(id)) throw new ValidationError('No developer with that id');
  if (changes.role && !DEVELOPER_ROLES.includes(changes.role)) throw new ValidationError('No such role');
  const before = await Developers().findById(id).lean<DeveloperRecord>();
  if (!before) throw new ValidationError('No developer with that id');
  if (changes.role && changes.role !== 'owner' && roleOf(before) === 'owner' && (await activeOwners(id)) === 0) throw new ForbiddenError('The platform needs at least one active owner');
  const developer = await Developers().findByIdAndUpdate(id, { $set: { ...(changes.role ? { role: changes.role } : {}), ...(changes.name ? { name: changes.name.trim() } : {}) }, ...(changes.role ? { $inc: { tokenVersion: 1 } } : {}) }, { new: true }).lean<DeveloperRecord>();
  await PlatformLog().create({ developerId: by.id, developerEmail: by.email, action: 'developer', summary: `${by.email} changed ${before.email}${changes.role ? `: role ${changes.role}` : ''}${changes.name ? `, name ${changes.name}` : ''}` });
  return present(developer!);
}

/** A new first password for another developer, shown once; they choose their own at their next sign-in. */
export async function resetDeveloperPassword(id: string, by: { id: string; email: string }) {
  if (!mongoose.isValidObjectId(id)) throw new ValidationError('No developer with that id');
  if (id === by.id) throw new ForbiddenError('Change your own password from your account');
  const password = `${randomToken(12)}4k`;
  const developer = await Developers().findByIdAndUpdate(id, { $set: { passwordHash: await hashPassword(password), mustChangePassword: true, failedLogins: 0 }, $unset: { lockedUntil: 1 }, $inc: { tokenVersion: 1 } }, { new: true }).lean<DeveloperRecord>();
  if (!developer) throw new ValidationError('No developer with that id');
  await PlatformLog().create({ developerId: by.id, developerEmail: by.email, action: 'developer', summary: `${by.email} reset the password of ${developer.email}` });
  return { developer: present(developer), password };
}
