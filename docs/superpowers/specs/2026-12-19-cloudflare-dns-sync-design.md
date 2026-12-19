# Cloudflare DNS 同步设计文档

## 意图与背景
为指定的 `hostname` 开启 Cloudflare DNS 同步后，在调用 `/api/register` 注册 IP 时，除写入本地 D1 `host_records` 外，同步更新 Cloudflare 托管的对应域名解析记录，保证同一 `hostname` 下 `A`（IPv4）和 `AAAA`（IPv6）各自最多只保留最新一条记录（两者可同时存在）。

## 目标、非目标与约束
- **目标**
  - 按白名单规则（精确域名或 `*` 通配符）控制哪些 `hostname` 触发 Cloudflare DNS 同步。
  - 在 `system_config` 中全局配置 `cloudflare_api_token` 和 `cloudflare_zone_id`。
  - 注册时先通过 DoH（`https://cloudflare-dns.com/dns-query`）查询当前域名的 `A`/`AAAA` 解析结果；仅当恰好返回 1 条且与目标 IP 一致时跳过 CF API 更新。
  - CF 侧记录保持 DNS only（`proxied: false`），并在存在多条同类型记录时清理多余记录，只保留最新一条。
  - 本地 D1 写入始终优先：CF 同步失败时 `/api/register` 仍返回 HTTP `200`，并在响应 JSON 中透出同步结果与原因。
- **非目标**
  - 不支持将 `hostname` 映射到不同名称的 CF 域名。
  - 不支持多 CF 账号 / 多 Token / 多 Zone 动态路由。
  - 不在管理页面（`public/`）增加 Cloudflare 配置表单（通过 D1 SQL 配置即可）。
- **约束**
  - Cloudflare 域名记录均为 DNS only（`proxied: false`）。
  - Token 仅需目标 Zone 的 `DNS:Edit` 权限，不依赖 `Zone:Read`。
  - 保留现有 `no-store` 响应、Basic Auth 鉴权及参数化 D1 查询规范。
  - 未开启同步的 `hostname` 保持原有 `/api/register` 响应结构不变。

## 方案选型（Approaches）
1. **方案 A（未选）**：`hostname_whitelist` 加开关 + `system_config` 存全局 Token + 调用 `GET /zones?name=...` 自动查找 Zone ID。优点是免填 Zone ID；缺点是需要额外授予 `Zone:Read` 权限并多一次 Zone 查询 API 调用。
2. **方案 B（已选）**：`hostname_whitelist` 加开关 + `system_config` 同时配置全局 `cloudflare_api_token` 和 `cloudflare_zone_id`。优点是配置集中、Token 权限收窄至 `DNS:Edit`、跳过 Zone 查询；缺点是需要预先在 D1 填入 Zone ID（在单 Zone 场景下完全可接受）。

## 具体设计

### 1. 数据库迁移（`migrations/0004_cloudflare_sync.sql`）
- `hostname_whitelist` 新增两列：
  ```sql
  ALTER TABLE hostname_whitelist
    ADD COLUMN sync_cloudflare INTEGER NOT NULL DEFAULT 0 CHECK (sync_cloudflare IN (0, 1));
  ALTER TABLE hostname_whitelist
    ADD COLUMN cloudflare_ttl INTEGER NOT NULL DEFAULT 1 CHECK (cloudflare_ttl >= 1);
  ```
  其中 `cloudflare_ttl = 1` 在 Cloudflare API 中表示 `Auto`，其他正整数表示秒数（如 `60`、`120`、`300`）。
- `system_config` 新增两个全局配置项（使用 `INSERT OR IGNORE`，避免覆盖已有值）：
  - `cloudflare_api_token`: 默认 `''`
  - `cloudflare_zone_id`: 默认 `''`

### 2. 配置读取（`src/config.ts`）
- 在 `AppConfig` 中增加：
  - `cloudflareApiToken: string`
  - `cloudflareZoneId: string`
- 读取 `system_config` 时同时查询这两个 key，缺失时默认为空字符串（做 `trim()`），不阻断现有注册/查询逻辑。

