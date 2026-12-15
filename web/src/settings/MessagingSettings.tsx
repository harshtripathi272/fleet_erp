import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, request } from "../api/client";
import { can } from "../api/session";
import { useApp } from "../store";
import { Button, Drawer, Empty, Status } from "../ui/kit";
import { stamp } from "../ui/format";
import "./settings.css";

/**
 * How this company's messages go out (#19): where each channel sends now, and the outbox of everything
 * sent or simulated. The connections themselves (SMTP, an SMS provider, WhatsApp) are set up and tested
 * in Masters → Connections (#59), with every other outside service.
 */

type Channel = "email" | "sms" | "whatsapp";
const CHANNEL_LABEL: Record<Channel, string> = { email: "E-mail", sms: "SMS", whatsapp: "WhatsApp" };

interface ChannelState {
  channel: Channel;
  label: string;
  via: "connection" | "server-settings" | "simulated";
  connectionName?: string;
  simulated?: string;
  provider?: string;
  providers: { key: string; label: string; simulated: boolean }[];
}

interface Outbound {
  id: string;
  event: string;
  /** The event as people say it ("A driver is settled"), never the key. */
  eventLabel?: string;
  channel: Channel;
  channelLabel: string;
  to?: string;
  toName?: string;
  subject?: string;
  body: string;
  status: "queued" | "sending" | "sent" | "failed" | "simulated" | "skipped";
  note?: string;
  attempts: number;
  nextAttemptAt?: string;
  sentAt?: string;
  attachments?: string[];
  providerRef?: string;
  resentFromId?: string;
  resendable: boolean;
  at: string;
  /** Only in one message's own read: what made it. */
  templateName?: string;
  ruleName?: string;
}

const STATUS_TONE: Record<Outbound["status"], "ok" | "wait" | "bad" | "info" | "mute"> = {
  sent: "ok", queued: "wait", sending: "wait", failed: "bad", simulated: "info", skipped: "mute",
};
const STATUS_LABEL: Record<Outbound["status"], string> = {
  sent: "Sent", queued: "Waiting", sending: "Sending", failed: "Failed", simulated: "Simulated", skipped: "Not sent",
};

