# Meta Leads Automate

Pulls Facebook and Instagram lead-form submissions from the Meta Graph API and stores them in SQLite or MySQL. A local NestJS server can run the sync on a timer. A GitHub Action syncs the previous UTC day into MySQL every night.

## Requirements

- Node.js 22
- A Meta system-user token with the `leads_retrieval` permission
- The Page id for each Page that owns the lead forms

## Setup

```bash
npm install
copy .env.example .env
```

Fill in `.env`. One token and one Page list belong to each business portfolio. Page ids in the same portfolio can be comma-separated.

```
META_ACCESS_TOKEN=
META_PAGE_ID=

META_ACCESS_TOKEN_2=
META_PAGE_ID_2=
```

Leave `META_FORM_IDS`, `META_CAMPAIGN_FILTER`, and `META_FORM_FILTER` empty to read every form. Set them to limit which forms are synced.

`DATABASE_URL` defaults to a local SQLite file:

```
DATABASE_URL=sqlite:///./data/leads.db
```

A `mysql://user:password@host:3306/database` URL uses MySQL instead. The daily GitHub Action requires a MySQL URL.

Check that the token can see the Pages and forms:

```bash
npm run check
```

## Commands

| Command | What it does |
| --- | --- |
| `npm run start:dev` | Local server with reload. Listens on `HOST` and `PORT` (default `127.0.0.1:8080`). |
| `npm start` | Local server. |
| `npm run sync` | Sync from the last saved position, with `SYNC_OVERLAP_MINUTES` of overlap. |
| `npm run sync -- auto` | First run reads `SYNC_LOOKBACK_DAYS` when `SYNC_ON_START=true`. Later runs read the previous UTC day. |
| `npm run sync -- 2026-11-17` | Re-read one UTC day. Leads that have not been welcomed yet get the clinic email and WhatsApp template. |
| `npm run welcome` | Send welcome emails and WhatsApp messages already waiting in the database, without pulling new leads. |
| `npm run whatsapp -- --clinic suncity --to 4165550100` | Send the clinic welcome template to one number, or to several numbers separated by commas. |
| `npm run whatsapp -- --clinic mi --file phones.txt --text "Your message"` | Send a custom text to the numbers in a file. A text message is delivered only if that person messaged the clinic in the last 24 hours. Otherwise send an approved `--template`. |
| `npm run export:csv -- 2026-11-17` | Write that day's leads to `data/exports`. |
| `npm run import:csv -- file.csv` | Load a CSV export into the database. |
| `npm test` | Run the sync tests. |

Leads that are read twice update the existing row.

## HTTP

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Returns `{ "ok": true }`. |
| `GET` | `/whatsapp/webhook` | Meta webhook verification. Returns `hub.challenge` when `hub.verify_token` matches `WHATSAPP_VERIFY_TOKEN`. |
| `POST` | `/whatsapp/webhook` | Receives WhatsApp delivery status. Requires `WHATSAPP_APP_SECRET` and a valid `X-Hub-Signature-256` header. |
| `POST` | `/whatsapp/send` | Sends one custom WhatsApp message to each number in `numbers`. Requires `Authorization: Bearer <WHATSAPP_API_KEY>`. |
| `GET` | `/` and `/status` | Database and sync status. |
| `POST` | `/sync` | Runs a sync. When `SYNC_API_KEY` is set, send it in the `X-Api-Key` header. |

`SYNC_INTERVAL_MINUTES` is a local timer only. Set it to `0` where the process should not poll. The scheduled job is the GitHub Action.

## Daily sync

`.github/workflows/daily-sync.yml` runs at 00:05 UTC. With `SYNC_ON_START=true`, the first successful run reads `SYNC_LOOKBACK_DAYS` (default 90). After that, each run reads the whole previous UTC day. You can also run the workflow by hand and pass a `YYYY-MM-DD` day.

Add these repository secrets before the workflow can succeed:

- `META_ACCESS_TOKEN`, `META_PAGE_ID`
- `META_ACCESS_TOKEN_2`, `META_PAGE_ID_2`
- `DATABASE_URL` (`mysql://...`)
- `SYNC_ON_START`, `SYNC_LOOKBACK_DAYS`
- `META_GRAPH_VERSION`, `META_FORM_IDS`, `META_CAMPAIGN_FILTER`, and `META_FORM_FILTER` when you use them
- `SUNCITY_SMTP_HOST`, `SUNCITY_SMTP_PORT`, `SUNCITY_SMTP_USER`, `SUNCITY_SMTP_PASSWORD`, `SUNCITY_SMTP_FROM`, and `SUNCITY_SMTP_FROM_NAME`
- `MI_SMTP_HOST`, `MI_SMTP_PORT`, `MI_SMTP_USER`, `MI_SMTP_PASSWORD`, `MI_SMTP_FROM`, and `MI_SMTP_FROM_NAME`
- `WHATSAPP_TOKEN` and `WHATSAPP_PHONE_NUMBER_ID`, or the existing `SUNCITY_WHATSAPP_TOKEN` and `SUNCITY_WHATSAPP_PHONE_NUMBER_ID`
- `SUNCITY_WHATSAPP_TEMPLATE`, `SUNCITY_WHATSAPP_TEMPLATE_LANG`, `MI_WHATSAPP_TEMPLATE`, and `MI_WHATSAPP_TEMPLATE_LANG`
- `WHATSAPP_GRAPH_VERSION` and `WHATSAPP_DEFAULT_REGION`

The MySQL host must allow connections from GitHub-hosted runners. Those runners do not keep a fixed IP address.

After the leads are saved, the same daily run sends the welcome email to every stored address that has not received one, and the WhatsApp welcome to every stored phone number that has not received one. A lead from the Suncity Dental Care Page gets the Suncity email from the Suncity mailbox. A lead from the Mi Dental Care Page gets the Mi Dental Care email from the Mi Dental mailbox. Both clinics send WhatsApp from the same number, and each clinic uses its own approved template. A timeout or a failed send stays pending and is retried in the same run, then again on the next daily run. Only an invalid email or phone number is skipped.

WhatsApp cannot send the welcome as a free-form message to a new lead. Create and approve these templates on that shared WhatsApp account, using the text printed by the app in `whatsappWelcomeText`:

- Suncity: `suncity_facebook_lead_welcome`, language `en_US`
- Mi Dental: `mi_facebook_lead_welcome`, language `en_US`

The webhook is only for delivery status. Meta must call a public HTTPS URL, so the callback cannot be the GitHub Actions job. Point the Meta callback at `https://your-public-host/whatsapp/webhook`, and use the same string in `WHATSAPP_VERIFY_TOKEN` and the dashboard Verify token field.

## What stays out of git

`.env`, CSV exports, SQL dumps, and database files are ignored. Keep tokens and the live database URL in `.env` locally and in GitHub Actions secrets for the scheduled job.