### 3. Cloudflare 同步模块（`src/cloudflare.ts`）
导出 `syncCloudflareDnsRecord(config, hostname, ip, version, ttl)`，返回结构化结果：
```ts
export interface CloudflareSyncResult {
  status: "synced" | "skipped" | "failed";
  action?: "created" | "updated" | "noop";
  deleted?: number;
  reason?: string;
}
```
执行步骤：
1. **前置检查配置**：若 `cloudflareApiToken` 或 `cloudflareZoneId` 为空，直接返回 `{ status: "failed", reason: "cloudflare_not_configured" }`。
2. **DoH 预解析**：请求 `https://cloudflare-dns.com/dns-query?name=<hostname>&type=<A|AAAA>`（带 `Accept: application/dns-json`）。
   - 解析 `Answer` 中类型匹配（`A=1` / `AAAA=28`）的记录，并用现有 `normalizeIp` 规范化 IP。
   - 若恰好有 **1 条** 且等于目标 `ip`，直接返回 `{ status: "skipped", reason: "dns_up_to_date" }`。
   - 若 DoH 请求失败、响应异常、无记录、多于 1 条或 IP 不一致，继续执行 CF API 同步。
3. **查询 CF 现有记录**：调用 `GET https://api.cloudflare.com/client/v4/zones/{zone_id}/dns_records?type={A|AAAA}&name={hostname}`（携带 `Authorization: Bearer <token>`）。
4. **确保仅保留一条记录并设为目标 IP**：
   - **0 条**：`POST` 创建 `{ type, name: hostname, content: ip, ttl, proxied: false }`，返回 `{ status: "synced", action: "created", deleted: 0 }`。
   - **≥1 条**：
     - 优先选择规范化后 `content === ip` 且 `proxied === false` 的记录作为保留项；若无，则选择第一条记录（按 `modified_on` 倒序优先）作为保留项。
     - 若保留项已满足 `content === ip`、`proxied === false` 且 `record.ttl === ttl`，跳过写入（`action = "noop"`）；否则调用 `PATCH`（或 `PUT`）将其更新为 `{ type, name: hostname, content: ip, ttl, proxied: false }`（`action = "updated"`）。
     - 对其余所有同类型记录逐条调用 `DELETE .../dns_records/{record_id}` 清理重复项，统计 `deleted`。
     - 若没有发生写入且没有删除任何记录，返回 `{ status: "skipped", action: "noop", deleted: 0, reason: "already_synced" }`；否则返回 `{ status: "synced", action, deleted }`。
5. **异常处理**：任何网络错误、非 2xx HTTP 状态、CF 返回 `success: false` 或 JSON 解析异常均被捕获，返回 `{ status: "failed", reason: "..." }`（错误详情中不得包含 API Token）。

### 4. 注册接口集成（`src/handlers/register.ts`）
- 白名单查询 SQL 增加 `w.sync_cloudflare, w.cloudflare_ttl`。
- 在写入 D1 `host_records` 之后：
  - 若 `whitelist.sync_cloudflare === 1`，调用 `syncCloudflareDnsRecord(..., whitelist.cloudflare_ttl)` 并将返回值以 `cloudflare_sync` 字段加入 JSON 响应。
  - 若 `whitelist.sync_cloudflare === 0`，不调用 DoH/CF API，响应 JSON 保持原有 4 个字段不变。

### 5. 测试覆盖（`test/registry.test.ts`）
使用 mock `fetch` 验证以下场景：
- `sync_cloudflare = 0` 时不发起 DoH/CF 请求，响应无 `cloudflare_sync` 字段。
- DoH 恰好返回 1 条相同 IP 时跳过 CF API，`status: "skipped"`。
- DoH 返回不同 IP / 多条 IP / 请求失败时，继续调用 CF API 完成创建或更新。
- CF 无记录时 `POST` 创建（`proxied: false`，且 `ttl` 使用 `hostname_whitelist.cloudflare_ttl`）。
- CF 有多条同类型记录时，更新/保留 1 条并 `DELETE` 其余重复记录；IPv4（`A`）和 IPv6（`AAAA`）互不影响。
- CF 单条记录 IP 相同但 `ttl` 与配置不一致时，触发更新同步新 `ttl`。
- 未配置 Token/Zone ID 或 CF API 返回错误时，`/api/register` 仍返回 200 且 `cloudflare_sync.status === "failed"`。

## 留给实现阶段的细节
- DoH 与 CF API 请求可设置合理的超时或依赖 Worker 运行时默认行为（如使用 `AbortSignal.timeout`）。
- `PATCH` 更新单条 CF 记录时的具体错误信息裁剪格式。
