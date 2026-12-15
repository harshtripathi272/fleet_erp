import { logger } from '../../core/logger/index.js';
import { Migration } from '../connections/connection.model.js';
import { Consignment } from './models/cargo.model.js';
import { Activity } from './models/message.model.js';

const STEP = 'refused-loads-v1';

/**
 * A load refused at the pickup used to leave its consignment's "added" line on the trip's activity, though the
 * consignment itself was taken back. New ones no longer do; this rewords the old lines, once per company, so the
 * history says what happened. Only lines whose consignment isn't in the register change.
 */
export async function rewordRefusedLoads() {
  if (await Migration.exists({ _id: STEP })) return { changed: 0 };
  const lines = await Activity.find({ tripId: { $exists: true }, text: /^\S+ added: / }).select('text').lean() as unknown as Array<{ _id: unknown; text: string }>;
  const numberOf = (text: string) => text.slice(0, text.indexOf(' added: '));
  const kept = new Set((await Consignment.find({ number: { $in: [...new Set(lines.map((l) => numberOf(l.text)))] } }).select('number').lean()).map((c) => String(c.number)));
  let changed = 0;
  for (const line of lines) {
    const number = numberOf(line.text);
    if (kept.has(number)) continue;
    await Activity.updateOne({ _id: line._id }, { $set: { text: `${number} not loaded, the load was refused: ${line.text.slice(number.length + ' added: '.length)}` } });
    changed += 1;
  }
  await Migration.create({ _id: STEP, at: new Date(), note: `${changed} line${changed === 1 ? '' : 's'} reworded` });
  if (changed) logger.info({ changed }, 'Activity lines of refused loads reworded');
  return { changed };
}
