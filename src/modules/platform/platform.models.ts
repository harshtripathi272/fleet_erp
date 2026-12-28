import mongoose, { Schema, type Model } from 'mongoose';

/**
 * The platform's own records (multi-tenant): the list of companies, the developers who run them and what they did.
 * They sit in the same database as the companies' records, in collections of their own (platform_…), and belong
 * to no company: they are declared with mongoose's `model`, without the company scope.
 */

export interface TenantRecord {
  /** The id every record of the company carries: "default" for the first company, else a new ObjectId's hex. */
  _id: string;
  slug: string;
  name: string;
  status: 'active' | 'read-only' | 'suspended';
  isDefault: boolean;
  settings: { copyPurpose?: 'demo' | 'trial' | 'production'; driverPhoneSimulator?: boolean; trialEnds?: string };
  notes?: string;
  suspendedReason?: string;
  readOnlyReason?: string;
  /** A label for what the company pays for (trial, basic, pro…): the platform's own words. */
  plan?: string;
  contact?: { name?: string; email?: string; phone?: string };
  limits?: { users?: number; vehicles?: number; drivers?: number; branches?: number };
  allowedAreas?: string[] | null;
  shared?: { maps?: boolean; routing?: boolean; email?: boolean };
  locks?: { areas?: boolean; brand?: boolean; roles?: boolean; connections?: boolean; regional?: boolean; workspace?: boolean };
  banner?: { text: string; tone: 'info' | 'warning' } | null;
  /** A database of its own, on the same cluster; missing, the shared database. */
  database?: string;
  createdBy?: string;
  createdAt: Date;
  updatedAt: Date;
  lastStartedAt?: Date;
  lastStartError?: string;
  /** A model company: one kept to start new companies of a kind from (a fuel tanker company, a flatbed one…). */
  model?: { description: string; markedBy?: string; markedAt?: Date } | null;
}

const tenantSchema = new Schema<TenantRecord>({
  _id: { type: String, required: true },
  slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
  name: { type: String, required: true, trim: true },
  status: { type: String, enum: ['active', 'read-only', 'suspended'], default: 'active' },
  isDefault: { type: Boolean, default: false },
  settings: {
    copyPurpose: { type: String, enum: ['demo', 'trial', 'production'] },
    driverPhoneSimulator: Boolean,
    trialEnds: String,
  },
  notes: String,
  suspendedReason: String,
  readOnlyReason: String,
  plan: String,
  contact: { name: String, email: String, phone: String },
  limits: { users: Number, vehicles: Number, drivers: Number, branches: Number },
  allowedAreas: { type: [String], default: undefined },
  shared: { maps: Boolean, routing: Boolean, email: Boolean },
  locks: { areas: Boolean, brand: Boolean, roles: Boolean, connections: Boolean, regional: Boolean, workspace: Boolean },
  banner: { type: { text: String, tone: { type: String, enum: ['info', 'warning'] } }, default: null, _id: false },
  database: { type: String, unique: true, sparse: true },
  createdBy: String,
  lastStartedAt: Date,
  lastStartError: String,
  model: { type: { description: String, markedBy: String, markedAt: Date }, default: undefined, _id: false },
}, { timestamps: true, collection: 'platform_tenants', minimize: false });

/**
 * What a developer may do on the platform. Owner: everything, developers included. Admin: everything about
 * companies, not the developers or the platform's own settings. Support: sees everything, opens a company as a
 * user, helps its people (passwords, locks, sign-outs) and runs its jobs. Viewer: sees everything, changes nothing.
 */
export const DEVELOPER_ROLES = ['owner', 'admin', 'support', 'viewer'] as const;
export type DeveloperRole = (typeof DEVELOPER_ROLES)[number];

