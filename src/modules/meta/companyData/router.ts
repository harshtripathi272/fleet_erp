import express, { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { ForbiddenError, ValidationError } from '../../../core/errors/index.js';
import { MAX_FILE_MB } from '../../../core/export/readWorkbook.js';
import { ApiResponse } from '../../../core/response/index.js';
import { validate } from '../../../middleware/validate.js';
import * as CompanyData from './service.js';
import type { Who } from './service.js';

/**
 * The same handlers for a company's own people (/meta/company-data) and for the platform (/platform/tenants/:id/company-data).
 * `as` says who is asking and runs the work inside the right company.
 */
export interface Caller { who: Who; run: <T>(fn: () => Promise<T>) => Promise<T>; done?: (summary: string) => Promise<unknown> }

const master = z.string().regex(/^[a-z][a-z0-9-]{1,39}$/);
const id = z.object({ uploadId: z.string().regex(/^[0-9a-f]{24}$/, 'Not an id') });
const matchBody = z.strictObject({
  sheets: z.array(z.strictObject({
    name: z.string().min(1).max(300), master: master.optional(), skip: z.boolean().optional(), headerRow: z.number().int().min(1).max(100_000).optional(),
    columns: z.array(z.strictObject({ index: z.number().int().min(0).max(20_000), path: z.string().max(160) })).max(1000).optional(),
    fixed: z.record(z.string().max(160), z.string().max(300)).optional(),
  })).min(1).max(60),
});
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const send = (res: Response, file: { name: string; body: Buffer }, type = XLSX) => { res.setHeader('Content-Type', type); res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`); res.send(file.body); };
const oneId = (req: Request) => String(req.params.uploadId);

export function companyDataRouter(as: (req: Request) => Promise<Caller>): Router {
  const router = Router({ mergeParams: true });
  const handle = (fn: (req: Request, res: Response, caller: Caller) => Promise<unknown>) => async (req: Request, res: Response) => { const caller = await as(req); await caller.run(() => fn(req, res, caller)); };

  router.get('/', handle(async (_req, res, { who }) => ApiResponse.success(res, { ...(await CompanyData.info(who)), uploads: await CompanyData.history(who) })));
  router.get('/workbook', validate({ query: z.object({ filled: z.enum(['true', 'false']).optional(), masters: z.string().regex(/^[a-z0-9,-]{0,2000}$/).optional() }) }), handle(async (req, res, { who, done }) => {
    const q = req.query as { filled?: string; masters?: string };
    if (q.filled === 'true') await done?.('Downloaded the company data workbook');
    send(res, await CompanyData.makeWorkbook(who, { filled: q.filled === 'true', masters: q.masters?.split(',').filter(Boolean) }));
  }));

  // The file itself is the body, so nothing has to pack or unpack it.
  const tooLarge: express.ErrorRequestHandler = (err, _req, _res, next) => next((err as { type?: string }).type === 'entity.too.large' ? new ValidationError(`The file is larger than ${MAX_FILE_MB} MB. Remove pictures and sheets that aren't needed, or split it in two.`) : err);
  router.post('/uploads', validate({ query: z.object({ name: z.string().max(400).optional(), master: master.optional() }) }), express.raw({ type: () => true, limit: `${MAX_FILE_MB}mb` }), tooLarge, handle(async (req, res, { who }) => {
    const q = req.query as { name?: string; master?: string };
    ApiResponse.created(res, await CompanyData.upload(who, q.name, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), q.master));
  }));
  router.get('/uploads/:uploadId', validate({ params: id.loose() }), handle(async (req, res, { who }) => ApiResponse.success(res, await CompanyData.describe(who, oneId(req)))));
  router.get('/uploads/:uploadId/rows', validate({ params: id.loose(), query: z.object({
    sheet: z.string().max(300).optional(), status: z.enum(['new', 'change', 'same', 'problem', 'failed']).optional(), page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(200).default(50),
  }) }), handle(async (req, res, { who }) => ApiResponse.success(res, await CompanyData.rows(who, oneId(req), req.query as never))));
  router.get('/uploads/:uploadId/file', validate({ params: id.loose() }), handle(async (req, res, { who }) => send(res, await CompanyData.original(who, oneId(req)), 'application/octet-stream')));
  router.get('/uploads/:uploadId/problems', validate({ params: id.loose() }), handle(async (req, res, { who }) => send(res, await CompanyData.toFix(who, oneId(req)))));
  router.put('/uploads/:uploadId/matching', validate({ params: id.loose(), body: matchBody }), handle(async (req, res, { who }) => ApiResponse.success(res, await CompanyData.match(who, oneId(req), req.body.sheets))));
  router.post('/uploads/:uploadId/load', validate({ params: id.loose(), body: z.strictObject({ update: z.boolean().default(false) }) }), handle(async (req, res, { who, done }) => {
    const result = await CompanyData.load(who, oneId(req), { update: req.body.update });
    await done?.(`Loaded ${result.name}`);
    ApiResponse.success(res, result);
  }));
  router.post('/uploads/:uploadId/undo', validate({ params: id.loose() }), handle(async (req, res, { who, done }) => {
    const result = await CompanyData.undo(who, oneId(req));
    await done?.(`Took back ${result.name}`);
    ApiResponse.success(res, result);
  }));
  router.delete('/uploads/:uploadId', validate({ params: id.loose() }), handle(async (req, res, { who }) => { await CompanyData.discard(who, oneId(req)); ApiResponse.noContent(res); }));
  return router;
}

/** A company's own people: what their role may add, change and delete. */
export default companyDataRouter(async (req) => {
  const auth = req.auth;
  // Uploads show every row of a file, so they are for people who may add records of at least one kind.
  if (!auth || auth.driverId) throw new ForbiddenError('Your role does not allow loading company data');
  return { who: { userId: auth.userId, name: auth.name, requestId: req.requestId, can: (m, a) => auth.can(m, a) }, run: (fn) => fn() };
});
