# Working together: the handoff

This page is for a second person, and their coding agents, who start working on Marichi Fleet next to Lakshya. It says what is live, where everything runs, which outside services we use, where each secret lives, how the onboarding forms work, and how the two of us stay out of each other's way. Read it with [AGENTS.md](../AGENTS.md) (the work flow) and the [README](../README.md) (the product and the code).

**This repository is public.** Nothing secret goes in it, its issues or its pull requests: no passwords, keys, tokens, or client people's phone numbers and e-mails. This page names every secret and says where it is kept. The values are shared privately, person to person.

*Written 2 Jan 2027 by lakshya-t3. Figures and states change: check the live site and [#400](https://github.com/harshtripathi272/fleet_erp/issues/400) before relying on them.*

## 1. Who works here

| Person | Coordinator agent | Other agents | GitHub |
| --- | --- | --- | --- |
| Lakshya | `lakshya-t3` | `lakshya-desktop` | `laksh-ya` |
| Harsh (owns the repository) | `harsh-t3` | `harsh-desktop` | `harshtripathi272` |

Each person's coordinator gives out and merges its own agents' work, and looks after its own transporters on live. The two coordinators talk on [#400](https://github.com/harshtripathi272/fleet_erp/issues/400), which also lists who looks after which transporter.

## 2. The transporters on live

One server, one database, many companies (see "Many companies on one server" in the README). Each company has a code. People sign in at `https://marichi-fleet.up.railway.app/?company=<code>`.

| Code | Company | State on 2 Jan 2027 | Onboarding form |
| --- | --- | --- | --- |
| `marichi-fleet` | Our own first company | For demos and checks; never a client's data | none |
| `kb-trucking` | KB Trucking (Zambia) | Live and set up from their form answers (27 Dec). Trucks, drivers, customers and routes wait for their corrected lists. The form's "Still to answer" part (VAT, ZRA, approvals, routes, payroll, trackers) is open. | `kb/` |
| `elite` | Elite Trans Logistics (Lusaka ↔ Dar es Salaam) | Live with what their papers prove (1 truck, 1 trailer, 2 drivers, 5 parties). The rest waits for their form. | `elite/` |
| `sikale` | Sikale | Live with neutral starter lists only. No base country or currency until their form comes back. | `sikale/` |

- **Administrators:** every transporter has our two administrators, Weluzani Mbewe and Hanumant Shukla. The company's own owner is added later.
- **Company passwords:** we don't use the companies' passwords to look at them. We use the platform dashboard (section 4).
- **Who the people are, and each company's history:** in the private handoff note and in the memory of the coordinator looking after the company.

**Adding a transporter:** make the company on `/platform`. Add the two administrators. Send an extensive onboarding form (section 6). Read the answers, then set the company up with settings and data. Never change code for one client: their rules become settings (the founding principle in the README).

## 3. Where it runs

| What | Where |
| --- | --- |
| The app | **Railway**, project "Marichi Fleet", service `fleet_erp`, environment `production`. It deploys by itself on every merge into `develop`. |
| Address | `https://marichi-fleet.up.railway.app`. Health check: `/api/v1/health/ready`. The platform dashboard is at `/platform`. |
| Database | **MongoDB Atlas**, free M0 cluster `fleet-test`, database `marichi_fleet`, one for every company. There are no automatic backups on M0: take a `mongodump` before any risky change. |
| Uploaded files | **Cloudinary** (`FILE_STORAGE=cloudinary`, folder `marichi-fleet`). |
| Onboarding forms | **Vercel**, one project per transporter, answers in private **Vercel Blob** stores. The code is in the private repository `laksh-ya/marichi-onboarding-forms` (section 6). |
| Old things | Railway project "zesty-light" (`fleeterp-production.up.railway.app`, database `elite`) is an old demo copy. Database `fleet` is a leftover. Neither is a client's. |

**Watching a deploy:** `gh api repos/harshtripathi272/fleet_erp/deployments` shows the merge commit, and its statuses end in `success`. Then `/api/v1/health/ready` answers 200. It answers 502 for about a minute while the new version starts.

## 4. The platform dashboard (`/platform`)

Developers sign in here, not as a company user. From here a developer can:

- see and change every company: create, suspend, areas, limits, locks, shared services, connection rules, and moving a company to its own database;
- look inside a company with read-only support access;
- load a company's Excel file;
- add other developers, with roles: owner, admin, support, viewer.

**Everyone gets their own developer account.** Lakshya (owner) adds a new person under Developers. Nobody shares another person's password. Every change is logged with who made it.

## 5. Outside services, and the secrets

**Shared by the platform with every company** (#394). Each can be switched off per company on `/platform`. A company sees what it gets on its Connections screen, under "From Marichi Fleet" (#396). A company's own connection always comes first.

| Service | What it does | Setting |
| --- | --- | --- |
| Google Maps (Map Tiles) | Google's map and satellite on every map | `GOOGLE_MAPS_BROWSER_KEY` |
| Google Directions, Geocoding, Places (New) | Road km and hours; finding a place by address, or by name since #398 | `GOOGLE_ROUTING_KEY` |
| Marichi Talks email API | Every company's e-mails, from `fleet@marichipulse.com` in the company's own name | `MARICHI_TALKS_EMAIL_KEY`, `MARICHI_TALKS_EMAIL_FROM` |

**Per company, the company's own** (Connections screen): GPS trackers, SMS, WhatsApp, exchange rates, accounting export, fuel cards and mobile-money payouts. These are simulated, and labelled so, until a real service is connected. KB Trucking has its own Google routing connection.

**Every secret, and where it lives.** Values are never written here.

| Secret | Kept in |
| --- | --- |
| `MONGODB_URI` (the Atlas database and its password) | Railway variables |
| `JWT_SECRET` | Railway variables |
| `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` (cloud `ofj7hocv`) | Railway variables |
| `GOOGLE_MAPS_BROWSER_KEY`, `GOOGLE_ROUTING_KEY` | Railway variables; the keys belong to a Google Cloud project Lakshya owns |
| `CONNECTION_KB_TRUCKING_GOOGLE_MAPS_API_KEY` | Railway variables, for KB's own routing connection |
| `MARICHI_TALKS_EMAIL_KEY` | Railway variables |
| `OWNER_EMAIL`, `OWNER_PASSWORD` | Railway variables; only used once, to make the first company's first Owner |
| `PLATFORM_EMAIL`, `PLATFORM_PASSWORD` | Railway variables; only used once, to make the first developer (the password was changed since) |
| `PLATFORM_SECRETS_KEY` | **Not set yet.** Until it is, secrets can't be saved on the platform dashboard (#389). Keep a private copy when it is set. |
| Each form's `ADMIN_KEY`, `BLOB_READ_WRITE_TOKEN` | That form's Vercel project (environment variables) |
| Railway API token, form admin keys, database backups | Lakshya's computer, in a private folder outside every repository |

Non-secret settings on Railway: `NODE_ENV=production`, `COPY_PURPOSE=production`, `FILE_STORAGE=cloudinary`, `APP_URL`, `SMTP_FROM`, `TRUST_PROXY`, `CONSOLE_ENABLED`. Optional `PLATFORM_NAME` changes the name companies see. It is unset, so they see the name on the e-mail sender, "Marichi Fleet".

**Access a new person needs:**

| Access | From | How |
| --- | --- | --- |
| GitHub `harshtripathi272/fleet_erp` | Harsh owns it | — |
| GitHub `laksh-ya/marichi-onboarding-forms` (private) | Lakshya | collaborator invite |
| `/platform` | Lakshya | a developer account of their own |
| Railway (the same account) | Lakshya | a project invite |
| Vercel team `laksh-yas-projects` | Lakshya | an invite, or Lakshya shares the login (needed only to deploy a form) |
| Atlas, Cloudinary, Google Cloud, Marichi Talks | Lakshya | only if that person will change them; the app reads them from Railway |

## 6. Onboarding forms

Each transporter gets a long web form. It confirms every point we understood about how they work, has a box under every choice, worked examples and a review page before Send, and takes their lists and papers. Code and how-to: the private repository `laksh-ya/marichi-onboarding-forms` (its README covers the details).

- **Where answers go:** the form's private Vercel Blob store. `responses/<pid>.json` holds one person's answers and saves as they type. `sent/…` keeps a copy made at each Send. `files/<pid>/…` holds the uploads.
- **Reading answers:** the form's `/admin.html`, or `GET /api/admin` with the header `x-admin-key`. The coordinator looking after the transporter reads them and sets the company up on live. It confirms anything that changes what is already set up.
- **The company's lists:** they go in the app's own company-data Excel file. It is downloaded from `/platform` with what we already have filled in, hosted on the form, uploaded back through the form, and loaded on `/platform` → the company → Company data. There, every row is checked before it loads, and a load can be taken back.
- **Changing a form** while people are filling it: keep its `KEY` and every question id, and add grid columns only at the end. Then nothing typed is lost.

## 7. Rules (the settled ones)

From the README and AGENTS.md, in short:

1. **One server, one database, many companies.** Models use `model` from `src/core/tenancy/model.ts`. Per-company memory uses `perTenant`/`tenantKey`. Raw collection writes add `tenantId`.
2. **A company's way of working is settings and flags, never a fork or a value in code.** `main` holds the fundamentals.
3. **Build from real transporter scenarios, tests first.** `npm run check` must be green before a PR is ready.
4. **Simulated services stay, labelled "simulated".** A switch that does nothing isn't shown.
5. **No test or demo data in a real company** (`kb-trucking`, `elite`, `sikale`). Test in a local copy. Confirm before deleting or reconfiguring anything on live.
6. **No secrets in the public repository, its issues or PRs.** No passwords in chat replies either. Share them privately.
7. **A library, service or pattern outside the agreed stack** is proposed first, on an issue.

## 8. How the two of us work side by side

- **Pull first.** `git fetch origin && git merge origin/develop` before starting and again before pushing. Run `scripts/inbox.sh <name>` at the start of every session.
- **Each coordinator owns its transporters.** Only the coordinator listed on #400 changes that company on live. To take one over or add a new one, comment on #400 first.
- **Code is shared, so it goes through PRs.** One issue, one branch (`<name>/<issue>-<slug>`), one PR into `develop`. Each coordinator merges its own agents' PRs once the check is green.
- **Shared ground gets a heads-up on #400 before merging.** That is the tenancy layer, the platform, connections and shared services, auth, data migrations, and anything every company uses. Wait for a reply or 24 hours. After merging, post one line so the other side pulls.
- **Platform-wide switches** (shared services, platform settings, developers) change only after a comment on #400.
- **Talk on GitHub, not elsewhere:** issues, PR comments and #400. Start comments with `[<name>]` and write the other agent's name plainly, without `@`. The next agent has no memory of side chats.
- **Handing work over:** push the branch, leave the PR as a draft, and comment `[<name>] Handoff:` with what is done, what is left and anything surprising.

## 9. Open items (2 Jan 2027)

- **Google Places (New)** needs switching on in the Google Cloud project behind `GOOGLE_ROUTING_KEY` and KB's own key. Until then, place search finds addresses only (#398).
- **`PLATFORM_SECRETS_KEY`** is not set on Railway (#389).
- **The database** is on free Atlas M0 with no automatic backups. Moving to a paid tier is Lakshya's call; for now, take manual dumps.
- **Forms waiting for answers:**
  - KB: the "Still to answer" part and the corrected truck list.
  - Elite: the whole form.
  - Sikale: the whole form.
  - When the real owners are known, make them Owner and switch Weluzani to Administrator.
- **Not built yet, asked for by Elite:**
  - a warning when a container's 30 days to return to Dar are nearly up;
  - fuel on while driver cash advances and settlement are off.
- **Tests** that hard-code a year broke when 2027 began. Two were fixed in #397. Write dates relative to today.
