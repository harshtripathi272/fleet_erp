/**
 * Which company this browser works in (multi-tenant). One server holds many companies; each person signs in to
 * their own with its company code. A link from the app carries it (`?company=acme`); otherwise the code typed at
 * sign-in is remembered on this device. With no code, the server's first company answers, as a single-company
 * server always has.
 */

const KEY = "fleet.company";
const CODE = /^[a-z0-9][a-z0-9-]{1,29}$/;

function stored(): string {
  try {
    return localStorage.getItem(KEY) ?? "";
  } catch {
    return "";
  }
}

function fromLink(): string | null {
  const code = new URLSearchParams(location.search).get("company")?.trim().toLowerCase();
  return code && CODE.test(code) ? code : null;
}

let current = fromLink() ?? stored();
// A link's company is remembered, and the address is tidied so a bookmark doesn't hold it twice.
if (fromLink()) {
  try { localStorage.setItem(KEY, current); } catch { /* private mode: it lasts for this tab */ }
  const params = new URLSearchParams(location.search);
  params.delete("company");
  const rest = params.toString();
  history.replaceState(null, "", `${location.pathname}${rest ? `?${rest}` : ""}${location.hash}`);
}

export const companyCode = () => current;
export const validCompanyCode = (code: string) => code === "" || CODE.test(code);

/** Switches company on this device. The page reloads, so nothing of the previous company stays on screen. */
export function setCompanyCode(code: string, reload = true) {
  const next = code.trim().toLowerCase();
  if (next === current) return;
  current = next;
  try {
    if (next) localStorage.setItem(KEY, next);
    else localStorage.removeItem(KEY);
  } catch { /* private mode */ }
  if (reload) location.reload();
}

/** Where this company's API is: the company's code is in the path, so every call, image and download goes to it. */
export const apiBase = () => (current ? `/api/v1/t/${current}` : "/api/v1");

/** The sign-in is kept per company, so a person in two companies stays signed in to both. */
export const sessionKey = (base: string) => (current ? `${base}.${current}` : base);
