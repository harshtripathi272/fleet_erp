import { z } from 'zod';
import { registerProvider } from '../registry.js';
import type { Position } from '../types.js';
import { basicAuth, callJson } from './http.js';

/*
 * GPS trackers: where each truck is. A tracker service either pushes positions to the connection's signed
 * webhook (`inbound`) or is asked for them (`positions`). #60 matches devices to trucks and trips.
 */

registerProvider({
  kind: 'gps', key: 'simulated', label: 'Simulated', simulated: true,
  description: 'No trackers: positions come from the drive simulator on each trip, marked Simulated.',
  fields: z.strictObject({}),
  test: async () => ({ ok: true, message: 'The drive simulator moves trucks along their routes.' }),
  open: () => ({ positions: async () => [] }),
});

/** Reads a dotted path such as "position.lat" from a JSON object. */
const pick = (value: unknown, path: string): unknown => path.split('.').reduce<unknown>((v, k) => (v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined), value);

const mappingFields = z.strictObject({
  listPath: z.string().trim().max(100).optional(),
  deviceField: z.string().trim().min(1).max(100).default('deviceId'),
  latField: z.string().trim().min(1).max(100).default('lat'),
  lngField: z.string().trim().min(1).max(100).default('lng'),
  timeField: z.string().trim().min(1).max(100).default('time'),
  speedField: z.string().trim().max(100).optional(),
  headingField: z.string().trim().max(100).optional(),
});
type Mapping = z.infer<typeof mappingFields>;

/** A number a tracker sent, or NaN when it sent nothing: null, an empty string or a missing field is not 0 (#340). */
const reading = (value: unknown) => (value === null || value === undefined || (typeof value === 'string' && !value.trim()) || typeof value === 'boolean' ? NaN : Number(value));

/** A fix's time: an ISO date, or seconds or milliseconds since 1970. Invalid when it can't be read. */
const timeOf = (value: unknown) => (typeof value === 'number' ? new Date(value < 1e12 ? value * 1000 : value) : new Date(typeof value === 'string' ? value : ''));

/** How far ahead of the server's clock a fix may be (a tracker's clock drifts); further is a broken clock. */
const FUTURE_SLACK_MS = 10 * 60_000;

/**
 * A position, or null when it isn't one: no device, no fix (missing or blank lat/lng, or 0,0, which trackers send
 * before they have a fix and which would put the truck in the sea off West Africa), or a time that can't be read
 * or is in the future (#340, #341). Speed and heading are left out when not sent, never 0.
 */
export function fixOf(raw: { deviceId: unknown; lat: unknown; lng: unknown; at: unknown; speedKmh?: unknown; heading?: unknown }, now = Date.now()): Position | null {
  const lat = reading(raw.lat);
  const lng = reading(raw.lng);
  const at = raw.at instanceof Date ? raw.at : timeOf(raw.at);
  if (raw.deviceId === undefined || raw.deviceId === null || String(raw.deviceId).trim() === '') return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return null;
  if (Number.isNaN(at.getTime()) || at.getTime() > now + FUTURE_SLACK_MS) return null;
  const speed = reading(raw.speedKmh);
  const heading = reading(raw.heading);
  return { deviceId: String(raw.deviceId), lat, lng, at, ...(Number.isFinite(speed) && speed >= 0 ? { speedKmh: speed } : {}), ...(Number.isFinite(heading) ? { heading } : {}) };
}

/**
 * Per device, the newest fix only, oldest devices first: a tracker replaying what it buffered during a signal gap
 * sends older fixes after newer ones, and an older one must not stand for where the truck is now (#341).
 */
export function newestPerDevice(positions: Position[]): Position[] {
  const newest = new Map<string, Position>();
  for (const p of positions) {
    const known = newest.get(p.deviceId);
    if (!known || p.at.getTime() > known.at.getTime()) newest.set(p.deviceId, p);
  }
  return [...newest.values()];
}

