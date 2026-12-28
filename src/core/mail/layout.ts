/**
 * The look of every e-mail the app writes itself (#394): a document from the company, made from the web app's design
 * tokens (web/src/styles/base.css). The company's name on a pine band at the top; the subject as a Source Serif 4
 * heading; the message in Instrument Sans; a trip's route drawn the way the app draws its mini route; an amount set
 * large, like a receipt; the other details on a ticket stub; a link as a button. The company's own brand colour, where
 * it set one, takes the pine's place.
 *
 * It reads plain text the way a person wrote it: blank lines make paragraphs; two or more "Label: value" lines together
 * are details ("Route: Lusaka to Kasumbalesa" becomes the route, "Amount: K 4,500" the amount); a line that is a link,
 * or "Open the trip: https://…", becomes a button. Inline styles and tables, so mail apps that drop <style> keep the
 * look; the fonts load where the mail app allows web fonts and fall back to the system's.
 */
const T = {
  paper: '#f3f2ec',
  card: '#ffffff',
  line: '#e2e0d7',
  line2: '#cfccc0',
  ink: '#141b19',
  ink2: '#414d49',
  ink3: '#626f6a',
  pine900: '#13261f',
  pine700: '#1d4d3f',
  pine200: '#bcd9cc',
  brass: '#9a6a12',
  brass2: '#c4902c',
  paperText: '#f3f2ec',
  radius: '12px',
  radiusSm: '8px',
  shadow: '0 1px 0 rgba(20,27,25,0.03), 0 6px 16px -6px rgba(20,27,25,0.14), 0 2px 5px rgba(20,27,25,0.05)',
  ui: "'Instrument Sans', system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif",
  serif: "'Source Serif 4', Georgia, 'Times New Roman', serif",
};
const FONTS = 'https://fonts.googleapis.com/css2?family=Instrument+Sans:wght@400;500;600&family=Source+Serif+4:opsz,wght@8..60,500;8..60,600&display=swap';

export interface EmailLook {
  /** The company's name, on the band at the top. */
  name?: string;
  /** The company's brand colour (#rrggbb); else the app's pine. */
  accent?: string | null;
  /** The company's sign-off, under the message. */
  signature?: string | null;
}

const escape = (text: string) => text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const colour = (value: string | null | undefined) => (value && /^#[0-9a-fA-F]{6}$/.test(value) ? value : undefined);
const URL_RE = /https?:\/\/[^\s<>"]+[^\s<>".,;:!?)]/g;
const ONLY_LINK = /^(?:(.{2,40}?):\s*)?(https?:\/\/\S+)$/;
const FACT = /^([^:\n]{2,32}):\s+(.{1,120})$/;
const ROUTE = /^(.{2,60}?)\s+(?:to|→|->)\s+(.{2,60})$/i;
const today = () => new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }).format(new Date());

