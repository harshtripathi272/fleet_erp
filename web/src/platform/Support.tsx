import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Empty, Field, Modal, Segmented, SettingsSection, Status } from "../ui/kit";
import { call, may, openCompany, when, type Company, type Developer } from "./api";
import { PlatformTable } from "./Table";

/**
 * Support access to a company (multi-tenant): opening it as one of its people, with a reason that goes in the
 * company's own log and the platform's. Read-only is the usual way; changes allowed need a platform admin. The
 * company's tab shows a bar while it lasts, the server refuses every change in a read-only one, and it ends after
 * two hours or when someone ends it here.
 */

interface Opened { company: string; accessToken: string; refreshToken: string; readOnly: boolean; expiresAt: string }
interface Access { id: string; developerEmail: string; userEmail: string; reason: string; readOnly: boolean; startedAt: string; expiresAt: string; endedAt: string | null; endedBy: string | null; open: boolean }

/** The question before opening: why, and whether changes are allowed. */
export function OpenSupport({ c, dev, person, onClose, onOpened }: { c: Company; dev: Developer; person?: { id: string; email: string }; onClose: () => void; onOpened: (text: string) => void }) {
  const qc = useQueryClient();
  const [reason, setReason] = useState("");
  const [mode, setMode] = useState<"look" | "change">("look");
  const open = useMutation({
    mutationFn: () => call<Opened>(person ? `/tenants/${c.id}/users/${person.id}/open` : `/tenants/${c.id}/support-session`, { method: "POST", body: { reason: reason.trim(), readOnly: mode === "look" } }),
    onSuccess: (r) => {
      openCompany(r);
      void qc.invalidateQueries({ queryKey: ["tenant-support", c.id] });
      onOpened(`Opened ${c.name} in a new tab as ${person?.email ?? "its Owner"}, ${r.readOnly ? "read-only" : "with changes allowed"}, until ${when(r.expiresAt)}. Its log records it with your reason.`);
      onClose();
    },
  });
  const admin = may(dev, "admin");
  return (
    <Modal open title={`Open ${c.name} as ${person?.email ?? "its Owner"}`} onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button tone="primary" busy={open.isPending} disabled={reason.trim().length < 5} onClick={() => open.mutate()}>{mode === "look" ? "Open to look" : "Open with changes allowed"}</Button></>}>
      <Field label="Why" hint="A few words, such as the person's question. It goes in the company's own log and the platform's.">
        <textarea rows={2} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} autoFocus />
      </Field>
      <div className="field">
        <span className="field-label">Access</span>
        <Segmented<"look" | "change"> label="Access" choice value={mode} onChange={setMode} options={[{ value: "look", label: "Read-only" }, { value: "change", label: "Changes allowed" }]} />
        <span className="field-hint">
          {mode === "look" ? "You see every screen as they do. The server refuses any change made with this sign-in."
            : admin ? "Everything you do is saved as this person, and their screens say platform support is signed in." : "Only a platform admin or owner can open a company with changes allowed."}
        </span>
      </div>
      <p className="muted">It lasts two hours, then signs itself out. A bar on every screen says it's a support sign-in.</p>
      {open.error && <p className="signin-error" role="alert">{(open.error as Error).message}</p>}
    </Modal>
  );
}

/** Who opened the company for support, as whom, why, and which are still open. */
export function SupportAccessList({ c, dev }: { c: Company; dev: Developer }) {
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ["tenant-support", c.id], queryFn: () => call<Access[]>(`/tenants/${c.id}/support`) });
  const end = useMutation({ mutationFn: (id: string) => call(`/tenants/${c.id}/support/${id}/end`, { method: "POST" }), onSuccess: () => qc.invalidateQueries({ queryKey: ["tenant-support", c.id] }) });
  const [all, setAll] = useState(false);
  const rows = list.data ?? [];
  // Open ones always show; closed ones only the latest few unless asked.
  const shown = all ? rows : rows.filter((a, i) => a.open || i < 5);
  return (
    <SettingsSection title="Support access" description="Each time a developer opened the company as one of its people: who, as whom, why, and until when. Ending one signs that tab out at once.">
      {list.error && <p className="signin-error" role="alert">{(list.error as Error).message}</p>}
      {end.error && <p className="signin-error" role="alert">{(end.error as Error).message}</p>}
      {list.isLoading ? <p className="muted">Loading…</p> : !rows.length ? <Empty title="Nobody has opened it for support" /> : (
        <PlatformTable>
          <thead><tr><th>Opened</th><th>By</th><th>As</th><th>Access</th><th>Why</th><th>State</th><th /></tr></thead>
          <tbody>
            {shown.map((a) => (
              <tr key={a.id}>
                <td>{when(a.startedAt)}</td>
                <td className="mono">{a.developerEmail}</td>
                <td className="mono">{a.userEmail}</td>
                <td>{a.readOnly ? "Read-only" : "Changes allowed"}</td>
                <td className="platform-cut" title={a.reason}>{a.reason}</td>
                <td>{a.open ? <Status tone="wait">Open until {new Date(a.expiresAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}</Status> : a.endedAt ? `Ended${a.endedBy ? ` by ${a.endedBy}` : ""}` : "Ran out"}</td>
                <td className="right">{a.open && may(dev, "support") && <Button size="sm" busy={end.isPending && end.variables === a.id} onClick={() => end.mutate(a.id)}>End now</Button>}</td>
              </tr>
            ))}
          </tbody>
        </PlatformTable>
      )}
      {shown.length < rows.length && <Button tone="quiet" size="sm" onClick={() => setAll(true)}>Show all {rows.length}</Button>}
    </SettingsSection>
  );
}
