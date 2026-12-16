import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button, Field, Modal, SettingRow, SettingsSection } from "../ui/kit";
import { call, may, when, type Company, type Developer } from "./api";

/**
 * A company's connection secrets entered here (#375 §5): encrypted on the server with its own key, never shown
 * again, never in logs, exports, copies or the company file. Off, saying why, until the server has the key. A
 * value saved here comes before the server setting of the same name, which still works on its own.
 */

export interface SecretConnection { id: string; name: string; secrets: string[]; secretNames: Record<string, string>; secretsSet: Record<string, boolean>; secretLabels?: Record<string, string>; signingSecret?: { name: string; set: boolean } }
export interface SavedSecret { connectionId: string; key: string; name: string; setBy: string | null; setAt: string; usable: boolean }
export interface Vault { ready: boolean; message: string }

interface Slot { connection: SecretConnection; key: string; label: string; name: string; set: boolean; saved?: SavedSecret }

function slotsOf(connections: SecretConnection[], saved: SavedSecret[]): Slot[] {
  return connections.flatMap((connection) => {
    const find = (key: string) => saved.find((s) => s.connectionId === connection.id && s.key === key);
    const own = connection.secrets.map((key) => ({ connection, key, label: connection.secretLabels?.[key] ?? key, name: connection.secretNames[key] ?? "", set: Boolean(connection.secretsSet[key]), saved: find(key) }));
    const signing = connection.signingSecret ? [{ connection, key: "signingSecret", label: "Signing secret for its calls to us", name: connection.signingSecret.name, set: connection.signingSecret.set, saved: find("signingSecret") }] : [];
    return [...own, ...signing].filter((s) => s.name.startsWith("CONNECTION_"));
  });
}

function whereFrom(slot: Slot) {
  if (slot.saved && !slot.saved.usable) return "Saved here under an older key, so it can't be read: enter it again.";
  if (slot.saved) return `Saved here ${when(slot.saved.setAt)}${slot.saved.setBy ? ` by ${slot.saved.setBy}` : ""}.`;
  const name = <span className="platform-setting-name">{slot.name}</span>;
  if (slot.set) return <>From the server setting {name}.</>;
  return <>Not set: enter it here, or set {name} on the server.</>;
}

export function ConnectionSecrets({ c, dev, connections, saved, vault, queryKey }: { c: Company; dev: Developer; connections: SecretConnection[]; saved: SavedSecret[]; vault: Vault; queryKey: unknown[] }) {
  const qc = useQueryClient();
  const [editing, setEditing] = useState<Slot | null>(null);
  const [value, setValue] = useState("");
  const admin = may(dev, "admin");
  const done = () => { setEditing(null); setValue(""); void qc.invalidateQueries({ queryKey }); };
  const save = useMutation({ mutationFn: (slot: Slot) => call(`/tenants/${c.id}/connections/${slot.connection.id}/secrets/${slot.key}`, { method: "PUT", body: { secret: value } }), onSuccess: done });
  const remove = useMutation({ mutationFn: (slot: Slot) => call(`/tenants/${c.id}/connections/${slot.connection.id}/secrets/${slot.key}`, { method: "DELETE" }), onSuccess: done });
  const slots = slotsOf(connections, saved);
  if (!slots.length) return null;
  const close = () => { setEditing(null); setValue(""); save.reset(); };
  return (
    <div className="platform-secrets">
    <SettingsSection title="Connection secrets" description={vault.ready ? "Passwords and keys for its connections. Saved here, each is encrypted and never shown again; it comes before a server setting of the same name." : vault.message}>
      {remove.error && <p className="signin-error" role="alert">{(remove.error as Error).message}</p>}
      {slots.map((slot) => (
        <SettingRow key={`${slot.connection.id}-${slot.key}`} title={`${slot.connection.name}: ${slot.label}`} description={whereFrom(slot)}>
          <div className="platform-inline-control">
            {slot.saved && admin && <Button size="sm" tone="quiet" busy={remove.isPending && remove.variables === slot} onClick={() => remove.mutate(slot)}>Remove</Button>}
            <Button size="sm" disabled={!admin || !vault.ready} title={!vault.ready ? vault.message : !admin ? "Only a platform admin or owner can enter secrets" : undefined} onClick={() => setEditing(slot)}>{slot.saved ? "Replace" : "Enter"}</Button>
          </div>
        </SettingRow>
      ))}
      <Modal open={Boolean(editing)} title={editing ? `${editing.connection.name}: ${editing.label}` : ""} onClose={close}
        footer={<><Button onClick={close}>Cancel</Button><Button tone="primary" busy={save.isPending} disabled={!value} onClick={() => editing && save.mutate(editing)}>Save it encrypted</Button></>}>
        <Field label={editing?.label ?? "Secret"} hint="Pasted from the service. Once saved it is never shown again, here or anywhere; to change it, enter it again.">
          <input type="password" autoComplete="off" spellCheck={false} value={value} onChange={(e) => setValue(e.target.value)} autoFocus />
        </Field>
        {save.error && <p className="signin-error" role="alert">{(save.error as Error).message}</p>}
      </Modal>
    </SettingsSection>
    </div>
  );
}
