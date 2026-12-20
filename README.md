# SparkRay node for n8n

[n8n](https://n8n.io) community node for [SparkRay (sparkray.ai)](https://sparkray.ai): image, video, audio and chat models behind one API, paid for in US dollars as you go. Every paid run is quoted first and checked against a limit you set.

This package is published by SparkRay (sparkray.ai) and talks only to `api.sparkray.ai`. Other packages with similar names belong to unrelated services.

- [Install](#install)
- [Credentials](#credentials)
- [Quickstart: check, quote, run](#quickstart-check-quote-run)
- [Operations](#operations)
- [Results](#results)
- [Spend safety](#spend-safety)
- [Errors and retries](#errors-and-retries)
- [Webhooks](#webhooks)
- [Instances without community nodes: HTTP Request templates](#instances-without-community-nodes-http-request-templates)
- [Troubleshooting](#troubleshooting)
- [Development](#development)

## Install

The package `@sparkray/n8n-nodes-sparkray` is not on the npm registry yet. Today it installs from source on **self-hosted** n8n:

```bash
git clone https://github.com/sparkray-ai/n8n-nodes-sparkray.git
cd n8n-nodes-sparkray
npm ci --ignore-scripts
npm run build
npm pack                       # writes sparkray-n8n-nodes-sparkray-0.2.0.tgz

mkdir -p ~/.n8n/nodes && cd ~/.n8n/nodes
npm install /path/to/n8n-nodes-sparkray/sparkray-n8n-nodes-sparkray-0.2.0.tgz
```

Restart n8n. The **SparkRay** and **SparkRay Trigger** nodes then appear in the node panel. For queue mode, install the package the same way on every worker. To try the node without touching an existing instance, `npm run dev` starts a local n8n with it loaded.

After the first registry release, **Settings > Community Nodes > Install** with `@sparkray/n8n-nodes-sparkray` will work as well.

If your instance cannot install community nodes (for example n8n Cloud), use the [HTTP Request templates](#instances-without-community-nodes-http-request-templates).

## Credentials

**SparkRay (sparkray.ai) API** is used by the SparkRay node:

| Field | Value |
| --- | --- |
| API Key | A key from [sparkray.ai/console/keys](https://sparkray.ai/console/keys). It starts with `sk-sr-`. |
| Base URL | Leave `https://api.sparkray.ai`. |

Saving the credential reads the model list (`GET /v1/models`). That call is free and needs no key permission, so a failure means the key itself was rejected (HTTP 401) or the key's IP allowlist refused this instance (HTTP 403).

A key has separate permissions: `run_models` (quotes, tasks, chat, uploads), `read_tasks`, `read_usage`, `read_balance` `read_assets`, `manage_assets` and `purge_tasks`. When an operation fails with "This API key lacks the … permission", enable that permission for the key in the console; adding funds does not help. Consider giving the key used by n8n its own spend cap in the console: automations can run far more often than a person clicks.

**SparkRay (sparkray.ai) Webhook API** holds the signing secret for the [SparkRay Trigger](#webhooks).

## Quickstart: check, quote, run

1. **Connectivity (free, read-only).** Add a SparkRay node, choose **Model > Get Many**, and run it. You get the catalog with prices. Nothing is charged.
2. **Quote (free).** Switch to **Model > Get Quote**, pick a model such as `alibaba/z-image-turbo/text-to-image`, type a prompt and run it. The result has `amountUsd`: what the request would reserve. A quote is an estimate; it reserves nothing, creates nothing and does not fix the price.
3. **Paid run (explicit).** Switch to **Image > Generate** with the same model and prompt. Check **Max Cost per Item (USD)**, then run. The node quotes again, stops if the quote is above your limit, and otherwise creates the task, waits for it and puts the image into the binary field `data`.

## Operations

| Resource | Operation | What it does | Cost |
| --- | --- | --- | --- |
| Image, Video, Audio | Generate | Quote, check the limit, create a task, wait, download the files | Paid |
| Task | Get | Read a task; optionally wait for it and download its files | Free |
| Task | Get Many | Tasks created by this key, newest first, with filters and pagination | Free |
| Task | Retry | A new task from a task's stored request, quoted and checked first | Paid |
| Task | Delete Content | Permanently delete a finished task's input and output files; billing records stay. It does not cancel a task (there is no cancel). | Free |
| Task | Download Output | The files of a succeeded task, as binary data | Free |
| Asset | Get Many, Get, Get Usage | Browse saved files, stable references and storage limits | Free |
| Asset | Delete | Permanently remove an asset and invalidate its reference | Free |
| Character (Cast) | Get Many, Get | Browse characters and their reference images | Free |
| File | Import URL | Import remote media or LoRA weights from a direct HTTPS link | Free |
| Prompt | Enhance | Approve a separate rewrite within a per-item USD cap | Paid |
| File | Upload | A binary file becomes a `sparkray://f/…` URI to use as model input. Uploads are temporary (at most 24 hours). | Free |
| Model | Get Many / Get | The catalog with prices; one model with its input schema | Free |
| Model | Get Quote | What a request would reserve | Free |
| Account | Get Balance | Available and held balance in US dollars | Free |
| Account | Get Usage | Calls and spend of this key per day, model and origin | Free |
| Chat | Message a Model | One chat completion from a text model (`POST /v1/chat/completions`) | Paid |

**Generate** inputs: **Model** (from the list, or an ID), **Prompt** (the text to speak for speech models; empty for models without one), **Media Inputs** (binary fields are uploaded automatically, or a URL / `sparkray://` URI), **Model Parameters** (a form built from the model's schema; empty fields are not sent), and **Additional Parameters (JSON)**, which override the rest.

Large videos are held in memory unless n8n stores binary data on disk. On self-hosted n8n, set `N8N_DEFAULT_BINARY_DATA_MODE=filesystem` when you work with video.

## Results

Generate and Task > Get return the task record:

| Field | Meaning |
| --- | --- |
| `taskId` | `sr_…`. Keep it: everything else can be fetched again with it. |
| `state` | `queued`, `running`, `succeeded`, `failed`, `expired` or `canceled`. The last four are final. |
| `cost`, `settled` | While `settled` is false, `cost` is the amount reserved. Once `settled` is true, `cost` is the final charge. |
| `contentState` | `present`, `expired` or `purged`. A succeeded task only has files while this is `present`. |
| `output` | Model-specific result, present while outputs are retained. |
| `errorCode`, `errorMessage` | Why a task failed. `review_pending` on a queued or running task means it is being verified: it exists, keep waiting, never resubmit. |

With **Download Output** on (the default) the files arrive as binary data in `data`, `data_1` and so on. Result links in the record are short-lived; **Task > Download Output** fetches fresh ones. Do not store links in workflows or logs.

By default the node waits until the task's own deadline (creation plus 20 minutes) plus one minute, polling every 2 to 5 seconds. **Max Wait Time** stops earlier. When the node stops waiting, the error names the task ID; the task keeps running and is billed normally, so fetch it later with **Task > Get** instead of submitting it again. For long videos, turn off **Wait for Completion** and continue with a Wait node and **Task > Get**, or set **Webhook URL** and use the [SparkRay Trigger](#webhooks).

## Spend safety

Generate and Task > Retry run this guard for every item before anything is created:

| Situation | What the node does | Task created? |
| --- | --- | --- |
| Max Cost above 0, quote within it | Creates the task with `expectedCost` = the quoted `amountUsd` | Yes |
| Worst case above Max Cost (worst case = `max(amountUsd, maxAmountUsd)`) | Fails the item: "could cost up to …, above the limit" | No |
| Quote without a usable amount (missing, empty, zero, negative, not a decimal) | Fails the item: "no usable price" | No |
| Quote failed (for example 503, pricing temporarily unavailable) | A few bounded retries of the free quote, then fails the item | No |
| Max Cost 0 or empty, Allow Any Price off | Fails the item before any API call | No |
| Allow Any Price on | No limit, but a usable quote is still required and sent as `expectedCost` | Yes, if the quote is usable |
| Price went up between quote and create (409) | Fails the item with a price-changed error; never resubmits at a higher price | No |
| Retry of a task whose stored input is gone | Cannot be quoted, so fails the item | No |

**Max Cost per Item (USD)** defaults to $2. Amounts are compared as exact decimals (nano-dollars), never as floating point.

Chat > Message a Model has no quote step: each call is a paid request priced by usage.

## Errors and retries

Errors name the HTTP status, the SparkRay code, the request ID and what to do. With **Continue On Fail** on, a failed item becomes an output item with `error`, `description` and, where known, `taskId`, `httpStatus`, `errorCode`, `requestId` and `spendRefusal`, so one bad item does not stop the others.

| Failure | Meaning | Retried automatically? |
| --- | --- | --- |
| 401 | Key missing, mistyped, revoked or expired | No |
| 403 | The key lacks a permission, or the model / IP is not allowed for it | No |
| 402 | Balance too low, or a spend cap of the key or workspace reached | No |
| 409 | Price changed, or an Idempotency-Key reused for a different request | No |
| 429 rate limit | Too many requests | Yes, honoring `Retry-After` when present |
| 429 too many active tasks | Clears only when a running task finishes | No |
| 500, 502, 503, 504, network errors | Temporary | Yes for reads, quotes, Delete Content and task creation (with its key); no for chat |

Automatic retries are bounded: two retries with exponential backoff (0.5 s base, 8 s cap, jitter). A `Retry-After` over 60 seconds is reported instead of waited for.

**No double charges on a resend.** Every task creation and retry carries an `Idempotency-Key`. SparkRay answers a repeated key with the original task instead of creating a second one. The node derives the key from the execution, the node, the loop pass, the item and the exact request (model, input, quoted amount, webhook URL; uploaded files count by their bytes). So:

- The node's own resends and n8n's **Retry On Fail** reuse the key: a task that was created but whose answer was lost is returned, not created again.
- A changed request (including a new quoted amount) gets a new key.
- A new execution gets new keys. To make a re-run of a whole workflow return the tasks it already created, set **Custom Idempotency Key** to a stable value per item, for example `{{ $json.orderId }}`.

**Re-run only the failed items.** Turn on Continue On Fail, route the output items that have an `error` field (for example with a Filter node) to a place you can review, and feed only those back into the node later. Re-running a whole execution resubmits every item under new keys unless you use a custom key. A task that was created and then failed is returned as-is for its old key; give it a new key to try again, or use **Task > Retry**.

Chat completions are not deduplicated by the API, so a chat request is only resent after a 429 rate limit.

## Webhooks

The **SparkRay Trigger** node receives `task.succeeded`, `task.failed` (covers failed, expired and canceled; read `state`) and `webhook.test` notifications.

1. Add a **SparkRay Trigger** with a **SparkRay (sparkray.ai) Webhook API** credential. Its signing secret is the account webhook signing key (for per-task webhook URLs) or, for an endpoint registered in the SparkRay console, that endpoint's own secret.
2. Use the trigger's Production URL as the **Webhook URL** option of Generate, or register it in the console. The URL must be public HTTPS.

Before the workflow runs, the trigger checks `X-SparkRay-Signature: v1=<hex>`, which is `hex(HMAC-SHA256(secret, "<X-SparkRay-Timestamp>.<raw body>"))`, against the raw request bytes with a constant-time compare. During a secret rotation it also accepts `X-SparkRay-Previous-Signature`. A timestamp more than 300 seconds away (configurable) is rejected. Rejected requests get HTTP 401 and start nothing. The output item is the notification body plus `deliveryId` (from `X-SparkRay-Delivery`).

Treat a notification as a hint: deliveries can repeat, so dedupe on `deliveryId`, and read the authoritative record with **Task > Get** before acting on it. A repeated delivery never re-runs or re-bills a task.

## Instances without community nodes: HTTP Request templates

The [`examples`](examples) folder has workflows that use only built-in nodes:

| File | What it does |
| --- | --- |
| [`http-request-image.json`](examples/http-request-image.json) | Quote (free), check the price in a Code node, then, only when `runPaidStep` is set to true in Settings, create the task with `expectedCost`, poll it and download the image |
| [`http-request-chat.json`](examples/http-request-chat.json) | One chat completion, only when `runPaidStep` is set to true |
| [`http-request-webhook.json`](examples/http-request-webhook.json) | Receives a task notification and re-reads the task with your key before continuing |

Import a file with **Workflow menu > Import from File**, create a **Bearer Auth** credential with your SparkRay key as the token, and select it in the HTTP Request nodes that call `api.sparkray.ai`.

Built-in nodes cannot reliably verify the webhook signature: the Code node may not load the `crypto` module (on self-hosted n8n that needs `NODE_FUNCTION_ALLOW_BUILTIN=crypto`), and re-serialized JSON is not the signed byte sequence. The webhook template therefore uses a notification only for its `taskId` and reads the task again with your own key; a key only sees its own tasks, so a forged ID answers 404. Where you can install this package, use the SparkRay Trigger instead.

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| Credential test fails with 401 | The key is mistyped, revoked or expired. Create a new key in the console. |
| "This API key lacks the read_tasks permission" (or another) | Enable that permission for the key in the console. |
| "Set Max Cost per Item (USD) above 0, or turn on Allow Any Price" | A paid operation needs a limit, or an explicit choice to accept any quoted price. |
| "no usable price" | The quote had no usable amount, so nothing was created. Run again later; if it persists, check the model ID and its parameters with Model > Get Quote. |
| "review the updated price" (409) | The price went up after the quote. Nothing was charged. Run again to quote and check the new price. |
| "use a new idempotency key for a different request" (409) | The same key was used for a different request, often a Custom Idempotency Key that stayed the same while the input changed. |
| "did not finish within the wait time" | The task is still running and billed normally. Use Task > Get with the task ID from the error. |
| "too many active tasks" | Wait for running tasks to finish. |
| Result links fail with 403 or 404 | Links are short-lived. Use Task > Download Output. |

## Development

```bash
npm ci --ignore-scripts
npm run lint      # n8n community node rules
npm test          # builds, then runs the offline unit tests in test/
npm run dev       # starts n8n with this node and rebuilds on change
```

The tests never call the real API; they run the compiled node against in-process fakes.

Use of the models is subject to the [SparkRay terms](https://sparkray.ai/legal/terms) and to the terms of the n8n edition you run.

## License

[MIT](LICENSE)

### Library and prompt workflows

Asset lists, reads and permanently deletes saved files, and reports storage usage. Character (Cast) reads characters and their stable reference assets. Use File → Import URL with a direct public HTTPS media or LoRA link. Prompt → Enhance requires a separate paid rewrite approval and a positive per-item USD limit. It checks the published maximum before sending your prompt. Generation is a separate step.
