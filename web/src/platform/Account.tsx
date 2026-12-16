import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button, Field, Modal, SettingRow, SettingsSection } from "../ui/kit";
import { call, type Developer } from "./api";

/**
 * A developer's own account: the second step at sign-in (#375 §6). Optional for each developer: an authenticator
 * app's six-digit codes after the password, and ten recovery codes, each good once, for a lost phone.
 */

type Step = "password" | "key" | "codes";
type Flow = "on" | "off" | "codes" | null;

function RecoveryCodes({ codes }: { codes: string[] }) {
  const [copied, setCopied] = useState(false);
  return (
    <>
      <p>Keep these somewhere safe, away from your phone. Each one signs you in once if you lose the app. They are shown only now.</p>
      <ul className="platform-codes mono">{codes.map((c) => <li key={c}>{c}</li>)}</ul>
      <Button size="sm" onClick={() => { void navigator.clipboard?.writeText(codes.join("\n")).then(() => setCopied(true)); }}>{copied ? "Copied" : "Copy them"}</Button>
    </>
  );
}

export function YourAccount({ me }: { me: Developer }) {
  const qc = useQueryClient();
  const [flow, setFlow] = useState<Flow>(null);
  const [step, setStep] = useState<Step>("password");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [key, setKey] = useState<{ secret: string; uri: string } | null>(null);
  const [codes, setCodes] = useState<string[]>([]);
  const refresh = () => { void qc.invalidateQueries({ queryKey: ["platform-me"] }); void qc.invalidateQueries({ queryKey: ["developers"] }); };
  const close = () => { setFlow(null); setStep("password"); setPassword(""); setCode(""); setKey(null); setCodes([]); act.reset(); };

  const act = useMutation({
    mutationFn: async () => {
      if (flow === "on" && step === "password") {
        setKey(await call<{ secret: string; uri: string }>("/me/second-factor/start", { method: "POST", body: { password } }));
        setPassword("");
        setStep("key");
      } else if (flow === "on" && step === "key") {
        setCodes((await call<{ recoveryCodes: string[] }>("/me/second-factor/confirm", { method: "POST", body: { code } })).recoveryCodes);
        setStep("codes");
        refresh();
      } else if (flow === "codes") {
        setCodes((await call<{ recoveryCodes: string[] }>("/me/recovery-codes", { method: "POST", body: { code } })).recoveryCodes);
        setStep("codes");
        refresh();
      } else if (flow === "off") {
        await call("/me/second-factor/off", { method: "POST", body: { password, code } });
        refresh();
        close();
      }
    },
  });

  const showingCodes = step === "codes";
  const title = flow === "on" ? "Turn on a second step at sign-in" : flow === "off" ? "Turn off the second step" : "New recovery codes";
  const ready = flow === "on" ? (step === "password" ? Boolean(password) : Boolean(code)) : flow === "off" ? Boolean(password && code) : Boolean(code);
  const action = flow === "on" ? (step === "password" ? "Next" : "Turn it on") : flow === "off" ? "Turn it off" : "Make new codes";

  return (
    <SettingsSection title="Your account" description={`Signed in as ${me.email}.`}>
      <SettingRow title="Second step at sign-in"
        description={me.secondFactor ? `On: a code from your authenticator app after your password. ${me.recoveryCodesLeft ?? 0} recovery ${me.recoveryCodesLeft === 1 ? "code" : "codes"} left.` : "Off. Turned on, signing in asks for a six-digit code from an authenticator app on your phone after your password."}>
        <div className="platform-inline-control">
          {me.secondFactor ? (
            <>
              <Button size="sm" onClick={() => setFlow("codes")}>New recovery codes</Button>
              <Button size="sm" tone="quiet" onClick={() => setFlow("off")}>Turn off</Button>
            </>
          ) : <Button size="sm" onClick={() => setFlow("on")}>Turn on</Button>}
        </div>
      </SettingRow>
      <Modal open={flow !== null} title={showingCodes ? "Your recovery codes" : title} onClose={close} width={520}
        footer={showingCodes ? <Button tone="primary" onClick={close}>I have kept them</Button> : <><Button onClick={close}>Cancel</Button><Button tone="primary" busy={act.isPending} disabled={!ready} onClick={() => act.mutate()}>{action}</Button></>}>
        <form onSubmit={(e) => { e.preventDefault(); if (ready && !showingCodes) act.mutate(); }}>
          {showingCodes ? <RecoveryCodes codes={codes} /> : (
            <>
              {flow === "on" && step === "key" && key && (
                <>
                  <p>In your authenticator app, add an account and type this key (or <a href={key.uri}>open it in the app</a> on this device):</p>
                  <p className="platform-key mono">{key.secret.match(/.{1,4}/g)?.join(" ")}</p>
                </>
              )}
              {(flow === "off" || (flow === "on" && step === "password")) && (
                <Field label="Your password"><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" autoFocus /></Field>
              )}
              {(flow === "off" || flow === "codes" || (flow === "on" && step === "key")) && (
                <Field label={flow === "on" ? "The code the app shows now" : "A code from your app, or a recovery code"}>
                  <input value={code} onChange={(e) => setCode(e.target.value)} autoComplete="one-time-code" spellCheck={false} autoFocus={flow !== "off"} />
                </Field>
              )}
            </>
          )}
          {act.error && <p className="signin-error" role="alert">{(act.error as Error).message}</p>}
        </form>
      </Modal>
    </SettingsSection>
  );
}
