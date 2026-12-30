# Jerry's Lotto 47 Board

A one-page Michigan Lotto 47 dashboard for Grandpa Jerry, served by Cloudflare Workers.

- `public/index.html` — the page. All statistics are computed in the browser from the draws.
- `public/draws.json` — every draw from Jan 1, 2025 to Dec 26, 2026 (entered draws are merged over it): `[{date: "YYYY-MM-DD", n1..n6, d1..d6}]`, sorted by date. `n` is the first (main) drawing, `d` is Double Play. This file itself no longer changes; newer draws are stored by the Worker.
- `src/worker.js` — a small Worker for `/api/*`. Draws Jerry enters on the page are saved in a SQLite-backed Durable Object (`DrawStore`), which Cloudflare creates on the first deploy. Everything else is served from `public/`.
- `public/robots.txt`, `public/_headers` and the API's `X-Robots-Tag` keep search engines from indexing the site.

## Automatic updates

Cloudflare runs `src/auto.js` four times a day (`triggers` in `wrangler.jsonc`, UTC). No other service or computer is involved.

- First drawing: [DrawAnalytics API](https://www.drawanalytics.com/developers), free, no key, credit link required (in the page footer). Every run looks back 14 days, so missed runs catch up.
- Double Play: [magayo Lottery Data API](https://www.magayo.com/lottery-feeds/lottery-data-api/), game `us_mi_lotto_double`. Needs the Worker secret `MAGAYO_KEY`. The free plan's 10 requests a month cover it: one request the morning after a drawing, at most one a day and three per drawing. On a bigger plan, set the variable `MAGAYO_MONTHLY_LIMIT`.
- Every result goes through the same checks as a typed drawing. Typed numbers are never overwritten; a mismatch shows as "Please check" on the page.
- `GET /api/draws` includes `auto`: when it last worked, and any error. If nothing has worked for three days, the page tells Jerry to type drawings in.

## Entering draws

Jerry adds each Wednesday and Saturday drawing with the **Add a drawing** box at the top of the page. The page lists drawings after the last date in `draws.json` that have not been entered yet. An entered draw on a date that is already in `draws.json` replaces it (the page asks first), and removing that entry brings the original back.

Saving or removing needs the entry PIN. It is the Worker secret `ENTRY_PIN`, set in the Cloudflare dashboard under the Worker's Settings > Variables and Secrets (type: Secret). It is never stored in this repo. Until it is set, the page says entry is not switched on. Five wrong PINs in a row pause entry for 15 minutes. The page can remember the PIN on Jerry's computer.

API:

| Method | Path | PIN | Does |
|---|---|---|---|
| GET | `/api/draws` | no | Entered draws, and whether entry is switched on |
| POST | `/api/pin` | yes | Checks the PIN |
| POST | `/api/draws` | yes | Adds or replaces one draw: `{date, numbers: [6 numbers], double: [6 numbers]}`; `double` (Double Play) is optional, and leaving it out keeps any already saved |
| DELETE | `/api/draws/YYYY-MM-DD` | yes | Removes an entered draw |

The PIN goes in the `X-Entry-PIN` header.

## Deploying

Workers Builds deploys `main` on each push (`wrangler deploy`). The Durable Object migration (`v1`) runs on the first deploy that includes it. Branch preview builds (`wrangler versions upload`) cannot apply a pending Durable Object migration, so the preview build of the branch that added `v1` fails; that is expected and does not affect the deploy from `main`.
