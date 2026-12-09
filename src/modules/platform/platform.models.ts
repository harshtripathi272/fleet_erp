import mongoose, { Schema, type Model } from 'mongoose';
import { env } from '../../config/env.js';
import { connectionFor } from '../../core/tenancy/context.js';

/**
 * The platform's own database (multi-tenant): the list of companies and the developers who run them. It is never
 * a company's database, and no company model is ever compiled on it.
 */

export const platformDbName = () => env.PLATFORM_DB ?? `${mongoose.connection.name || 'fleet'}_platform`;
const platform = () => connectionFor(platformDbName());

export interface TenantRecord {
  _id: mongoose.Types.ObjectId;
  slug: string;
  name: string;
  dbName: string;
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
  slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
  name: { type: String, required: true, trim: true },
  dbName: { type: String, required: true, unique: true },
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
}, { timestamps: true, collection: 'tenants', minimize: false });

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
}, { timestamps: true, collection: 'developers' });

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

const compiled = <T>(name: string, schema: Schema<T>) => (): Model<T> => {
  const connection = platform();
  return (connection.models[name] as Model<T> | undefined) ?? connection.model<T>(name, schema);
};

export const Tenants = compiled('Tenant', tenantSchema);
export const Developers = compiled('Developer', developerSchema);
export const PlatformLog = compiled('PlatformLog', platformLogSchema);

/** Builds the platform's indexes (unique company codes and databases, unique developer e-mails). */
export async function syncPlatformIndexes() {
  await Promise.all([Tenants().init(), Developers().init(), PlatformLog().init()]);
}
