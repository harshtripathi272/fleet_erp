import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { describeSecrets, isKind, mayReadSecret, providerFor, setStoredSecrets } from '../../core/connections/index.js';
import { ConflictError, NotFoundError, ValidationError } from '../../core/errors/index.js';
import { logger } from '../../core/logger/index.js';
import type { Plain } from '../../core/masters/types.js';
import { currentTenant, runAsTenant, type Tenant } from '../../core/tenancy/context.js';
import { Connection } from '../connections/connection.model.js';
import { ConnectionSecrets, type ConnectionSecretRecord } from './platform.models.js';
import { logPlatform, type Actor } from './tenants.service.js';

/**
 * A company's connection secrets entered on the platform dashboard (#375 §5): a WhatsApp token, an SMS key, a
 * signing secret. Sealed with AES-256-GCM under the key in PLATFORM_SECRETS_KEY, which only the server has; the
 * database alone never gives them up. Saving is off, with a message saying why, until that key is set. A value is
 * never sent back to any screen, never logged, and never in a company's exports, copies or company file: it lives
 * in a platform collection of its own. A saved value comes before a CONNECTION_... server setting of the same name,
 * so existing server settings keep working and a company can move off them one secret at a time.
 */

export const KEY_SETTING = 'PLATFORM_SECRETS_KEY';
const KEY_HINT = `Set ${KEY_SETTING} on the server to 32 random bytes (64 hex characters, e.g. from "openssl rand -hex 32") and restart. Until then, secrets are set as server settings.`;

/** The key from the environment, read each time so a restart with a new one is all it takes. */
function masterKey(): { key: Buffer; id: string } | { problem: string } {
  const raw = process.env[KEY_SETTING]?.trim();
  if (!raw) return { problem: `Saving secrets here is off: ${KEY_HINT}` };
  const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  if (key.length !== 32) return { problem: `${KEY_SETTING} is not usable: it must be 32 bytes, as 64 hex characters or base64. ${KEY_HINT}` };
  return { key, id: createHash('sha256').update(key).digest('hex').slice(0, 12) };
}

/** Whether secrets can be saved here, and why not when they can't. */
export function vaultStatus() {
  const k = masterKey();
  return 'problem' in k ? { ready: false, message: k.problem } : { ready: true, message: 'Secrets saved here are encrypted and never shown again.' };
}

/** Ties a sealed value to its company and name, so it can't be moved to another company or secret in the database. */
const aad = (tenantId: string, name: string) => Buffer.from(`${tenantId}:${name}`, 'utf8');

function seal(tenantId: string, name: string, value: string, key: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad(tenantId, name));
  const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

