import { useMemo } from "react";
import { CompanyData } from "../companyData/CompanyData";
import type { Source, Upload } from "../companyData/source";
import { call, may, PlatformError, session, type Company, type Developer } from "./api";

/** A company's spreadsheets, loaded for it by the platform: past its plan limits and locks, and in both logs. */
function sourceFor(c: Company, dev: Developer): Source {
  const base = `/tenants/${c.id}/company-data`;
  const signed = (): Record<string, string> => (session ? { Authorization: `Bearer ${session.token}` } : {});
  const query = (q: Record<string, string | number | undefined> = {}) => { const s = new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])).toString(); return s && `?${s}`; };
  return {
    key: c.id,
    get: (path, q) => call(`${base}${path}${query(q)}`),
    write: async <T,>(path: string, method: "POST" | "PUT" | "DELETE", body?: unknown) => call<T>(`${base}${path}`, { method, body }),
    send: async (file, q, onProgress) => {
      onProgress(1);
      const res = await fetch(`/api/v1/platform${base}/uploads${query(q)}`, { method: "POST", headers: { ...signed(), "Content-Type": "application/octet-stream" }, body: file });
      const body = (await res.json().catch(() => ({}))) as { data?: Upload; error?: { message?: string } };
      if (!res.ok) throw new PlatformError(body.error?.message ?? "The upload didn't go through. Try again.", res.status);
      return body.data!;
    },
    fetch: (path) => fetch(`/api/v1/platform${base}${path}`, { headers: signed() }),
    may: { send: may(dev, "support"), load: may(dev, "admin"), takeOut: may(dev, "admin") },
  };
}

export function PlatformCompanyData({ c, dev }: { c: Company; dev: Developer }) {
  const source = useMemo(() => sourceFor(c, dev), [c, dev]);
  return (
    <>
      <p className="platform-text">Load {c.name}'s customers, trucks, drivers, routes and contracts for it, or take them out to correct. Its plan limits don't apply to what you load here. Every load is in the company's audit log and the platform's.</p>
      <CompanyData source={source} heading={false} />
    </>
  );
}
