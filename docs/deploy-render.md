# The test copy on Render (#139)

One copy of Marichi Fleet that everyone can open and try: every desk, a made-up company, the simulated driver
phone, and a Reset button. It runs from the `develop` branch and updates itself when work merges.

**Cost:** about US$7 a month (Render Starter) plus US$0.25 for a 1 GB disk. The database is MongoDB Atlas's free M0.
**Time:** about 20 minutes.

## 1. The database (MongoDB Atlas, free)

1. Sign in at <https://cloud.mongodb.com> and create a **free M0** cluster. A region near Frankfurt is best.
2. **Database Access** → add a user with a password, with "Read and write to any database".
3. **Network Access** → add `0.0.0.0/0`. Render's Starter plan has no fixed address, so Atlas has to accept any.
   The user and password are what protect the database.
4. **Connect → Drivers** → copy the connection string. Put the password in, and add the database name before the
   `?`, like this: `mongodb+srv://fleet:PASSWORD@cluster0.xxxxx.mongodb.net/fleet?retryWrites=true&w=majority`.

## 2. The app (Render)

1. Sign in at <https://render.com> with the GitHub account that can read this repository.
2. **New → Blueprint** → choose this repository and the `develop` branch, which holds `render.yaml`. Render reads `render.yaml` and shows one web service,
   `marichi-fleet-test`, with a 1 GB disk.
3. Render asks for five values:

   | Setting | What to put |
   |---|---|
   | `MONGODB_URI` | The Atlas string from step 1.4 |
   | `OWNER_EMAIL` | The e-mail address you'll sign in with as the Owner |
   | `OWNER_PASSWORD` | Your Owner password: at least 8 characters, with a letter and a digit |
   | `PLATFORM_EMAIL` | The developer e-mail for the platform dashboard, where every company is run |
   | `PLATFORM_PASSWORD` | The developer's first password: at least 12 characters, with a letter and a digit |

4. **Apply.** The first build takes about 5 minutes. When it says **Live**, open the address Render gives
   (`https://marichi-fleet-test.onrender.com` or similar).

Keys and passwords go only into Render and Atlas, never into chat or GitHub. `JWT_SECRET` is made by Render.

## 3. The made-up company and its sign-ins

1. Sign in with `OWNER_EMAIL` and `OWNER_PASSWORD`. The app asks you to choose a new password straight away. That's the one you keep, and `OWNER_PASSWORD` is never read again.
2. Go to **Masters → This installation → Reset this demonstration** and press **Reset**. The first time there's no company yet, so the box stays empty. From then on, type the company's name to confirm.
   It loads the made-up haulier (trucks, drivers, customers, routes, rate contracts) and shows **a sign-in for each
   desk**: Operations, Finance, Viewer and a driver. Each password is shown **once**, so copy them.
3. Give the tester those sign-ins. Reset again whenever you want a clean start; it hands out new passwords.

## 4. Uploaded files on Cloudinary (needed on the free plan)

Render's free plan has no disk, so files saved on the server are lost whenever it sleeps or deploys. Keep them on
Cloudinary instead (its free plan is enough for a test copy):

1. Sign up at <https://cloudinary.com>. On the dashboard, note the **Cloud name**, **API key** and **API secret**.
2. In Render → the service → **Environment**, add:

   | Setting | What to put |
   |---|---|
   | `FILE_STORAGE` | `cloudinary` |
   | `CLOUDINARY_CLOUD_NAME` | The cloud name |
   | `CLOUDINARY_API_KEY` | The API key |
   | `CLOUDINARY_API_SECRET` | The API secret |
   | `CLOUDINARY_FOLDER` | Optional, e.g. `fleet-test`: every file goes under it |

3. Save. The service restarts, and new uploads go to Cloudinary as private files that only the app can read.
   Files uploaded before stay where they were.

Cloudinary can also be switched on from **Masters → Sending messages → Connections → File storage**. The API key and
secret still go in Render → Environment: the screen names the two settings to add.

## 5. More companies on the same copy

The copy holds many companies, each in its own database. The first one is the made-up company above.

1. Open `https://<address>/platform` and sign in with `PLATFORM_EMAIL` and `PLATFORM_PASSWORD`. Choose your own
   password when asked.
2. **New company**: its name, a short company code (for example `elite`), the Owner's e-mail, and its kind: Trial for
   a transporter trying it with their own data, Demonstration for made-up data, Live for a company running on it.
3. Give the Owner the address with the code (`https://<address>/?company=elite`), the code, and the first password
   the dashboard shows once. They choose their own at first sign-in.
4. From the dashboard: open any company as its Owner for support, suspend or resume it, reset a demonstration, or
   delete a suspended company with its database. Every action is in the platform's log.

Atlas's free M0 holds only a few companies (500 collections in all). Move to Flex or M10 before adding more.

## 6. Optional: real e-mail

The copy starts with e-mail **simulated**: messages appear in the app's message log, marked "simulated". To send real
e-mail, add a mail service in **Masters → Sending messages → Connections** (Resend, SendGrid, Mailgun or any mail
server). No change on Render is needed. Sending to any inbox needs a domain you own, with the records the service asks for.

## What the settings in render.yaml do

| Setting | Why |
|---|---|
| `COPY_PURPOSE=demo`, `DEMO_IN_PRODUCTION=true` | A demonstration copy: made-up data that can be reset. To onboard a real company instead, set `COPY_PURPOSE=trial` and remove `DEMO_IN_PRODUCTION`. |
| `DRIVER_PHONE_SIMULATOR=true` | Staff can act as a driver's WhatsApp, labelled "simulated". It's allowed on a demo or trial copy only. |
| `FILE_STORAGE_DIR=/data/files` | Uploaded photos and papers live on the disk, so they survive restarts and deploys. Without a disk (the free plan), use Cloudinary (section 4). |
| `TRUST_PROXY=1` | Render's proxy sits in front of the app. Sign-in limits count the real visitor. |
| `CONSOLE_ENABLED=false` | The developers' API console is off on a copy people use. |

The public address comes from Render (`RENDER_EXTERNAL_URL`). Set `APP_URL` only for your own domain.

## When something is wrong

- **The deploy fails at start:** Render → the service → **Logs**. A missing or wrong setting is named in the first lines.
- **"MongoServerSelectionError":** Atlas Network Access doesn't include `0.0.0.0/0`, or the password in the string is wrong.
- **Forgot the Owner password:** add `OWNER_PASSWORD_RESET` with a new password in Render → Environment, and save.
  The service restarts, and the Owner signs in with it and must change it.