function open(record: Pick<ConnectionSecretRecord, 'tenantId' | 'name' | 'iv' | 'tag' | 'data' | 'keyId'>): string | undefined {
  const k = masterKey();
  if ('problem' in k || k.id !== record.keyId) return undefined;
  try {
    const decipher = createDecipheriv('aes-256-gcm', k.key, Buffer.from(record.iv, 'base64'));
    decipher.setAAD(aad(record.tenantId, record.name));
    decipher.setAuthTag(Buffer.from(record.tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(record.data, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    return undefined;
  }
}

/*
 * Sealed values are held in memory (still sealed) so a provider can read one at once, as it reads a server setting.
 * Loaded when the platform starts, after every change here, and every minute for a server running more than once.
 */
type Sealed = Pick<ConnectionSecretRecord, 'tenantId' | 'name' | 'iv' | 'tag' | 'data' | 'keyId'>;
let sealed = new Map<string, Map<string, Sealed>>();
let timer: NodeJS.Timeout | undefined;

export async function loadSecrets() {
  const rows = await ConnectionSecrets().find().select('tenantId name iv tag data keyId').lean<Sealed[]>();
  const next = new Map<string, Map<string, Sealed>>();
  for (const r of rows) {
    if (!next.has(r.tenantId)) next.set(r.tenantId, new Map());
    next.get(r.tenantId)!.set(r.name, r);
  }
  sealed = next;
  if (!timer) {
    timer = setInterval(() => { loadSecrets().catch((err) => logger.warn({ err: (err as Error).message }, 'Could not reload the saved connection secrets')); }, 60_000);
    timer.unref();
  }
}

setStoredSecrets((name) => {
  const record = sealed.get(currentTenant().id)?.get(name);
  return record ? open(record) : undefined;
});

/* The dashboard */

/** The setting name a connection gives for one of its secrets: its own, or its signing secret's. */
async function secretName(connectionId: string, key: string) {
  const connection = await Connection.findById(connectionId).lean() as Plain | null;
  if (!connection) throw new NotFoundError('No such connection');
  const names = (connection.secrets ?? {}) as Record<string, string>;
  const name = key === 'signingSecret' && connection.webhookSecretEnv ? String(connection.webhookSecretEnv) : names[key];
  if (!name) throw new ValidationError(`${String(connection.name)} has no secret called ${key}`, { key: ['Not one of its secrets'] });
  // Only a company's own CONNECTION_ names: never SMTP_PASS, RATE_FEED_API_KEY or another server setting.
  if (!name.startsWith('CONNECTION_') || !mayReadSecret(name)) throw new ValidationError(`${name} is one of the server's own settings, so it is set on the server, not here`, { key: ['A server setting'] });
  return { connection, name };
}

/** What a company's connections have saved here: for each secret, when and by whom. Never a value. */
export async function savedSecrets(tenant: Tenant) {
  const rows = await ConnectionSecrets().find({ tenantId: tenant.id }).select('connectionId key name setBy setAt keyId').lean<ConnectionSecretRecord[]>();
  const k = masterKey();
  const keyId = 'problem' in k ? undefined : k.id;
  return rows.map((r) => ({
    connectionId: r.connectionId, key: r.key, name: r.name, setBy: r.setBy ?? null, setAt: r.setAt,
    // Sealed under another key (the key was changed): it can't be read, so it must be entered again.
    usable: r.keyId === keyId,
  }));
}

export async function saveSecret(tenant: Tenant, connectionId: string, key: string, value: string, actor: Actor) {
  const k = masterKey();
  if ('problem' in k) throw new ConflictError(k.problem);
  const { connection, name } = await runAsTenant(tenant, () => secretName(connectionId, key));
  const kind = String(connection.kind);
  const provider = isKind(kind) ? providerFor(kind, String(connection.provider)) : undefined;
  const label = provider ? describeSecrets(provider).find((s) => s.key === key)?.label ?? key : key;
  await ConnectionSecrets().updateOne(
    { tenantId: tenant.id, name },
    { $set: { connectionId, key, ...seal(tenant.id, name, value, k.key), keyId: k.id, setBy: actor.developerEmail, setAt: new Date() } },
    { upsert: true },
  );
  await loadSecrets();
  await logPlatform(actor, 'secret', tenant, `Saved ${label} for the connection ${String(connection.name)} in ${tenant.name} (encrypted; not shown again)`);
  return { saved: true, name };
}

export async function removeSecret(tenant: Tenant, connectionId: string, key: string, actor: Actor) {
  const { connection, name } = await runAsTenant(tenant, () => secretName(connectionId, key));
  const { deletedCount } = await ConnectionSecrets().deleteOne({ tenantId: tenant.id, name });
  if (!deletedCount) throw new NotFoundError('Nothing is saved here for that secret');
  await loadSecrets();
  await logPlatform(actor, 'secret', tenant, `Removed the saved ${key} of ${String(connection.name)} in ${tenant.name}${process.env[name] ? `; the server setting ${name} is used again` : ''}`);
  return { removed: true };
}

/** With a company deleted, its saved secrets go too. */
export async function forgetSecrets(tenantId: string) {
  await ConnectionSecrets().deleteMany({ tenantId });
  await loadSecrets();
}
