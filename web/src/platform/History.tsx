import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Empty, Segmented } from "../ui/kit";
import { call, showPath, showValue, when, type Change, type Company } from "./api";
import { PlatformTable } from "./Table";

/**
 * The history of a company's settings (multi-tenant): each change, who made it, from the company's own screens or
 * from the platform, and each setting from what to what. Newest first.
 */

interface Entry { at: string; who: string; side: "company" | "platform"; summary: string; changes: Change[] }

export function SettingsHistory({ c }: { c: Company }) {
  const [side, setSide] = useState<"all" | "company" | "platform">("all");
  const data = useQuery({ queryKey: ["tenant-history", c.id], queryFn: () => call<Entry[]>(`/tenants/${c.id}/history`) });
  const rows = (data.data ?? []).filter((e) => side === "all" || e.side === side);
  return (
    <div className="platform-page platform-wide">
      <p className="muted platform-lead">Every change to {c.name}'s settings, plan and access: who made it and when, and each setting from what to what.</p>
      <Segmented<"all" | "company" | "platform"> label="Changed from" choice value={side} onChange={setSide} options={[{ value: "all", label: "Everywhere" }, { value: "company", label: "By its people" }, { value: "platform", label: "From the platform" }]} />
      {data.error && <p className="signin-error" role="alert">{(data.error as Error).message}</p>}
      {data.isLoading ? <p className="muted">Loading…</p> : !rows.length ? <Empty title="No changes yet" /> : (
        <PlatformTable>
          <thead><tr><th>When</th><th>Who</th><th>From</th><th>What changed</th></tr></thead>
          <tbody>
            {rows.map((e, i) => (
              <tr key={i}>
                <td>{when(e.at)}</td>
                <td className="mono">{e.who}</td>
                <td>{e.side === "platform" ? "The platform" : "Its own screens"}</td>
                <td className="platform-changes">
                  {e.changes.length ? (
                    <ul>
                      {e.changes.slice(0, 12).map((ch, j) => (
                        <li key={j}><span className="platform-change-path">{showPath(ch.path)}</span>: {showValue(ch.from)} → <strong>{showValue(ch.to)}</strong></li>
                      ))}
                      {e.changes.length > 12 && <li className="muted">and {e.changes.length - 12} more</li>}
                    </ul>
                  ) : e.summary}
                </td>
              </tr>
            ))}
          </tbody>
        </PlatformTable>
      )}
    </div>
  );
}
