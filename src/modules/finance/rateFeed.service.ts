import { contextFor, providerFor, providersOf, type RateSource } from '../../core/connections/index.js';
import { ValidationError } from '../../core/errors/index.js';
import { logger } from '../../core/logger/index.js';
import { audit } from '../../core/masters/audit.js';
import * as MasterService from '../../core/masters/service.js';
import type { Plain } from '../../core/masters/types.js';
import { Connection } from '../connections/connection.model.js';
import { activeConnection, connectionDefinition, connectionRules, openConnection, recordError, recordUse } from '../connections/connections.service.js';
import { Company } from '../company/company.model.js';
import { effectiveRegional } from '../company/regional.js';
import * as Fmt from '../../core/format/regional.js';
import { Currency } from './models/currency.model.js';
import { ExchangeRate } from './models/exchangeRate.model.js';
import { RateFeedRun } from './models/rateFeedRun.model.js';
import { serverSecret } from '../../core/connections/registry.js';
import { moneySettings } from './settings.service.js';
import { Message } from '../operations/models/message.model.js';
import { post, queue } from '../operations/support.js';

/**
 * The daily exchange-rate feed (issue #22). Rates are stored in the exchange-rates master as
 * "1 <currency> = rate <base currency>", with source "feed" and the day's date in the company's time zone.
 * A rate someone entered by hand or from the bank for that pair and day is never overwritten.
 *
 * Where the rates come from is the switched-on rates connection (#59); with none, the feed is off and
 * rates are typed in by hand. Which currencies, and when, stay company settings here.
 */

export interface RateFeedSettings { provider: string; currencyIds: string[]; fetchAt: string }

const FETCH_TIMEOUT_MS = 20_000;

/** The calendar day of `at` in the company's time zone, as midnight UTC of that day (how rate dates are stored). */
export const companyDay = (at: Date, timeZone: string): Date => Fmt.companyDay(at, { ...Fmt.regional(), timeZone });

async function company() {
  return Company.findOne().select('baseCurrencyId timezone rateFeed').lean<{ baseCurrencyId?: unknown; timezone?: string; rateFeed?: { provider?: string; currencyIds?: unknown[]; fetchAt?: string } }>();
}

export async function feedSettings(): Promise<RateFeedSettings> {
  const [c, connection] = await Promise.all([company(), activeConnection('rates')]);
  return { provider: connection ? String(connection.provider) : 'manual', currencyIds: (c?.rateFeed?.currencyIds ?? []).map(String), fetchAt: c?.rateFeed?.fetchAt ?? '06:00' };
}

/** Whether the server holds every secret the rates connection names (never the values). */
function keysSet(connection: Plain | null) {
  if (!connection) return false;
  const provider = providerFor('rates', String(connection.provider));
  return (provider?.secrets ?? []).filter((s) => s.required).every((s) => {
    const name = (connection.secrets as Record<string, string> | undefined)?.[s.key];
    return Boolean(serverSecret(name));
  });
}

/** What the exchange-rates screen shows: the setting, the providers, whether a key is set (never the key), the last runs. */
export async function feedStatus() {
  const [settings, runs, c, connection, rules] = await Promise.all([feedSettings(), RateFeedRun.find().sort({ at: -1 }).limit(10).lean(), company(), activeConnection('rates'), connectionRules()]);
  const allowed = rules.rates?.providers;
  return {
    ...settings,
    baseCurrencyId: c?.baseCurrencyId ? String(c.baseCurrencyId) : null,
    providers: [{ key: 'manual', label: 'Manual (no feed)', needsKey: false, simulated: false }, ...providersOf('rates').filter((p) => !allowed?.length || allowed.includes(p.key)).map((p) => ({ key: p.key, label: p.label, needsKey: (p.secrets ?? []).some((x) => x.required), simulated: Boolean(p.simulated) }))],
    keyConfigured: keysSet(connection),
    connectionId: connection ? String(connection._id) : null,
    runs: runs.map(({ _id, ...r }) => ({ id: String(_id), ...r })),
  };
}

/**
 * The provider picked on the exchange-rates screen is the rates connection: "manual" switches it off,
 * a provider switches on that provider's connection, set up with RATE_FEED_API_KEY when it needs a key.
 */
