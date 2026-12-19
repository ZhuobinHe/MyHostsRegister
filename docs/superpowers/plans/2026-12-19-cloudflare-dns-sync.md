# Cloudflare DNS Sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Synchronize registered IPv4/IPv6 addresses for opt-in whitelisted hostnames to Cloudflare DNS (DNS only) using a global API token, global zone ID, DoH pre-check, and per-whitelist-rule TTL, while always preserving HTTP 200 local D1 registration.

**Architecture:** Add a D1 migration (`0004_cloudflare_sync.sql`) extending `hostname_whitelist` with `sync_cloudflare` and `cloudflare_ttl` and `system_config` with `cloudflare_api_token` and `cloudflare_zone_id`. Implement a standalone `src/cloudflare.ts` module that performs the DoH pre-check and Cloudflare DNS Records API reconciliation (create/update/deduplicate). Invoke it from `src/handlers/register.ts` after writing to `host_records` when `sync_cloudflare === 1`, attaching the result as `cloudflare_sync` in the JSON response.

**Tech Stack:** Cloudflare Workers, TypeScript (strict), D1 SQL migrations, Vitest with `@cloudflare/vitest-pool-workers`, `fetch` (DoH + Cloudflare v4 API).

**Spec:** [2026-12-19-cloudflare-dns-sync-design.md](file:///home/hezhuobin/OtherWorks/MyHostsRegister/docs/superpowers/specs/2026-12-19-cloudflare-dns-sync-design.md)

## Global Constraints

- `hostname_whitelist` gets `sync_cloudflare INTEGER NOT NULL DEFAULT 0 CHECK (sync_cloudflare IN (0, 1))` and `cloudflare_ttl INTEGER NOT NULL DEFAULT 1 CHECK (cloudflare_ttl >= 1)`.
- `system_config` gets `cloudflare_api_token` (default `''`) and `cloudflare_zone_id` (default `''`).
- Cloudflare records are always DNS only (`proxied: false`); `ttl` comes from `hostname_whitelist.cloudflare_ttl` (`1` = Auto).
- DoH pre-check hits `https://cloudflare-dns.com/dns-query?name=<hostname>&type=<A|AAAA>` with `Accept: application/dns-json`; skip CF API only when **exactly 1** matching record equals the normalized target IP.
- Each `(hostname, type)` in Cloudflare keeps at most 1 record (`A` and `AAAA` can coexist); duplicates are deleted.
- Local D1 registration always succeeds with HTTP `200` even if CF sync fails; failures never leak the API token.
- Hostnames with `sync_cloudflare = 0` keep the exact existing `/register` JSON response without `cloudflare_sync`.
- Match repository style (two-space indent, double quotes, semicolons, strict TS, parameterized D1 queries); regenerate `dist/` with `npm run build` and pass `npm run check` (`typecheck` + `test`).

## Review Focus

- **IPv6 canonicalization mismatch:** DoH or Cloudflare returns an expanded/uppercase IPv6 address (e.g. `2001:0db8:0000::1`) while `target.ip` is `2001:db8::1`; both sides must be normalized with `normalizeIp` before comparing.
- **DoH returns multiple matching or mixed records:** DoH returning `[target.ip, otherIp]` must NOT skip CF API, because duplicate cleanup is still required.
- **Existing CF record matches IP but differs in `proxied` or `ttl`:** Must `PATCH` the record to `proxied: false` and the configured `ttl` instead of returning `noop`.
- **Duplicate cleanup partial failure:** If updating/keeping succeeds but deleting one duplicate fails, return `{ status: "failed", reason: ... }` without crashing `/register` or leaking the token.
- **Missing or whitespace-only `cloudflare_api_token` / `cloudflare_zone_id`:** Trimmed to empty string; returns `{ status: "failed", reason: "cloudflare_not_configured" }` without calling DoH or CF API.

---

### Task 1: Database Migration and Config Reading

**Files:**
- Create: `migrations/0004_cloudflare_sync.sql`
- Modify: `src/config.ts`
- Modify: `test/registry.test.ts:8-18` (reset the two new `system_config` keys in `seed()`)

**Interfaces:**
- Produces:
  ```ts
  export interface AppConfig {
    recordTtlSeconds: number;
    registrationEnabled: boolean;
    queryEnabled: boolean;
    maxRecordsPerResponse: number;
    cloudflareApiToken: string;
    cloudflareZoneId: string;
  }
  ```

- [ ] **Step 1: Create `migrations/0004_cloudflare_sync.sql`**

```sql
ALTER TABLE hostname_whitelist
  ADD COLUMN sync_cloudflare INTEGER NOT NULL DEFAULT 0 CHECK (sync_cloudflare IN (0, 1));

ALTER TABLE hostname_whitelist
  ADD COLUMN cloudflare_ttl INTEGER NOT NULL DEFAULT 1 CHECK (cloudflare_ttl >= 1);

INSERT OR IGNORE INTO system_config (key, value) VALUES
  ('cloudflare_api_token', ''),
  ('cloudflare_zone_id', '');
```

- [ ] **Step 2: Update `src/config.ts` to read `cloudflare_api_token` and `cloudflare_zone_id`**

Add `OPTIONAL_KEYS = ["cloudflare_api_token", "cloudflare_zone_id"] as const` alongside `REQUIRED_KEYS`, query both sets in the single `SELECT key, value FROM system_config WHERE key IN (...)` statement, and expose:
- `cloudflareApiToken: (values.cloudflare_api_token ?? "").trim()`
- `cloudflareZoneId: (values.cloudflare_zone_id ?? "").trim()`

Missing optional keys default to `""` without throwing.

- [ ] **Step 3: Reset new config keys in `test/registry.test.ts` `seed()`**

Add to the `UPDATE system_config` batch in `seed()`:
```ts
env.DB.prepare("UPDATE system_config SET value = '' WHERE key IN ('cloudflare_api_token', 'cloudflare_zone_id')"),
```

- [ ] **Step 4: Run `npm run check` to verify migration and config types**

Run: `npm run check`
Expected: `tsc --noEmit` exits 0 and all existing tests in `test/registry.test.ts` pass.

- [ ] **Step 5: Commit**

```bash
git add migrations/0004_cloudflare_sync.sql src/config.ts test/registry.test.ts
git commit -m "feat: add Cloudflare sync schema and config fields"
```

---

### Task 2: Cloudflare DNS Sync Module (`src/cloudflare.ts`)

**Files:**
- Create: `src/cloudflare.ts`
- Create: `test/cloudflare.test.ts`

**Interfaces:**
- Consumes: `normalizeIp` from `./validation`
- Produces:
  ```ts
  export interface CloudflareSyncInput {
    apiToken: string;
    zoneId: string;
    hostname: string;
    ip: string;
    version: 4 | 6;
    ttl: number;
  }

  export interface CloudflareSyncResult {
    status: "synced" | "skipped" | "failed";
    action?: "created" | "updated" | "noop";
    deleted?: number;
    reason?: string;
  }

  export async function syncCloudflareDnsRecord(input: CloudflareSyncInput): Promise<CloudflareSyncResult>;
  ```

- [ ] **Step 1: Write unit tests in `test/cloudflare.test.ts`**

Use `vi.spyOn(globalThis, "fetch")` and `vi.restoreAllMocks()` in `afterEach`. Cover:
1. Missing/blank `apiToken` or `zoneId` returns `{ status: "failed", reason: "cloudflare_not_configured" }` with zero `fetch` calls.
2. DoH returns exactly 1 matching `A` record (and matching normalized `AAAA` record like `2001:0db8::1` vs `2001:db8::1`) → returns `{ status: "skipped", reason: "dns_up_to_date" }`, never calls `api.cloudflare.com`.
3. DoH returns 2 answers including target IP → proceeds to CF API and deletes the duplicate record.
4. DoH fetch throws or returns non-200 → falls through to CF API.
5. CF has 0 records → `POST`s `{ type, name, content: ip, ttl, proxied: false }` and returns `{ status: "synced", action: "created", deleted: 0 }`.
6. CF has 1 record with matching IP, `proxied: false`, and matching `ttl` → returns `{ status: "skipped", action: "noop", deleted: 0, reason: "already_synced" }` without `PATCH`/`DELETE`.
7. CF has 1 record with matching IP and `proxied: false` but different `ttl` (or `proxied: true`) → `PATCH`es with `{ type, name, content: ip, ttl, proxied: false }` and returns `{ status: "synced", action: "updated", deleted: 0 }`.
8. CF has 3 records (one already matching IP, `proxied: false`, `ttl`; two others) → keeps the matching one (no `PATCH`) and `DELETE`s the other 2, returning `{ status: "synced", action: "noop", deleted: 2 }`.
9. CF has 2 records where neither matches target IP → updates the newest (`modified_on` descending) via `PATCH` and `DELETE`s the older one, returning `{ status: "synced", action: "updated", deleted: 1 }`.
10. CF API returns HTTP 403 or `success: false` (or partial `DELETE` failure) → returns `{ status: "failed", reason: ... }` and never includes `apiToken` in `reason`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run test/cloudflare.test.ts`
Expected: FAIL (cannot resolve `../src/cloudflare`).

- [ ] **Step 3: Implement `src/cloudflare.ts`**

Implement `syncCloudflareDnsRecord(input: CloudflareSyncInput): Promise<CloudflareSyncResult>`:
- Validate `apiToken.trim()` and `zoneId.trim()`; return `{ status: "failed", reason: "cloudflare_not_configured" }` if empty.
- Map `version`: `4` → `{ recordType: "A", dnsType: 1 }`, `6` → `{ recordType: "AAAA", dnsType: 28 }`.
- Helper `dohMatchesSingleIp(hostname, recordType, dnsType, targetIp, targetVersion)`:
  - `GET https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=${recordType}` with `Accept: application/dns-json`.
  - Filter `Answer` entries where `entry.type === dnsType` and `normalizeIp(entry.data)` has `version === targetVersion`.
  - Return `true` only if `normalized.length === 1 && normalized[0] === targetIp`. Return `false` on any error or non-OK response.
- Query CF: `GET https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/dns_records?type=${recordType}&name=${encodeURIComponent(hostname)}` with `Authorization: Bearer ${apiToken}`.
- Reconcile:
  - 0 records: `POST` create with `{ type: recordType, name: hostname, content: targetIp, ttl: input.ttl, proxied: false }`.
  - ≥1 records: sort by `modified_on` descending (missing treated as oldest); prefer keeping a record whose `normalizeIp(r.content)?.ip === targetIp && r.proxied === false && r.ttl === input.ttl`, else a record whose `normalizeIp(r.content)?.ip === targetIp && r.proxied === false`, else index `0`.
  - If kept record already matches IP, `proxied: false`, and `ttl`, `action = "noop"`; else `PATCH .../dns_records/${kept.id}` with `{ type: recordType, name: hostname, content: targetIp, ttl: input.ttl, proxied: false }`, `action = "updated"`.
  - `DELETE .../dns_records/${rec.id}` for every other record in the list, counting `deleted`.
  - If `action === "noop" && deleted === 0`, return `{ status: "skipped", action: "noop", deleted: 0, reason: "already_synced" }`.
  - Otherwise return `{ status: "synced", action, deleted }`.
- Wrap CF API errors so `reason` is a concise error string (e.g. `cloudflare_http_${status}`, `cloudflare_api_error`, or sanitized error code/message) never containing `apiToken`. Use `AbortSignal.timeout(5000)` on outbound fetches.

- [ ] **Step 4: Run unit tests to verify they pass**

Run: `npx vitest run test/cloudflare.test.ts`
Expected: PASS (all 10+ cases green).

- [ ] **Step 5: Commit**

```bash
git add src/cloudflare.ts test/cloudflare.test.ts
git commit -m "feat: add Cloudflare DNS sync module with DoH pre-check"
```

---

### Task 3: Integrate Sync into `/register` and Regenerate Build Artifacts

**Files:**
- Modify: `src/handlers/register.ts`
- Modify: `test/registry.test.ts`
- Regenerate: `dist/` (via `npm run build`)

**Interfaces:**
- Consumes: `readConfig` from `../config`, `syncCloudflareDnsRecord` and `CloudflareSyncResult` from `../cloudflare`
- Produces:
  - When `whitelist.sync_cloudflare === 0`: unchanged JSON `{ hostname, type, ip, expires_at }`.
  - When `whitelist.sync_cloudflare === 1`: JSON `{ hostname, type, ip, expires_at, cloudflare_sync: CloudflareSyncResult }`.

- [ ] **Step 1: Add integration tests in `test/registry.test.ts`**

Add a `describe("cloudflare dns sync", ...)` block testing:
1. Default whitelist row (`sync_cloudflare = 0`): `/register?hostname=home-nas&ip=203.0.113.10` returns 200 without a `cloudflare_sync` property and does not invoke `fetch`.
2. Enabled row (`sync_cloudflare = 1, cloudflare_ttl = 120`) with matching single DoH record: returns 200 with `cloudflare_sync: { status: "skipped", reason: "dns_up_to_date" }`.
3. Enabled row with CF record creation: DoH returns empty, CF `GET` returns `[]`, CF `POST` receives `ttl: 120` and `proxied: false`, response has `cloudflare_sync: { status: "synced", action: "created", deleted: 0 }`.
4. Enabled row with missing `cloudflare_api_token` / `cloudflare_zone_id`: `/register` still returns HTTP `200`, record is saved in `host_records` (verified by `/resolve`), and response has `cloudflare_sync: { status: "failed", reason: "cloudflare_not_configured" }`.

- [ ] **Step 2: Run new integration tests to verify they fail**

Run: `npx vitest run test/registry.test.ts -t "cloudflare dns sync"`
Expected: FAIL (`cloudflare_sync` missing from response).

- [ ] **Step 3: Update `src/handlers/register.ts`**

- Add `sync_cloudflare: number; cloudflare_ttl: number;` to `WhitelistRow`.
- Select `w.sync_cloudflare, w.cloudflare_ttl` in the whitelist SQL query.
- After upserting into `host_records`, build the base response object `{ hostname, type, ip, expires_at }`.
- If `whitelist.sync_cloudflare === 1`, call:
  ```ts
  const cloudflareSync = await syncCloudflareDnsRecord({
    apiToken: config.cloudflareApiToken,
    zoneId: config.cloudflareZoneId,
    hostname,
    ip: target.ip,
    version: target.version,
    ttl: whitelist.cloudflare_ttl,
  });
  return json({ ...payload, cloudflare_sync: cloudflareSync });
  ```
- Otherwise return `json(payload)` unchanged.

- [ ] **Step 4: Run `npm run check` and `npm run build`**

Run: `npm run check`
Expected: typecheck passes and all tests in `test/cloudflare.test.ts` and `test/registry.test.ts` pass.

Run: `npm run build`
Expected: `dist/` regenerated cleanly via wrangler dry run.

- [ ] **Step 5: Commit**

```bash
git add src/handlers/register.ts test/registry.test.ts dist/
git commit -m "feat: sync registered IPs to Cloudflare DNS for enabled hosts"
```

---

## Self-Review Check
- Spec coverage: D1 migration (`0004_cloudflare_sync.sql`), `system_config` token + zone_id, `hostname_whitelist` `sync_cloudflare` + `cloudflare_ttl`, DoH pre-check, DNS-only (`proxied: false`), single-record deduplication per `(hostname, type)`, HTTP 200 on sync failure with `cloudflare_sync` field, unchanged response when disabled, test coverage, and `dist/` regeneration are all covered.
- Type consistency: `CloudflareSyncInput`, `CloudflareSyncResult`, `syncCloudflareDnsRecord`, `AppConfig.cloudflareApiToken`, `AppConfig.cloudflareZoneId`, `sync_cloudflare`, and `cloudflare_ttl` match across all 3 tasks.
- Scope: Clean 3-task plan directly matching the approved design doc.