export default function MessagingSettings({ onOpenConnections }: { onOpenConnections?: () => void }) {
  const { me } = useApp();
  const writable = can(me, "connections", "update");

  const channels = useQuery({ queryKey: ["message-channels"], queryFn: () => api<ChannelState[]>("/message-channels") });

  return (
    <div className="desk messaging-settings">
      <header className="masters-head">
        <div className="masters-title">
          <h2>Sending messages</h2>
          <p>How e-mail, SMS and WhatsApp go out, and everything sent.</p>
        </div>
        {onOpenConnections && <Button onClick={onOpenConnections}>Set up connections</Button>}
      </header>

      <section className="card">
        <div className="card-head"><h3>Channels</h3></div>
        <div className="card-body">
          {channels.isError && <p className="connection-error">The channels could not be loaded: {(channels.error as Error).message}</p>}
          {channels.isLoading ? <p className="muted">Loading…</p> : (
            <ul className="channel-list">
              {(channels.data ?? []).map((c) => (
                <li key={c.channel}>
                  <span className="channel-name">{c.label}</span>
                  <span className="channel-via">
                    {c.via === "connection" && <Status tone="ok">{c.connectionName}</Status>}
                    {c.via === "connection" && c.provider && <span className="channel-why">{c.provider}</span>}
                    {c.via === "server-settings" && <Status tone="ok">The server's e-mail settings</Status>}
                    {c.via === "simulated" && <><Status tone="info">Simulated</Status> <span className="channel-why">{c.simulated}</span></>}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      <Outbox writable={writable} />
    </div>
  );
}

function useRefresh() {
  const client = useQueryClient();
  return () => {
    void client.invalidateQueries({ queryKey: ["connections"] });
    void client.invalidateQueries({ queryKey: ["message-channels"] });
    void client.invalidateQueries({ queryKey: ["message-outbox"] });
  };
}

function Outbox({ writable }: { writable: boolean }) {
  const { toast } = useApp();
  const refresh = useRefresh();
  const [channel, setChannel] = useState("");
  const [status, setStatus] = useState("");
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<Outbound | null>(null);
  const list = useQuery({
    queryKey: ["message-outbox", channel, status, page],
    queryFn: () => request<Outbound[]>("/message-outbox", { query: { channel, status, page, limit: 25 } }),
  });
  const resend = useMutation({
    mutationFn: (id: string) => api<Outbound>(`/message-outbox/${id}/resend`, { method: "POST" }),
    onSuccess: (m) => { toast(m.status === "sent" ? "Sent again" : `${STATUS_LABEL[m.status]}: ${m.note ?? ""}`, m.status === "failed" ? "error" : "ok"); refresh(); },
    onError: (e: Error) => toast(e.message, "error"),
  });
  const meta = list.data?.meta;

  return (
    <section className="card">
      <div className="card-head">
        <h3>Outbox</h3>
        <div className="outbox-filters">
          <select className="input" value={channel} onChange={(e) => { setChannel(e.target.value); setPage(1); }} aria-label="Channel">
            <option value="">Every channel</option>
            {(Object.keys(CHANNEL_LABEL) as Channel[]).map((c) => <option key={c} value={c}>{CHANNEL_LABEL[c]}</option>)}
          </select>
          <select className="input" value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }} aria-label="Status">
            <option value="">Every status</option>
            {(Object.keys(STATUS_LABEL) as Outbound["status"][]).map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
          </select>
        </div>
      </div>
      <div className="card-body">
        {list.isLoading && <p className="muted">Loading…</p>}
        {list.isError && <p className="connection-error">The outbox could not be loaded: {(list.error as Error).message}</p>}
        {list.data && !list.data.data.length && <Empty title={channel || status ? "No messages match" : "Nothing sent yet"} />}
        {list.data && list.data.data.length > 0 && (
          // One row per message: what it said and to whom on the left, whether it went and "Send again" on the
          // right, so the two things people come here for are in view at every width (#365).
          <ul className="outbox-list">
            {list.data.data.map((m) => (
              <li key={m.id} className="outbox-row">
                <div className="outbox-main">
                  <button type="button" className="link-btn outbox-subject" onClick={() => setOpen(m)}>{m.subject ?? m.body}</button>
                  <div className="outbox-meta">
                    <span>{m.eventLabel ?? m.event}</span>
                    <span>{m.channelLabel} to {m.toName ?? m.to ?? "nobody"}{m.to && m.toName ? <span className="outbox-to"> {m.to}</span> : null}</span>
                    <span className="outbox-to">{stamp(m.at)}</span>
                  </div>
                  {/* A failed or skipped message says why on its row; the reason a message was simulated is the same for every row, so it is in Channels above and in the message itself. */}
                  {m.note && (m.status === "failed" || m.status === "skipped" || m.status === "queued") && <div className={m.status === "queued" ? "outbox-note wait" : "outbox-note"}>{m.note}</div>}
                </div>
                <div className="outbox-side">
                  <Status tone={STATUS_TONE[m.status]}>{STATUS_LABEL[m.status]}</Status>
                  {m.status === "queued" && m.nextAttemptAt && <span className="muted outbox-to">Next try {stamp(m.nextAttemptAt)}</span>}
                  {writable && m.resendable && <Button size="sm" busy={resend.isPending && resend.variables === m.id} onClick={() => resend.mutate(m.id)}>Send again</Button>}
                </div>
              </li>
            ))}
          </ul>
        )}
        {meta && meta.totalPages > 1 && (
          <div className="outbox-pages">
            <Button size="sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>Newer</Button>
            <span className="muted">Page {meta.page} of {meta.totalPages}</span>
            <Button size="sm" disabled={!meta.hasNextPage} onClick={() => setPage((p) => p + 1)}>Older</Button>
          </div>
        )}
      </div>
      {open && <OutboxMessage summary={open} writable={writable} onClose={() => setOpen(null)} onResend={(id) => resend.mutate(id)} resending={resend.isPending} />}
    </section>
  );
}

/** One message in full (#366): when it was made and sent, what made it, what went with it, and why it did not go. */
function OutboxMessage({ summary, writable, onClose, onResend, resending }: { summary: Outbound; writable: boolean; onClose: () => void; onResend: (id: string) => void; resending: boolean }) {
  const full = useQuery({ queryKey: ["message-outbox", "one", summary.id], queryFn: () => api<Outbound>(`/message-outbox/${summary.id}`) });
  const m = full.data ?? summary;
  return (
    <Drawer
      open
      title={m.subject ?? `${m.channelLabel} message`}
      onClose={onClose}
      footer={writable && m.resendable ? <Button busy={resending} onClick={() => onResend(m.id)}>Send again</Button> : undefined}
    >
      <dl className="connection-facts">
        <dt>Status</dt>
        <dd><Status tone={STATUS_TONE[m.status]}>{STATUS_LABEL[m.status]}</Status></dd>
        {m.note && <><dt>{m.status === "sent" || m.status === "simulated" ? "Note" : "Why"}</dt><dd className={m.status === "failed" || m.status === "skipped" ? "connection-error" : undefined}>{m.note}</dd></>}
        <dt>To</dt><dd>{m.toName}{m.to ? <> <span className="mono-wrap">{m.to}</span></> : null}</dd>
        <dt>Channel</dt><dd>{m.channelLabel}</dd>
        <dt>Event</dt><dd>{m.eventLabel ?? m.event}</dd>
        {m.templateName && <><dt>Template</dt><dd>{m.templateName}</dd></>}
        {m.ruleName && <><dt>Rule</dt><dd>{m.ruleName}</dd></>}
        <dt>Made</dt><dd>{stamp(m.at)}</dd>
        {m.sentAt && <><dt>Sent</dt><dd>{stamp(m.sentAt)}</dd></>}
        {m.status === "queued" && m.nextAttemptAt && <><dt>Next try</dt><dd>{stamp(m.nextAttemptAt)}</dd></>}
        <dt>Attempts</dt><dd>{m.attempts}</dd>
        {(m.attachments?.length ?? 0) > 0 && <><dt>Attachments</dt><dd>{m.attachments!.join(", ")}</dd></>}
        {m.resentFromId && <><dt>Sent again from</dt><dd>An earlier message</dd></>}
      </dl>
      <pre className="outbox-body">{m.body}</pre>
    </Drawer>
  );
}
