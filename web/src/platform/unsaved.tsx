import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Button, Modal } from "../ui/kit";

/**
 * Changes that aren't saved, kept from being lost (platform dashboard). A form says it has some with
 * `useUnsaved(dirty, what)`; anything that leaves it (another tab, another company, signing out) goes through
 * `leave(go)`, which asks first. Closing or reloading the browser tab asks too.
 */

interface Guard { leave: (go: () => void) => void; mark: (id: number, what: string | null) => void }
const GuardContext = createContext<Guard>({ leave: (go) => go(), mark: () => undefined });

export function UnsavedGuard({ children }: { children: ReactNode }) {
  const forms = useRef(new Map<number, string>());
  const [asking, setAsking] = useState<{ go: () => void; what: string } | null>(null);
  const mark = useCallback((id: number, what: string | null) => { if (what) forms.current.set(id, what); else forms.current.delete(id); }, []);
  const leave = useCallback((go: () => void) => {
    const what = [...forms.current.values()][0];
    if (!what) go();
    else setAsking({ go, what });
  }, []);
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (forms.current.size) { e.preventDefault(); e.returnValue = ""; } };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, []);
  return (
    <GuardContext.Provider value={{ leave, mark }}>
      {children}
      <Modal open={Boolean(asking)} title="Leave without saving?" onClose={() => setAsking(null)}
        footer={<><Button onClick={() => setAsking(null)}>Stay</Button><Button tone="danger" onClick={() => { const go = asking?.go; forms.current.clear(); setAsking(null); go?.(); }}>Discard and leave</Button></>}>
        <p>{asking?.what} If you leave, they are lost.</p>
      </Modal>
    </GuardContext.Provider>
  );
}

let next = 0;
/** Tells the guard this form has changes that aren't saved; `what` says which, in a sentence. */
export function useUnsaved(dirty: boolean, what: string) {
  const { mark } = useContext(GuardContext);
  const id = useRef(++next).current;
  useEffect(() => { mark(id, dirty ? what : null); }, [dirty, what, id, mark]);
  useEffect(() => () => mark(id, null), [id, mark]);
}

export const useLeave = () => useContext(GuardContext).leave;