/** Positions from any JSON a tracker service sends, read with the connection's field mapping. */
export function readPositions(body: unknown, mapping: Partial<Mapping>): Position[] {
  const m = mappingFields.parse(mapping);
  const listed = m.listPath ? pick(body, m.listPath) : body;
  const items = Array.isArray(listed) ? listed : [listed];
  const out: Position[] = [];
  for (const item of items) {
    const fix = fixOf({
      deviceId: pick(item, m.deviceField), lat: pick(item, m.latField), lng: pick(item, m.lngField), at: pick(item, m.timeField),
      speedKmh: m.speedField ? pick(item, m.speedField) : undefined, heading: m.headingField ? pick(item, m.headingField) : undefined,
    });
    if (fix) out.push(fix);
  }
  return newestPerDevice(out);
}

/**
 * Said on the connection until positions are put to use: they are received and checked, but not yet matched to
 * trucks or trips (#275), so no one takes a passing test for live tracking.
 */
const NOT_USED_YET = 'Positions are checked when they arrive, but are not yet matched to trucks or used on trips.';

registerProvider({
  kind: 'gps', key: 'webhook', label: 'Any tracker service (webhook)',
  description: "For a tracker service that can send each position as JSON to a web address. Map its field names below; the call must be signed with this connection's signing secret.",
  fields: mappingFields,
  labels: { listPath: 'List of positions at', deviceField: 'Device ID field', latField: 'Latitude field', lngField: 'Longitude field', timeField: 'Time field', speedField: 'Speed field (km/h)', headingField: 'Heading field' },
  hints: { listPath: 'Empty when each call carries one position; e.g. "positions" when it carries a list', timeField: 'An ISO date, or seconds or milliseconds since 1970', deviceField: 'Dots reach inside objects, e.g. "device.imei"' },
  test: async () => ({ ok: true, message: `Waiting for signed calls to the web address above. ${NOT_USED_YET}` }),
  open: () => ({ positions: async () => [] }),
  async inbound(ctx, body) {
    const positions = readPositions(body, ctx.settings as Partial<Mapping>);
    return { accepted: positions.length, positions, note: positions.length ? NOT_USED_YET : 'No position could be read with the field mapping' };
  },
});

/** Traccar: open-source tracking server that speaks to most tracker brands. Asked for positions. */
registerProvider({
  kind: 'gps', key: 'traccar', label: 'Traccar',
  description: 'A Traccar server, your own or hosted. Positions are fetched from it.',
  fields: z.strictObject({ baseUrl: z.url().refine((u) => /^https?:\/\//.test(u), 'An http or https address'), user: z.string().trim().min(1).max(200) }),
  labels: { baseUrl: 'Server address', user: 'User name' },
  hints: { baseUrl: 'e.g. https://traccar.company.com', user: 'A Traccar user who can see every device' },
  secrets: [{ key: 'password', label: 'Password', required: true }],
  async test(ctx) {
    const devices = await callJson<unknown[]>('Traccar', `${url(ctx.settings)}/api/devices`, { headers: auth(ctx) });
    return { ok: true, message: `Signed in. ${devices.length} device${devices.length === 1 ? '' : 's'} visible. ${NOT_USED_YET}` };
  },
  open: (ctx) => ({
    async positions(signal) {
      const list = await callJson<Array<{ deviceId: number; latitude: number; longitude: number; fixTime: string; speed?: number; course?: number }>>('Traccar', `${url(ctx.settings)}/api/positions`, { headers: auth(ctx), signal });
      // Traccar gives speed in knots. Its positions go through the same checks as a webhook's (#341).
      const fixes = (Array.isArray(list) ? list : []).map((p) => fixOf({
        deviceId: p.deviceId, lat: p.latitude, lng: p.longitude, at: p.fixTime,
        speedKmh: typeof p.speed === 'number' ? Math.round(p.speed * 1.852) : undefined, heading: p.course,
      }));
      return newestPerDevice(fixes.filter((f): f is Position => f !== null));
    },
  }),
});

const url = (s: Record<string, unknown>) => String(s.baseUrl).replace(/\/$/, '');
const auth = (ctx: { settings: Record<string, unknown>; secret(k: string): string | undefined }) => ({ authorization: basicAuth(String(ctx.settings.user), ctx.secret('password')!) });
