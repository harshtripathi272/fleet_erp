import type { RequestHandler } from 'express';
import { ForbiddenError, UnauthorizedError } from '../core/errors/index.js';
import { requestActor } from '../core/masters/fileFields.js';
import { verifyAccessToken } from '../core/security/jwt.js';
import { Session } from '../modules/auth/session.model.js';
import { Role } from '../modules/roles/role.model.js';
import { User } from '../modules/users/user.model.js';
import { permissionChecker } from './authorize.js';
import { currentTenant } from '../core/tenancy/context.js';
import { supportContext, supportFor } from '../modules/platform/support.service.js';

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Requires `Authorization: Bearer <access token>` for an active user and live session. */
export const authenticate: RequestHandler = Object.assign<RequestHandler, { meta: object }>(async (req, _res, next) => {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) throw new UnauthorizedError('Sign in to continue');
  const claims = verifyAccessToken(header.slice(7).trim());
  if (!claims) throw new UnauthorizedError('Session expired or invalid. Sign in again.');
  if (!/^[0-9a-f]{24}$/.test(claims.sub) || !/^[0-9a-f]{24}$/.test(claims.sid)) throw new UnauthorizedError('Session expired or invalid. Sign in again.');
  // A session opens only its own company (multi-tenant). A token from before companies (no tid) belongs to the default one.
  if ((claims.tid ?? 'default') !== currentTenant().id && !(claims.tid === undefined && currentTenant().isDefault)) {
    throw new UnauthorizedError('This sign-in is for another company. Sign in again.');
  }
  const [user, session] = await Promise.all([
    User.findById(claims.sub).select('status tokenVersion email name roleIds driverId mustChangePassword').lean(),
    Session.findOne({ _id: claims.sid, userId: claims.sub, revokedAt: null, expiresAt: { $gt: new Date() } }).select('familyId').lean(),
  ]);
  if (!user || user.status !== 'active' || user.tokenVersion !== claims.tv || !session) {
    throw new UnauthorizedError('Session expired or invalid. Sign in again.');
  }
  // A developer's support access (platform): held to it here, on every request, whatever the screen does. Read-only
  // refuses every change, signing out excepted; once it ends, the session opens nothing.
  const support = await supportFor(currentTenant().id, session.familyId);
  if (support?.ended) throw new UnauthorizedError('The support access has ended. Open the company again from the platform.');
  if (support?.readOnly && !SAFE.has(req.method) && req.originalUrl.split('?')[0]!.toLowerCase() !== '/api/v1/auth/logout') {
    throw new ForbiddenError('This is a read-only support view: nothing can be changed. Open it with changes allowed from the platform if you need to.');
  }
  // Enforced here, not only on the screen: until it's replaced, a password someone else knows opens nothing but the sign-in routes.
  // Not for a developer's support access: the developer isn't the person, and never chooses their password.
  if (user.mustChangePassword && !support && !req.originalUrl.startsWith('/api/v1/auth/')) throw new ForbiddenError('Choose a new password first');
  const roles = await Role.find({ _id: { $in: user.roleIds ?? [] }, status: 'active' }).select('key permissions').lean();
  const permissions = roles.flatMap((r) => (r.permissions ?? []).map((p) => ({ resource: p.resource, actions: [...p.actions] })));
  req.auth = {
    userId: claims.sub,
    sessionId: claims.sid,
    email: user.email,
    driverId: user.driverId ? String(user.driverId) : undefined,
    name: user.name,
    roles: roles.map((r) => r.key),
    permissions,
    can: permissionChecker(permissions),
  };
  // The rest of the request knows who is asking, so a company file field can check the files it is given (#97).
  const run = () => requestActor.run({ userId: claims.sub, driverId: req.auth!.driverId, can: req.auth!.can }, next);
  if (support) supportContext.run(support, run);
  else run();
}, { meta: { authenticated: true } });
