# Private image edge delivery

Bind `ASSETS` to the existing private `paintopia-assets` R2 bucket. Keep R2 public access disabled.
Set a random `MEDIA_SIGNING_KEY` Worker secret and the identical `PAINTOPIA_MEDIA_SIGNING_KEY` API secret. Set `PAINTOPIA_MEDIA_EDGE_URL` to the deployed HTTPS Worker URL. Without both API variables the existing authenticated R2 delivery remains active.

The application checks asset/gallery access before issuing a 120-second HMAC URL. The Worker verifies every request **before** looking in Cache API, including cache hits. Allowed image keys are `thumbnails/*.webp`, `(temporary|pending|permanent)/<user>/<image>.(png|jpg|jpeg|webp|gif)` and `gallery/<image>.(png|jpg|jpeg|webp|gif)`. Every URL carries a `mimeType` (`image/png|jpeg|webp|gif`); the HMAC payload is `key\nexpires\nmimeType\ndownload` (empty download when absent), and the Worker serves exactly that Content-Type. Import bundles and configuration backups remain blocked. Original downloads put the attachment filename in the signature's last line; HEAD and single-byte-range requests are supported. Internal cache lifetime is one day; browser lifetime is bounded by the URL's remaining lifetime (maximum 60 seconds). Previously issued URLs can remain usable for at most 120 seconds after unsharing/deletion. No new URL is issued once access is revoked. Keys must be immutable; version the key or purge cache if bytes change.

Set `observability.enabled = false` to avoid persisting signed query URLs. Do not add signing keys to wrangler config or Git. Deployment requires an authorized Cloudflare account and the production API environment configuration. Verify unsigned, tampered, and expired requests return 403; then verify an authenticated thumbnail returns WebP. Deploying a Worker alone does not enable application delivery.

## Deploying signature or path changes

The API and Worker must agree on the signature payload. For a payload change, first deploy a temporary Worker that also accepts the previous payload, then deploy the API, wait until URLs signed by the old API have expired (at most 300 seconds), and finally deploy the strict Worker from this directory. The 2026-11-30 mimeType change was rolled out this way.

### Path changes

Pushing the application to GitHub or deploying Vercel does not deploy this Worker. When the API starts signing a new object prefix, deploy the matching Worker before enabling that API change:

```sh
npm --workspace @paintopia/api test -- tests/media-edge.test.ts
npx wrangler deploy --config infra/cloudflare/media-worker/wrangler.jsonc
```

Verify a fresh download from both creation and assets: the final response must return the original image with `Content-Disposition: attachment`, while unsigned requests must still return 403. Re-enter through the application to obtain a fresh signature; reloading an expired media URL is not a valid check.

## API 保活定时任务（Cron Trigger）

`wrangler.jsonc` 配置了 `*/5 * * * *` 定时触发器，Worker 的 `scheduled` 处理器每 5 分钟向 `https://paintopia.b1mango.cc/api/health` 发送一次 `GET` 请求，用于降低 Vercel API 函数的冷启动概率。`/api/health` 不访问数据库，因此保活请求不会唤醒处于挂起状态的 Neon 实例。

部署包含定时任务的 Worker：

```sh
npm --workspace @paintopia/api test -- tests/media-edge.test.ts
npx wrangler deploy --config infra/cloudflare/media-worker/wrangler.jsonc
```

部署后验证：

1. 在 Cloudflare Dashboard → Workers & Pages → `paintopia-media` → **Settings → Triggers → Cron Triggers** 确认已出现 `*/5 * * * *`。
2. 等待超过 5 分钟（或通过 Cloudflare Dashboard 手动触发一次 Cron）后，查看触发记录是否为成功状态，并在浏览器或终端请求 `/api/health` 观察响应头 `Server-Timing`：温热实例应只包含 `db;dur=0, app;dur=...`，不再反复出现 `cold;desc="1"`。
3. 无需新增任何 Worker 密钥或环境变量；仍保持 `observability.enabled = false`。