async function chooseProvider(key: string, actorId?: string) {
  const ctx = { actorId };
  const active = await activeConnection('rates');
  if (active && String(active.provider) === key) return;
  if (active) await MasterService.update(connectionDefinition, String(active._id), connectionDefinition.updateSchema.parse({ version: active.version, enabled: false }) as Plain, ctx);
  if (key === 'manual') return;
  const provider = providerFor('rates', key)!;
  const existing = await Connection.findOne({ kind: 'rates', provider: key, status: 'active' }).lean() as Plain | null;
  if (existing) {
    await MasterService.update(connectionDefinition, String(existing._id), connectionDefinition.updateSchema.parse({ version: existing.version, enabled: true }) as Plain, ctx);
    return;
  }
  const needsKey = (provider.secrets ?? []).find((s) => s.required);
  await MasterService.create(connectionDefinition, connectionDefinition.createSchema.parse({
    code: `RATES-${key.toUpperCase()}`.slice(0, 32), name: provider.label, kind: 'rates', provider: key, enabled: true,
    ...(needsKey ? { secrets: { [needsKey.key]: 'RATE_FEED_API_KEY' } } : {}),
  }) as Plain, ctx);
}

export async function saveFeedSettings(input: Partial<RateFeedSettings>, actorId?: string) {
  if (input.provider && input.provider !== 'manual' && !providerFor('rates', input.provider)) throw new ValidationError('Unknown rate provider', { provider: [`"${input.provider}" is not a provider`] });
  if (input.currencyIds?.length) {
    const found = await Currency.countDocuments({ _id: { $in: input.currencyIds } });
    if (found !== new Set(input.currencyIds).size) throw new ValidationError('Unknown currency', { currencyIds: ['One of the currencies does not exist'] });
  }
  const { provider, ...rest } = input;
  const set = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined).map(([k, v]) => [`rateFeed.${k}`, v]));
  const doc = await Company.findOneAndUpdate({}, { $set: { ...set, updatedBy: actorId } }, { new: true });
  if (!doc) throw new ValidationError('Set up the company first (Company details).');
  if (provider) await chooseProvider(provider, actorId);
  await audit({ entity: 'company', entityId: doc._id, action: 'update', summary: 'Exchange-rate feed settings changed', actorId });
  return feedStatus();
}

/** The time of day of `at` in the company's time zone, as "HH:MM". */
const companyTime = (at: Date, timeZone: string) => Fmt.clockTime(at, { ...Fmt.regional(), timeZone });

/** The company's time zone: its own, else its country's (Company → Regional settings). */
const zoneOf = async () => (await effectiveRegional()).timeZone;

/**
 * Whether the scheduled fetch should run now. The scheduler starts the job every hour; the job fetches once a
 * day, after the company's fetch time, and tries again each hour until a fetch that day succeeds. So the
 * fetch time set on the screen is the only one, and a failure is retried without anyone acting.
 */
export async function fetchIsDue(now = new Date()) {
  const settings = await feedSettings();
  if (settings.provider === 'manual') return { due: false, reason: 'The feed is off (manual rates)' };
  const zone = await zoneOf();
  if (companyTime(now, zone) < settings.fetchAt) return { due: false, reason: `Before today's fetch time (${settings.fetchAt})` };
  const today = companyDay(now, zone);
  if (await RateFeedRun.exists({ outcome: 'stored', effectiveDate: today })) return { due: false, reason: "Today's rates are already stored" };
  return { due: true, reason: 'Due' };
}

/**
 * Fetches today's rates and stores them. Never throws for a provider failure: the run is recorded as failed,
 * yesterday's rates stay in place, and the screen shows the reason.
 */
