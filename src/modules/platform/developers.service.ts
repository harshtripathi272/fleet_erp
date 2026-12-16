import type { RequestHandler } from 'express';
import mongoose from 'mongoose';
import { env } from '../../config/env.js';
import { ConflictError, ForbiddenError, UnauthorizedError, ValidationError } from '../../core/errors/index.js';
import { logger } from '../../core/logger/index.js';
import { PLATFORM_AUDIENCE, signAccessToken, verifyAccessToken } from '../../core/security/jwt.js';
import { dummyPasswordHash, hashPassword, verifyPassword } from '../../core/security/password.js';
import { randomToken } from '../../core/security/tokens.js';
import { DEVELOPER_ROLES, Developers, PlatformLog, type DeveloperRecord, type DeveloperRole } from './platform.models.js';
import { hashRecovery, matchStep, newRecoveryCodes, newSecret, normaliseRecovery, otpauthUri } from './totp.js';

/**
 * The developers who run the platform (multi-tenant): their own accounts in the platform's database, never a
 * company's. Their tokens are for the dashboard only (a separate audience), and last a working day.
 */

const TOKEN_HOURS = 12;
const MAX_FAILURES = 5;
const LOCK_MINUTES = 15;

// Developers from before roles existed ran everything: they are owners.
const roleOf = (d: Pick<DeveloperRecord, 'role'>): DeveloperRole => d.role ?? 'owner';

