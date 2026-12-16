import { toSettle } from "../domain/helpers";
import type { Action, AppData } from "../domain/types";

/**
 * What waits on this person at the Finance desk: the approvals the company's policy gives them, what they may pay,
 * receipts and expenses to decide, shortages to charge or waive (on any trip, with one load or several, #285) and
 * drivers to settle. The desk's tab counts exactly these, so the number beside it is what the page shows (#214).
 */
export function financeWork(data: AppData, may: (action: Action["type"]) => boolean) {
  const toApprove = data.requests.filter((r) => (r.status === "pending" || r.status === "owner") && r.mayDecide);
  const toPay = may("request.issue") ? data.requests.filter((r) => r.status === "approved") : [];
  const receipts = may("expense.record") ? data.docs.filter((d) => d.status === "new" && (d.kind === "expense" || d.kind === "fuel")) : [];
  const expenses = data.expenses.filter((e) => e.status === "pending" && e.mayDecide);
  const shortages = (data.shortages ?? data.consignments).filter((c) => c.shortage?.status === "pending" && (may("shortage.decide") || c.shortage.mayWaive));
  const settle = may("settlement.post")
    ? data.drivers.map((d) => ({ driver: d, trips: data.trips.filter((t) => t.driverId === d.id && toSettle(t)) })).filter((x) => x.trips.length)
    : [];
  const count = toApprove.length + toPay.length + receipts.length + expenses.length + shortages.length + settle.length;
  return { toApprove, toPay, receipts, expenses, shortages, settle, count };
}