export async function fetchRates(options: { now?: Date; trigger?: 'schedule' | 'manual'; actorId?: string } = {}) {
  const now = options.now ?? new Date();
  const trigger = options.trigger ?? 'schedule';
  const c = await company();
  const settings = await feedSettings();
  const record = (run: Record<string, unknown>) => RateFeedRun.create({ at: now, provider: settings.provider, trigger, ...run });
  if (settings.provider === 'manual') return record({ outcome: 'off' });
  const connection = (await activeConnection('rates'))!;
  const opened = openConnection<'rates'>(connection);
  if (!opened) return record({ outcome: 'failed', error: `Unknown provider "${settings.provider}"` });
  const provider = opened.provider;
  try {
    for (const s of provider.secrets ?? []) if (s.required) contextFor(provider, connection as never).secret(s.key);
  } catch (err) {
    await recordError(connection._id, (err as Error).message);
    return record({ outcome: 'failed', error: (err as Error).message });
  }
  const base = c?.baseCurrencyId ? await Currency.findById(c.baseCurrencyId).select('code').lean() : null;
  if (!base) return record({ outcome: 'failed', error: 'The company has no base currency' });
  const wanted = await Currency.find(settings.currencyIds.length ? { _id: { $in: settings.currencyIds } } : { status: 'active' }).select('code').lean();
  const others = wanted.filter((x) => String(x._id) !== String(base._id));
  const effectiveDate = companyDay(now, await zoneOf());

  let answer;
  try {
    answer = await (opened.capability as RateSource).fetch({ base: String(base.code), codes: others.map((x) => String(x.code)), signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (err) {
    const error = (err as Error).name === 'TimeoutError' ? `${provider.label} did not answer within ${FETCH_TIMEOUT_MS / 1000} s` : (err as Error).message;
    await recordError(connection._id, error);
    logger.warn({ provider: provider.key, error }, 'Exchange-rate fetch failed; earlier rates stay in use');
    return record({ outcome: 'failed', effectiveDate, error });
  }

  let stored = 0;
  let keptManual = 0;
  const missing: string[] = [];
  const held: Array<{ code: string; rate: number; last: number; lastDate: Date }> = [];
  const { feedHoldPercent } = await moneySettings();
  for (const currency of others) {
    const perBase = answer.perBase[String(currency.code)];
    if (!perBase || !Number.isFinite(perBase) || perBase <= 0) { missing.push(String(currency.code)); continue; }
    // A rate typed in for this pair and day, in either direction, wins over the feed.
    const pair = { $or: [{ baseCurrencyId: currency._id, quoteCurrencyId: base._id }, { baseCurrencyId: base._id, quoteCurrencyId: currency._id }], effectiveDate };
    if (await ExchangeRate.exists({ ...pair, source: { $ne: 'feed' } })) { keptManual += 1; continue; }
    const rate = Number((1 / perBase).toPrecision(10));
    // A glitch in the feed (a rate ten times off) would become the day's rate everywhere: a rate that moved further
    // from the pair's last one than Money settings allow is held for Finance to check and type in (#247).
    if (feedHoldPercent > 0) {
      const before = await ExchangeRate.findOne({ ...pair, effectiveDate: { $lt: effectiveDate }, status: 'active' }).sort({ effectiveDate: -1 }).lean<{ baseCurrencyId: unknown; rate: number; effectiveDate: Date }>();
      if (before) {
        const last = String(before.baseCurrencyId) === String(currency._id) ? before.rate : 1 / before.rate;
        if (Math.abs(rate / last - 1) * 100 > feedHoldPercent) { held.push({ code: String(currency.code), rate, last, lastDate: before.effectiveDate }); continue; }
      }
    }
    const existing = await ExchangeRate.findOne({ ...pair, source: 'feed' });
    if (existing) {
      // The model keeps `version` itself (optimistic locking), so a concurrent edit is refused, not lost.
      existing.set({ rate, baseCurrencyId: currency._id, quoteCurrencyId: base._id });
      await existing.save();
      await audit({ entity: 'exchange-rates', entityId: existing._id, action: 'update', summary: `Rate feed (${provider.label})`, actorId: options.actorId });
    } else {
      const created = await ExchangeRate.create({ baseCurrencyId: currency._id, quoteCurrencyId: base._id, rate, effectiveDate, source: 'feed', notes: `${provider.label}, ${answer.asOf.toISOString()}` });
      await audit({ entity: 'exchange-rates', entityId: created._id, action: 'create', summary: `Rate feed (${provider.label})`, actorId: options.actorId });
    }
    stored += 1;
  }
  await recordUse(connection._id);
  logger.info({ provider: provider.key, stored, keptManual, missing, held: held.map((h) => h.code) }, 'Exchange rates fetched');
  if (held.length) await tellHeld(held, String(base.code), effectiveDate, feedHoldPercent, provider.label);
  return record({ outcome: 'stored', effectiveDate, stored, keptManual, missing, ...(held.length ? { held } : {}) });
}

const rateText = (n: number) => Number(n.toPrecision(6)).toString();

/** Tells Finance (the exchange-rates queue) which fed rates were held, once a day. */
async function tellHeld(held: Array<{ code: string; rate: number; last: number; lastDate: Date }>, baseCode: string, day: Date, percent: number, source: string) {
  const refId = `rate-feed-held-${day.toISOString().slice(0, 10)}`;
  if (await Message.exists({ refId, resolved: { $exists: false } })) return;
  const lines = held.map((h) => `1 ${h.code} = ${rateText(h.rate)} ${baseCode} (last ${rateText(h.last)} on ${Fmt.calendarDate(h.lastDate)})`);
  await post(queue('exchange-rates'), new Date(), {
    title: `${held.length === 1 ? `The ${held[0]!.code} rate was` : 'Some rates were'} not taken from ${source}`,
    text: `${lines.join('; ')}: more than ${percent}% from the last rate, so the earlier rate stays in use. If it is right, type it in under Exchange rates; Money settings say how far a fed rate may move.`,
    buttons: [{ label: 'Open exchange rates', nav: { view: 'masters', masterEntity: 'exchange-rates' } }],
    refId,
  });
}