/** Plain text in the app's e-mail look. `subject` becomes the heading. */
export function emailHtml(text: string, look: EmailLook = {}, subject?: string): string {
  const accent = colour(look.accent) ?? T.pine700;
  const band = colour(look.accent) ?? T.pine900;
  const link = (html: string) => html.replace(URL_RE, (url) => `<a href="${url}" style="color:${accent};text-decoration:underline;text-underline-offset:2px">${url}</a>`);
  const pad = 'padding-left:40px;padding-right:40px';
  const row = (html: string, style = '') => `<tr><td class="pad" style="${pad};${style}">${html}</td></tr>`;

  const route = (from: string, to: string) => row(
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:6px 0 24px"><tr>`
    + `<td width="14" style="width:14px;padding:0"><div style="width:12px;height:12px;border-radius:50%;background:${T.brass2};border:2px solid #ffffff;box-shadow:0 0 0 1px ${T.line2}"></div></td>`
    + `<td style="padding:0 8px"><div style="border-top:2px dashed ${T.line2};height:0;line-height:0;font-size:0">&nbsp;</div></td>`
    + `<td width="14" style="width:14px;padding:0"><div style="width:12px;height:12px;border-radius:50%;background:${accent};border:2px solid #ffffff;box-shadow:0 0 0 1px ${T.line2}"></div></td>`
    + `</tr><tr>`
    + `<td colspan="2" style="padding:10px 0 0;font-family:${T.serif};font-size:19px;font-weight:600;color:${T.ink}">${escape(from)}</td>`
    + `<td style="padding:10px 0 0;font-family:${T.serif};font-size:19px;font-weight:600;color:${T.ink};text-align:right;white-space:nowrap">${escape(to)}</td>`
    + `</tr></table>`,
  );
  const amount = (label: string, value: string) => row(
    `<div style="margin:0 0 22px;padding:18px 0;border-top:1px solid ${T.line};border-bottom:1px solid ${T.line}">`
    + `<div style="font-family:${T.ui};font-size:13px;color:${T.ink3}">${escape(label)}</div>`
    + `<div style="font-family:${T.serif};font-size:36px;line-height:1.15;font-weight:600;color:${T.ink};font-variant-numeric:tabular-nums;letter-spacing:-0.01em">${escape(value)}</div></div>`,
  );
  const stub = (facts: [string, string][]) => row(
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 26px;background:${T.paper};border-radius:${T.radiusSm}">`
    + facts.map(([label, value], i) => {
      // ui-allow: a ticket stub's perforation between its lines (a real object, docs/ui-rules.md).
      const rule = i ? `border-top:1px dashed ${T.line2};` : '';
      return `<tr><td style="${rule}padding:12px 16px;font-family:${T.ui};font-size:14px;color:${T.ink3};white-space:nowrap;vertical-align:top">${escape(label)}</td>`
        + `<td style="${rule}padding:12px 16px;font-family:${T.ui};font-size:15px;font-weight:600;color:${T.ink};text-align:right;font-variant-numeric:tabular-nums">${link(escape(value))}</td></tr>`;
    }).join('') + `</table>`,
  );
  const button = (label: string, url: string) => row(
    `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:4px 0 12px"><tr><td style="background:${accent};border-radius:${T.radiusSm}">`
    + `<a href="${escape(url)}" style="display:inline-block;padding:14px 26px;font-family:${T.ui};font-size:15px;font-weight:600;color:#ffffff;text-decoration:none">${escape(label)}</a></td></tr></table>`
    + `<p style="margin:0 0 26px;font-family:${T.ui};font-size:12px;line-height:1.5;color:${T.ink3};word-break:break-all">Or open ${link(escape(url))}</p>`,
  );
  const paragraph = (lines: string[], first: boolean) => row(
    `<p style="margin:0 0 18px;font-family:${T.ui};font-size:${first ? 17 : 16}px;line-height:1.6;color:${first ? T.ink : T.ink2}">${link(escape(lines.join('\n'))).replace(/\n/g, '<br>')}</p>`,
  );

  let firstText = true;
  const blocks = text.trim().split(/\n\s*\n/).map((block) => {
    const lines = block.trim().split('\n').map((l) => l.trim()).filter(Boolean);
    const only = lines.length === 1 ? ONLY_LINK.exec(lines[0]!) : null;
    if (only) return button(only[1] ?? 'Open', only[2]!);
    if (lines.length >= 2 && lines.every((l) => FACT.test(l) && !ONLY_LINK.test(l))) {
      let facts = lines.map((l) => { const [, label, value] = FACT.exec(l)!; return [label!.trim(), value!.trim()] as [string, string]; });
      let out = '';
      const r = facts.find(([label, value]) => /^route$/i.test(label) && ROUTE.test(value));
      if (r) { const [, from, to] = ROUTE.exec(r[1])!; out += route(from!, to!); facts = facts.filter((f) => f !== r); }
      const a = facts.find(([label]) => /^(amount|total|amount due|balance)$/i.test(label));
      if (a) { out += amount(a[0], a[1]); facts = facts.filter((f) => f !== a); }
      return out + (facts.length ? stub(facts) : '');
    }
    const html = paragraph(lines, firstText && !/^(hello|hi|dear)\b/i.test(lines[0]!));
    if (!/^(hello|hi|dear)\b/i.test(lines[0]!)) firstText = false;
    return html;
  }).join('');

  const name = look.name ? escape(look.name) : '';
  const preview = escape(text.trim().split('\n').find((l) => l.trim() && !/^(hello|hi|dear)\b/i.test(l.trim()))?.trim().slice(0, 140) ?? '');
  const heading = subject ? row(`<h1 style="margin:0 0 18px;font-family:${T.serif};font-size:30px;line-height:1.2;font-weight:600;color:${T.ink};letter-spacing:-0.015em">${escape(subject)}</h1>`, 'padding-top:36px') : row('', 'padding-top:30px');
  const signature = look.signature
    ? row(`<p style="margin:0;padding:20px 0 0;border-top:1px solid ${T.line};font-family:${T.ui};font-size:14px;line-height:1.55;color:${T.ink3}">${escape(look.signature).replace(/\n/g, '<br>')}</p>`, 'padding-bottom:34px')
    : row('', 'padding-bottom:16px');

  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light">`
    + `<link href="${FONTS}" rel="stylesheet"><style>@import url('${FONTS}');a{color:${accent}}@media (max-width:600px){.pad{padding-left:24px!important;padding-right:24px!important}}</style></head>`
    + `<body style="margin:0;padding:0;background:${T.paper};-webkit-font-smoothing:antialiased">`
    + `<div style="display:none;max-height:0;overflow:hidden;opacity:0">${preview}</div>`
    + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${T.paper}"><tr><td align="center" style="padding:36px 12px">`
    + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:${T.card};border:1px solid ${T.line};border-radius:${T.radius};box-shadow:${T.shadow};border-collapse:separate;overflow:hidden">`
    + (name ? `<tr><td class="pad" style="${pad};padding-top:22px;padding-bottom:22px;background:${band};border-radius:${T.radius} ${T.radius} 0 0">`
      + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>`
      + `<td style="font-family:${T.serif};font-size:21px;font-weight:600;color:${T.paperText};letter-spacing:-0.005em">${name}</td>`
      + `<td align="right" style="font-family:${T.ui};font-size:13px;color:${T.pine200}">${today()}</td></tr></table></td></tr>` : '')
    + heading + blocks + signature
    + `</table></td></tr></table></body></html>`;
}
