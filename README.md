# Watchdog first-party proxy for Cloudflare Workers

**Reduce blocked analytics requests by serving Watchdog from your own domain.**
The browser loads the tracker and sends events to `/insights` on the same
hostname as the page. This avoids blocks based on the third-party hostname
`t.watchdog.io`. Some filters still block first-party requests. Keep your
consent controls in place.

| Browser request | Worker forwards to |
| --- | --- |
| `GET /insights` | `https://t.watchdog.io/w.js` |
| `POST /insights` | `https://t.watchdog.io/v1/events` |

One Worker Route handles both requests. Your site stays on its existing host.
No application server changes, build step or runtime dependencies are needed.

## 1. Set the route and public site ID

Use a website with an existing [Cloudflare-proxied DNS record](https://developers.cloudflare.com/workers/configuration/routing/routes/), Node.js 22.19+ and npm.

```sh
git clone https://github.com/watchdogio/watchdog-cloudflare-worker.git
cd watchdog-cloudflare-worker
npx wrangler@4 login
```

In **[Watchdog](https://app.watchdog.io/websites) → your website → Installation → First-party proxy**, copy the public site ID and create a proxy key. If another installation uses the current key, replacing it immediately invalidates that key.

Edit [wrangler.toml](wrangler.toml). For a site at `https://www.example.com`, use these values.

| Setting | Example |
| --- | --- |
| `pattern` | `https://www.example.com/insights` |
| `zone_name` | `example.com` |
| `WATCHDOG_SITE_ID` | Your public `wd_…` site ID |

Use the exact hostname your visitors see. Pick an unused path, without a wildcard, trailing slash or query string. If you change `/insights`, update the path in [worker.mjs](worker.mjs) and both HTML attributes below too. Choose a unique Worker `name` if `watchdog-insights` already exists in your account.

## 2. Store the secret and deploy

```sh
npx wrangler@4 secret put WATCHDOG_PROXY_KEY
```

Paste the site’s `wdp_…` key at the hidden prompt. Approve creation of the new Worker if Wrangler asks. Keep the key in [Cloudflare secrets](https://developers.cloudflare.com/workers/configuration/secrets/). Never paste it into Git, HTML, a URL or a command argument.

Deploy and check that Wrangler lists only your intended route.

```sh
npx wrangler@4 deploy
```

## 3. Replace the direct script

After consent, include this **once** with the same public site ID as the Worker.

```html
<script defer src="/insights" data-endpoint="/insights" data-site="wd_YOUR_SITE_ID"></script>
```

Both attributes matter. Changing only `data-endpoint` leaves the script on the third-party hostname. Existing `watchdog.track(...)` calls use the new route automatically.

## Verify

Visit a page and filter the browser Network panel for `insights`. Expect a JavaScript GET **200** and a POST **202**. Check **First-party verified** in Installation. A GET alone cannot verify delivery.

- **404 or HTML** — Check proxied DNS, the exact hostname and path, and any conflicting route or redirect.
- **403** — Check that the public site ID and proxy key belong to the same site. If Strict origins is enabled, check the page origin too.
- **204** — Watchdog discarded the batch at the plan limit. Do not retry it.
- **503** — Check the Worker secret and Cloudflare visitor IP headers. The collector can also be busy.

## What the Worker forwards

The Worker accepts only GET and POST on the configured path. It checks the public site ID, the 32 KiB body limit and the 1–10 event batch size. It preserves the original event bytes, Origin when present, and User-Agent. It supplies the visitor address from Cloudflare’s `CF-Connecting-IP` and the country from `request.cf.country` when available. Install it directly on the public route so the edge supplies those values.

Cookies, authorization and caller-supplied credentials are excluded. The upstream hosts are fixed, redirects are refused and event submissions are never retried. Apply rate limits to the path as appropriate and avoid logging event bodies. Only the script may be cached.

The browser tracker follows your site's recording setting. The Worker passes through `Watchdog-Recording: check` only on eligible 202 responses. Replay scripts and uploads use `https://t.watchdog.io` directly. Keep the tracker off private pages. Add `data-recording="off"` to disable detection for a document. The Worker reports the opt-out with `Watchdog-Recording-Detection: off` and suppresses the recording check.

Run `node --test test.mjs` for offline tests and `npx wrangler@4 deploy --dry-run` to check the bundle without deploying.

[Full proxy contract](https://watchdog.io/docs/first-party) · [Node.js alternative](https://github.com/watchdogio/watchdog-proxy) · [MIT license](LICENSE)

## Optional server errors

Copy `server-errors.mjs` from the [Worker integration](https://github.com/watchdogio/watchdog-cloudflare-worker) into the Worker that executes the application. A separate Worker serving only the analytics route cannot see exceptions inside your origin. Keep the site ID in a binding and the proxy key in a Worker secret.

```js
import { createReporter } from "./server-errors.mjs"
import { handle } from "./app.js"

export default {
  fetch(request, env, ctx) {
    const reporter = createReporter({
      siteId: env.WATCHDOG_SITE_ID,
      key: env.WATCHDOG_PROXY_KEY,
      framework: "Cloudflare Workers",
      runtime: "workerd",
    })
    return reporter.wrapHandler(handle)(request, env, ctx)
  },
}
```

The wrapper uses `ctx.waitUntil` for delivery and preserves the thrown error. For caught exceptions use `ctx.waitUntil(reporter.captureException(error))`.

Only install the error hook on your backend. Review redaction, opt-in notifications and [explicit replay links](https://watchdog.io/docs/server-errors) before enabling reports. Server collection can be disabled independently under **Settings → Errors**.
