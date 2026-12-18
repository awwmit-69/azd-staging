# AZD Global careers worker

`/careers` page plus the apply form. Every application:

1. Is saved to D1 `leads` (kind `application`, ref `APP-YYYYMMDD-XXXXX`), so it shows up in the daily briefing and the dashboard like the existing applications.
2. Is added to the Airtable CRM (AZD Command CRM → Team) with Status **Candidate**. This step is skipped if `AIRTABLE_TOKEN` isn't set.
3. Sends the applicant to a **Continue on WhatsApp** button that opens a chat with the owner, prefilled with "Hi, I just applied for <role> at AZD Global. My name is <name>. Ref <ref>." On phones it opens automatically.

Spam protection: a honeypot field, server-side validation, and a limit of 6 applications per IP per hour (D1 `rate_limits`).

## Preview
Not deployed yet. To preview without touching azdglobal.com, run `wrangler deploy`: it serves https://azd-careers.shahedul.workers.dev/careers with no routes on azdglobal.com. The preview writes to the live D1 database, so test submissions show up as real applications.

## Settings
| Variable | Type | Value |
|---|---|---|
| `OWNER_WHATSAPP` | secret | WhatsApp number, digits only, international, e.g. `16076639669` |
| `AIRTABLE_TOKEN` | secret | Airtable personal access token, `data.records:write`, limited to AZD Command CRM |
| `AIRTABLE_BASE_ID` | var | `appm8VF1VzJvdHMO8` |
| `AIRTABLE_TEAM_TABLE` | var | `tbl5YPDQ3c32j78KQ` |

## Go live on azdglobal.com
Add two Worker routes on the azdglobal.com zone, both pointing at `azd-careers`: `azdglobal.com/careers*` and `www.azdglobal.com/careers*`. These are the more specific patterns, so they take priority over the existing `/*` routes. Alternatively, uncomment `routes` in `wrangler.toml` and run `wrangler deploy`.

## Test
`npm test` (Node 20+, no dependencies)
