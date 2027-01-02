import { env } from '../../config/env.js';
import type { SharedKey } from './context.js';

/**
 * Whether the platform has the key a shared service needs (#394): Google's map, Google road routes and address
 * search, and its e-mail (Marichi Talks, else SMTP). The platform's page and each company's Connections screen (#396)
 * both read it, so they never disagree.
 */
export const platformHas = (key: SharedKey) =>
  Boolean(key === 'maps' ? env.GOOGLE_MAPS_BROWSER_KEY : key === 'routing' ? env.GOOGLE_ROUTING_KEY : (env.MARICHI_TALKS_EMAIL_KEY && env.MARICHI_TALKS_EMAIL_FROM) || env.SMTP_HOST);

/** The name before the address in "Name <address>", if any. */
const senderName = (from?: string) => from?.match(/^\s*"?([^"<]+?)"?\s*</)?.[1]?.trim() || undefined;

/** The platform's name, as its companies see it (#396): PLATFORM_NAME, else the name its e-mails are sent under. */
export const platformName = () =>
  env.PLATFORM_NAME ?? ((env.MARICHI_TALKS_EMAIL_KEY && senderName(env.MARICHI_TALKS_EMAIL_FROM)) || senderName(env.SMTP_FROM) || 'the platform');

/** The outside service behind each shared one, named for people. */
export const sharedService = (key: SharedKey) =>
  key === 'maps' ? 'Google Maps' : key === 'routing' ? 'Google' : env.MARICHI_TALKS_EMAIL_KEY && env.MARICHI_TALKS_EMAIL_FROM ? 'Marichi Talks' : 'An e-mail server';
