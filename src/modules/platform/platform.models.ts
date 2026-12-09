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
  status: 'active' | 'suspended';
  isDefault: boolean;
  settings: { copyPurpose?: 'demo' | 'trial' | 'production'; driverPhoneSimulator?: boolean; trialEnds?: string };
  notes?: string;
  suspendedReason?: string;
  createdBy?: string;
  createdAt: Date;
  updatedAt: Date;
  lastStartedAt?: Date;
  lastStartError?: string;
}

const tenantSchema = new Schema<TenantRecord>({
  _id: { type: String, required: true },
  slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
  name: { type: String, required: true, trim: true },
  status: { type: String, enum: ['active', 'suspended'], default: 'active' },
  isDefault: { type: Boolean, default: false },
  settings: {
    copyPurpose: { type: String, enum: ['demo', 'trial', 'production'] },
    driverPhoneSimulator: Boolean,
    trialEnds: String,
  },
  notes: String,
  suspendedReason: String,
  createdBy: String,
  lastStartedAt: Date,
  lastStartError: String,
}, { timestamps: true, collection: 'platform_tenants', minimize: false });

export interface DeveloperRecord {
  _id: mongoose.Types.ObjectId;
  email: string;
  name: string;
  passwordHash: string;
  tokenVersion: number;
  status: 'active' | 'disabled';
  mustChangePassword: boolean;
  lastLoginAt?: Date;
  failedLogins: number;
  lockedUntil?: Date;
}

const developerSchema = new Schema<DeveloperRecord>({
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  name: { type: String, required: true, trim: true },
  passwordHash: { type: String, required: true, select: false },
  tokenVersion: { type: Number, default: 0 },
  status: { type: String, enum: ['active', 'disabled'], default: 'active' },
  mustChangePassword: { type: Boolean, default: false },
  lastLoginAt: Date,
  failedLogins: { type: Number, default: 0 },
  lockedUntil: Date,
}, { timestamps: true, collection: 'platform_developers' });

export interface PlatformLogRecord {
  at: Date;
  developerId?: string;
  developerEmail?: string;
  action: string;
  tenantId?: string;
  tenantSlug?: string;
  summary: string;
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
  ip: String,
}, { collection: 'platform_log', versionKey: false });

const compiled = <T>(name: string, schema: Schema<T>) => (): Model<T> => (mongoose.models[name] as Model<T> | undefined) ?? mongoose.model<T>(name, schema);

export const Tenants = compiled('PlatformTenant', tenantSchema);
export const Developers = compiled('PlatformDeveloper', developerSchema);
export const PlatformLog = compiled('PlatformLog', platformLogSchema);

/** Builds the platform's indexes (unique company codes and databases, unique developer e-mails). */
export async function syncPlatformIndexes() {
  await Promise.all([Tenants().init(), Developers().init(), PlatformLog().init()]);
}