export interface DeveloperRecord {
  _id: mongoose.Types.ObjectId;
  email: string;
  name: string;
  role?: DeveloperRole;
  passwordHash: string;
  tokenVersion: number;
  status: 'active' | 'disabled';
  mustChangePassword: boolean;
  lastLoginAt?: Date;
  failedLogins: number;
  lockedUntil?: Date;
  /** A second step at sign-in, when the developer turned it on: an authenticator app's codes, and recovery codes. */
  secondFactor?: {
    secret: string;
    on: boolean;
    /** The last 30-second step used, so no code works twice. */
    lastStep?: number;
    /** Hashes of the recovery codes not used yet. */
    recovery?: string[];
    onSince?: Date;
  } | null;
}

const developerSchema = new Schema<DeveloperRecord>({
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  name: { type: String, required: true, trim: true },
  role: { type: String, enum: DEVELOPER_ROLES },
  passwordHash: { type: String, required: true, select: false },
  tokenVersion: { type: Number, default: 0 },
  status: { type: String, enum: ['active', 'disabled'], default: 'active' },
  mustChangePassword: { type: Boolean, default: false },
  lastLoginAt: Date,
  failedLogins: { type: Number, default: 0 },
  lockedUntil: Date,
  secondFactor: { type: { secret: String, on: Boolean, lastStep: Number, recovery: [String], onSince: Date }, default: undefined, _id: false, select: false },
}, { timestamps: true, collection: 'platform_developers' });

export interface PlatformLogRecord {
  at: Date;
  developerId?: string;
  developerEmail?: string;
  action: string;
  tenantId?: string;
  tenantSlug?: string;
  summary: string;
  /** For a change of settings: each setting, before and after. */
  changes?: { path: string; from: unknown; to: unknown }[];
  /** Why a developer did it, when they were asked (support access). */
  reason?: string;
  ip?: string;
}

const platformLogSchema = new Schema<PlatformLogRecord>({
  at: { type: Date, default: () => new Date(), index: true },
  developerId: String,
  developerEmail: String,
  action: { type: String, required: true },
  tenantId: String,
  tenantSlug: { type: String, index: true },
  summary: { type: String, required: true },
  changes: { type: [{ _id: false, path: String, from: Schema.Types.Mixed, to: Schema.Types.Mixed }], default: undefined },
  reason: String,
  ip: String,
}, { collection: 'platform_log', versionKey: false });

/** The platform's own settings: one record. */
export interface PlatformSettingsRecord {
  _id: 'platform';
  /** Every company read-only, with this notice: for upgrades and moves. */
  maintenance: { on: boolean; message?: string };
  /** A notice on every company's screens, under each company's own. */
  banner?: { text: string; tone: 'info' | 'warning' } | null;
  /** What a new company starts with. */
  newCompany: { trialDays: number; copyPurpose: 'demo' | 'trial' | 'production'; plan?: string; limits?: { users?: number; vehicles?: number; drivers?: number; branches?: number }; allowedAreas?: string[] | null };
  /** When a trial ends: the company turns read-only, is suspended, or carries on. */
  trialEndAction: 'read-only' | 'suspend' | 'nothing';
  /** When the companies list says a company needs help. */
  attention: { trialEndingDays: number; signInWithinDays: number; firstTripWithinDays: number; quietDays: number };
  updatedBy?: string;
  updatedAt?: Date;
}

const platformSettingsSchema = new Schema<PlatformSettingsRecord>({
  _id: { type: String, default: 'platform' },
  maintenance: { on: { type: Boolean, default: false }, message: String },
  banner: { type: { text: String, tone: { type: String, enum: ['info', 'warning'] } }, default: null, _id: false },
  newCompany: {
    trialDays: { type: Number, default: 30 },
    copyPurpose: { type: String, enum: ['demo', 'trial', 'production'], default: 'trial' },
    plan: String,
    limits: { users: Number, vehicles: Number, drivers: Number, branches: Number },
    allowedAreas: { type: [String], default: undefined },
  },
  trialEndAction: { type: String, enum: ['read-only', 'suspend', 'nothing'], default: 'read-only' },
  attention: { trialEndingDays: Number, signInWithinDays: Number, firstTripWithinDays: Number, quietDays: Number },
  updatedBy: String,
}, { timestamps: true, collection: 'platform_settings', minimize: false });