const present = (d: Pick<DeveloperRecord, '_id' | 'email' | 'name' | 'status' | 'mustChangePassword' | 'lastLoginAt' | 'role' | 'secondFactor'>) => ({
  id: String(d._id), email: d.email, name: d.name, role: roleOf(d), status: d.status, mustChangePassword: d.mustChangePassword, lastLoginAt: d.lastLoginAt ?? null,
  secondFactor: Boolean(d.secondFactor?.on),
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

export async function login(emailAddress: string, password: string, ip?: string, code?: string) {
  const developer = await Developers().findOne({ email: emailAddress.trim().toLowerCase() }).select('+passwordHash +secondFactor').lean<DeveloperRecord>();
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
  let how = '';
  if (developer.secondFactor?.on) {
    // The password was right; the second step is asked for, and the password sent again with the code.
    if (!code?.trim()) return { secondFactor: true as const };
    const used = await useSecondFactor(developer, code);
    if (!used) {
      const failures = (developer.failedLogins ?? 0) + 1;
      await Developers().updateOne({ _id: developer._id }, { $set: failures >= MAX_FAILURES ? { failedLogins: 0, lockedUntil: new Date(Date.now() + LOCK_MINUTES * 60000) } : { failedLogins: failures } });
      throw new UnauthorizedError('That code is wrong or was already used. Use the newest code from your app, or one of your recovery codes.');
    }
    how = used.via === 'app' ? ' with their authenticator app' : ` with a recovery code (${used.left} left)`;
  }
  await Developers().updateOne({ _id: developer._id }, { $set: { lastLoginAt: new Date(), failedLogins: 0 }, $unset: { lockedUntil: 1 } });
  await PlatformLog().create({ developerId: String(developer._id), developerEmail: developer.email, ip, action: 'sign-in', summary: `${developer.email} signed in to the platform${how}` });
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
  const developer = await Developers().findById(id).select('+secondFactor').lean<DeveloperRecord>();
  if (!developer) throw new UnauthorizedError();
  return { ...present(developer), recoveryCodesLeft: developer.secondFactor?.on ? developer.secondFactor.recovery?.length ?? 0 : null };
}

/* A second step at sign-in (#375 §6): optional for each developer, an authenticator app's codes and ten recovery codes. */

/** A code from the app (each step once) or an unused recovery code (then spent). */
async function useSecondFactor(developer: Pick<DeveloperRecord, '_id' | 'secondFactor'>, code: string): Promise<{ via: 'app' } | { via: 'recovery'; left: number } | null> {
  const factor = developer.secondFactor;
  if (!factor?.on) return null;
  const step = matchStep(factor.secret, code);
  if (step !== undefined) {
    const { modifiedCount } = await Developers().updateOne(
      { _id: developer._id, 'secondFactor.on': true, $or: [{ 'secondFactor.lastStep': { $lt: step } }, { 'secondFactor.lastStep': { $exists: false } }, { 'secondFactor.lastStep': null }] },
      { $set: { 'secondFactor.lastStep': step } },
    );
    return modifiedCount ? { via: 'app' } : null;
  }
  if (normaliseRecovery(code).length !== 10) return null;
  const hash = hashRecovery(code);
  const { modifiedCount } = await Developers().updateOne({ _id: developer._id, 'secondFactor.on': true, 'secondFactor.recovery': hash }, { $pull: { 'secondFactor.recovery': hash } });
  return modifiedCount ? { via: 'recovery', left: (factor.recovery?.length ?? 1) - 1 } : null;
}

const issuer = () => `Platform (${new URL(env.APP_URL).host})`;

async function withPassword(id: string, password: string) {
  const developer = await Developers().findById(id).select('+passwordHash +secondFactor').lean<DeveloperRecord>();
  if (!developer || !(await verifyPassword(password, developer.passwordHash))) throw new ValidationError('The password is wrong', { password: ['Wrong password'] });
  return developer;
}

/** Starts turning it on: a new key for the app, which only counts once a code from it is confirmed. */
export async function startSecondFactor(id: string, password: string) {
  const developer = await withPassword(id, password);
  if (developer.secondFactor?.on) throw new ConflictError('The second step is already on. Turn it off first to move it to another app.');
  const secret = newSecret();
  await Developers().updateOne({ _id: id }, { $set: { secondFactor: { secret, on: false } } });
  return { secret, uri: otpauthUri(issuer(), developer.email, secret) };
}

/** A code from the app proves it was added: the second step is on, with ten recovery codes shown once. */
export async function confirmSecondFactor(id: string, code: string) {
  const developer = await Developers().findById(id).select('+secondFactor').lean<DeveloperRecord>();
  const factor = developer?.secondFactor;
  if (!developer || !factor || factor.on) throw new ConflictError('Start again: there is no new key waiting to be confirmed');
  const step = matchStep(factor.secret, code);
  if (step === undefined) throw new ValidationError('That code doesn\'t match. Check the app shows this account, and that the phone\'s clock is right.', { code: ['Wrong code'] });
  const codes = newRecoveryCodes();
  await Developers().updateOne({ _id: id }, { $set: { 'secondFactor.on': true, 'secondFactor.lastStep': step, 'secondFactor.recovery': codes.map(hashRecovery), 'secondFactor.onSince': new Date() } });
  await PlatformLog().create({ developerId: id, developerEmail: developer.email, action: 'second-factor', summary: `${developer.email} turned on a second step at sign-in` });
  return { on: true, recoveryCodes: codes };
}

/** Turns it off: the password and a current code (or a recovery code), so a borrowed session alone can't. */
export async function turnOffSecondFactor(id: string, password: string, code: string) {
  const developer = await withPassword(id, password);
  if (!developer.secondFactor?.on) {
    await Developers().updateOne({ _id: id }, { $unset: { secondFactor: 1 } });
    return { on: false };
  }
  if (!(await useSecondFactor(developer, code))) throw new ValidationError('That code is wrong or was already used', { code: ['Wrong code'] });
  await Developers().updateOne({ _id: id }, { $unset: { secondFactor: 1 } });
  await PlatformLog().create({ developerId: id, developerEmail: developer.email, action: 'second-factor', summary: `${developer.email} turned off their second step at sign-in` });
  return { on: false };
}

/** Ten new recovery codes; the old ones stop working. */
export async function newRecovery(id: string, code: string) {
  const developer = await Developers().findById(id).select('+secondFactor').lean<DeveloperRecord>();
  if (!developer?.secondFactor?.on) throw new ConflictError('Turn on the second step first');
  if (!(await useSecondFactor(developer, code))) throw new ValidationError('That code is wrong or was already used', { code: ['Wrong code'] });
  const codes = newRecoveryCodes();
  await Developers().updateOne({ _id: id }, { $set: { 'secondFactor.recovery': codes.map(hashRecovery) } });
  await PlatformLog().create({ developerId: id, developerEmail: developer.email, action: 'second-factor', summary: `${developer.email} made new recovery codes; the old ones no longer work` });
  return { recoveryCodes: codes };
}

/** An owner clears another developer's second step (a lost phone and no recovery codes); they are signed out everywhere. */
export async function resetSecondFactor(id: string, by: { id: string; email: string }) {
  if (!mongoose.isValidObjectId(id)) throw new ValidationError('No developer with that id');
  if (id === by.id) throw new ForbiddenError('Turn your own second step off from your account');
  const developer = await Developers().findByIdAndUpdate(id, { $unset: { secondFactor: 1 }, $inc: { tokenVersion: 1 } }, { new: true }).select('+secondFactor').lean<DeveloperRecord>();
  if (!developer) throw new ValidationError('No developer with that id');
  await PlatformLog().create({ developerId: by.id, developerEmail: by.email, action: 'second-factor', summary: `${by.email} reset the second step of ${developer.email}; they sign in with their password alone until they turn it on again` });
  return present(developer);
}

export async function changePassword(id: string, current: string, next: string) {
  const developer = await Developers().findById(id).select('+passwordHash').lean<DeveloperRecord>();
  if (!developer || !(await verifyPassword(current, developer.passwordHash))) throw new ValidationError('The current password is wrong', { current: ['Wrong password'] });
  if (!strongPassword(next)) throw new ValidationError('Use at least 12 characters, with a letter and a digit', { password: ['Too weak'] });
  if (next === current) throw new ValidationError('Choose a password different from the current one', { password: ['Same as before'] });
  await Developers().updateOne({ _id: id }, { $set: { passwordHash: await hashPassword(next), mustChangePassword: false }, $inc: { tokenVersion: 1 } });
  const fresh = await Developers().findById(id).select('+secondFactor').lean<DeveloperRecord>();
  await PlatformLog().create({ developerId: id, developerEmail: developer.email, action: 'password', summary: `${developer.email} changed their password` });
  const token = tokenFor(fresh!);
  return { token: token.token, expiresAt: token.expiresAt, developer: present(fresh!) };
}

/** Signs out of every device. */
export async function signOutEverywhere(id: string) {
  await Developers().updateOne({ _id: id }, { $inc: { tokenVersion: 1 } });
}

export async function listDevelopers() {
  return (await Developers().find().select('+secondFactor').sort({ createdAt: 1 }).lean<DeveloperRecord[]>()).map(present);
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
  const developer = await Developers().findByIdAndUpdate(id, { $set: { status }, $inc: { tokenVersion: 1 } }, { new: true }).select('+secondFactor').lean<DeveloperRecord>();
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
  const developer = await Developers().findByIdAndUpdate(id, { $set: { ...(changes.role ? { role: changes.role } : {}), ...(changes.name ? { name: changes.name.trim() } : {}) }, ...(changes.role ? { $inc: { tokenVersion: 1 } } : {}) }, { new: true }).select('+secondFactor').lean<DeveloperRecord>();
  await PlatformLog().create({ developerId: by.id, developerEmail: by.email, action: 'developer', summary: `${by.email} changed ${before.email}${changes.role ? `: role ${changes.role}` : ''}${changes.name ? `, name ${changes.name}` : ''}` });
  return present(developer!);
}

/** A new first password for another developer, shown once; they choose their own at their next sign-in. */
export async function resetDeveloperPassword(id: string, by: { id: string; email: string }) {
  if (!mongoose.isValidObjectId(id)) throw new ValidationError('No developer with that id');
  if (id === by.id) throw new ForbiddenError('Change your own password from your account');
  const password = `${randomToken(12)}4k`;
  const developer = await Developers().findByIdAndUpdate(id, { $set: { passwordHash: await hashPassword(password), mustChangePassword: true, failedLogins: 0 }, $unset: { lockedUntil: 1 }, $inc: { tokenVersion: 1 } }, { new: true }).select('+secondFactor').lean<DeveloperRecord>();
  if (!developer) throw new ValidationError('No developer with that id');
  await PlatformLog().create({ developerId: by.id, developerEmail: by.email, action: 'developer', summary: `${by.email} reset the password of ${developer.email}` });
  return { developer: present(developer), password };
}