/**
 * A developer's way into a company for support: the session family the platform made, whether it may change
 * anything, why it was opened, and until when. Kept after it ends, as the record of who looked and why. A session
 * of a family listed here is held to it on every request (authenticate.ts), whatever the screen does.
 */
export interface SupportAccessRecord {
  _id: mongoose.Types.ObjectId;
  tenantId: string;
  tenantSlug: string;
  familyId: string;
  userId: string;
  userEmail: string;
  developerId?: string;
  developerEmail: string;
  reason: string;
  readOnly: boolean;
  startedAt: Date;
  expiresAt: Date;
  endedAt?: Date;
  endedBy?: string;
}

const supportAccessSchema = new Schema<SupportAccessRecord>({
  tenantId: { type: String, required: true },
  tenantSlug: String,
  familyId: { type: String, required: true },
  userId: String,
  userEmail: String,
  developerId: String,
  developerEmail: { type: String, required: true },
  reason: { type: String, required: true },
  readOnly: { type: Boolean, required: true },
  startedAt: { type: Date, default: () => new Date() },
  expiresAt: { type: Date, required: true },
  endedAt: Date,
  endedBy: String,
}, { collection: 'platform_support_access', versionKey: false });
supportAccessSchema.index({ tenantId: 1, familyId: 1 }, { unique: true });
supportAccessSchema.index({ tenantId: 1, startedAt: -1 });

/**
 * A company's connection secret entered on the dashboard (#375 §5), sealed with AES-256-GCM under the key in
 * PLATFORM_SECRETS_KEY. Kept apart from the company's own data, so it is never in its exports, copies or company
 * file. Found by the server-setting name its connection gives for the secret (CONNECTION_ACME_WA_ACCESS_TOKEN).
 */
export interface ConnectionSecretRecord {
  tenantId: string;
  name: string;
  connectionId: string;
  key: string;
  iv: string;
  tag: string;
  data: string;
  /** Which key sealed it (the start of the key's SHA-256), so a changed key is noticed rather than misread. */
  keyId: string;
  setBy?: string;
  setAt: Date;
}

const connectionSecretSchema = new Schema<ConnectionSecretRecord>({
  tenantId: { type: String, required: true },
  name: { type: String, required: true },
  connectionId: { type: String, required: true },
  key: { type: String, required: true },
  iv: { type: String, required: true },
  tag: { type: String, required: true },
  data: { type: String, required: true },
  keyId: { type: String, required: true },
  setBy: String,
  setAt: { type: Date, default: () => new Date() },
}, { collection: 'platform_connection_secrets', versionKey: false });
connectionSecretSchema.index({ tenantId: 1, name: 1 }, { unique: true });

const compiled = <T>(name: string, schema: Schema<T>) => (): Model<T> => (mongoose.models[name] as Model<T> | undefined) ?? mongoose.model<T>(name, schema);

export const Tenants = compiled('PlatformTenant', tenantSchema);
export const Developers = compiled('PlatformDeveloper', developerSchema);
export const PlatformLog = compiled('PlatformLog', platformLogSchema);
export const PlatformSettings = compiled('PlatformSettings', platformSettingsSchema);
export const SupportAccess = compiled('PlatformSupportAccess', supportAccessSchema);
export const ConnectionSecrets = compiled('PlatformConnectionSecret', connectionSecretSchema);

/** Builds the platform's indexes (unique company codes and databases, unique developer e-mails). */
export async function syncPlatformIndexes() {
  await Promise.all([Tenants().init(), Developers().init(), PlatformLog().init(), PlatformSettings().init(), SupportAccess().init(), ConnectionSecrets().init()]);
}
