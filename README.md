# Host IP Registry

一个部署在 Cloudflare Workers + D1 上的轻量个人公网 IP 注册中心。它支持 IPv4/IPv6 独立注册、TTL 逻辑过期、主机白名单、按用户授权、TXT/JSON 查询和一个无框架 Web 控制台。

实现遵循 [SPEC.md](./SPEC.md)，但按项目当前要求做了一项明确调整：`auth_users.password` 直接存储明文密码，不使用密码哈希。请严格限制 D1 Dashboard、备份和 Cloudflare 账号的访问权限，并始终通过 HTTPS 使用服务。

## API

所有请求（包括页面和静态资源）都需要 HTTP Basic Auth。

页面和静态资源的 `401` 认证响应使用 HTML，避免浏览器在首次登录时启用 JSON 查看器、将登录后的控制台误当作 JSON。API 的认证错误继续按接口约定返回 JSON 或空 TXT。

| Method | Path | 说明 |
|---|---|---|
| `GET` | `/` | Web 操作控制台 |
| `GET` | `/ip` | 直接以纯文本返回当前请求的来源 IP |
| `POST` | `/register?hostname=home-nas` | 用 `CF-Connecting-IP` 注册来源地址，或通过可选参数 `&ip=...` 手工指定 IP |
| `GET` | `/resolve?hostname=home-nas&type=v4&output=txt` | 查询单条记录 |
| `GET` | `/records?type=all&output=txt` | 查询全部有效记录（含未过期的历史 IP，带 `.old` 后缀） |

`resolve` 的 `type` 必须是 `v4` 或 `v6`。`records` 的 `type` 默认为 `all`。两个查询接口的 `output` 默认为 `txt`，也可设为 `json`。

`/ip` 从 Cloudflare 提供的 `CF-Connecting-IP` 读取来源地址，支持 IPv4/IPv6，响应类型为 `text/plain; charset=utf-8`，正文仅包含 IP（无 JSON 包装和换行），并禁止缓存。该接口同样需要 Basic Auth，不受注册和记录查询开关影响，也不会写入主机记录。来源 IP 缺失或无效时返回 `400` 和空正文；其他错误也返回空正文。

## 前置条件

- Node.js 20 或更高版本
- npm
- 一个 Cloudflare 账号（免费计划即可）
- 首次创建/部署云资源时运行 `npx wrangler login`

## 本地开发

安装锁定依赖：

```bash
npm ci
```

创建本地 D1 schema：

```bash
npx wrangler d1 migrations apply host-ip-registry --local
```

向本地数据库写入账号、白名单和权限。下面的密码仅为示例：

```bash
npx wrangler d1 execute host-ip-registry --local --command \
  "INSERT INTO auth_users (username, password) VALUES ('admin', 'change-me');"

npx wrangler d1 execute host-ip-registry --local --command \
  "INSERT INTO hostname_whitelist (hostname, enabled, allow_ipv4, allow_ipv6) VALUES ('home-nas', 1, 1, 1);"

npx wrangler d1 execute host-ip-registry --local --command \
  "INSERT INTO user_host_permissions (user_id, hostname) SELECT id, 'home-nas' FROM auth_users WHERE username = 'admin';"
```

启动本地 Worker：

```bash
npm run dev
```

Wrangler 本地请求通常没有真实 Cloudflare 边缘注入的 `CF-Connecting-IP`。测试注册接口时可显式添加该请求头：

```bash
curl -u admin:change-me -X POST \
  -H 'CF-Connecting-IP: 203.0.113.10' \
  'http://localhost:8787/register?hostname=home-nas'
```

## Cloudflare 部署

先生成可审查、可提交的 Worker 编译产物：

```bash
npm run build
```

构建结果位于 `dist/index.js`，对应 source map 位于 `dist/index.js.map`。静态页面继续由 `public/` 目录通过 Workers Static Assets 上传，不会内联到 Worker bundle。

### 1. 创建 D1 数据库

```bash
npx wrangler d1 create host-ip-registry
```

将命令返回的 `database_id` 填入 `wrangler.jsonc`，替换 `REPLACE_WITH_YOUR_D1_DATABASE_ID`。

### 2. 应用远端 Migration

```bash
npx wrangler d1 migrations apply host-ip-registry --remote
```

Migration 会创建 `system_config`、`auth_users`、`hostname_whitelist`、`user_host_permissions`、`host_records` 和 `host_record_history` 六张表，并写入默认系统配置。

### 3. 初始化用户和主机权限

推荐在 Cloudflare Dashboard 的 D1 SQL Console 中执行以下 SQL，避免密码出现在 shell 历史中：

```sql
INSERT INTO auth_users (username, password)
VALUES ('admin', 'replace-with-a-long-password');

INSERT INTO hostname_whitelist
  (hostname, enabled, allow_ipv4, allow_ipv6)
VALUES
  ('home-nas', 1, 1, 1);

INSERT INTO user_host_permissions (user_id, hostname)
SELECT id, 'home-nas'
FROM auth_users
WHERE username = 'admin';
```

如果使用命令行，也可执行 `npx wrangler d1 execute host-ip-registry --remote --file ./your-private-seed.sql`。不要提交包含真实密码的 seed 文件。

### 4. 部署 Worker

```bash
npm run deploy
```

如需明确使用仓库中已生成的编译入口部署：

```bash
npm run deploy:dist
```

两个部署命令都会读取 `wrangler.jsonc` 中的 D1 和 Static Assets bindings；前者从 TypeScript 源码即时构建，后者使用 `dist/index.js`。

部署后，Cloudflare 会在边缘为注册请求提供可信的 `CF-Connecting-IP`。不要在 Worker 前增加会让客户端直接控制该请求头的非 Cloudflare 入口。

### 5. 自定义域名

在 Cloudflare Dashboard 中打开对应 Worker，进入 **Settings → Domains & Routes**，添加已托管在同一账号中的自定义域名或 Route。保持 HTTPS 开启；本项目不支持明文 HTTP 凭据传输。

## 调用示例

```bash
# 获取当前请求的来源 IP
curl -u admin:your-password 'https://registry.example.com/ip'

# 注册当前连接对应的 IP
curl -u admin:your-password -X POST \
  'https://registry.example.com/register?hostname=home-nas'

# 极简 IPv4 查询（默认 TXT）
curl -u admin:your-password \
  'https://registry.example.com/resolve?hostname=home-nas&type=v4'

# JSON IPv6 查询
curl -u admin:your-password \
  'https://registry.example.com/resolve?hostname=home-nas&type=v6&output=json'

# 所有有效记录
curl -u admin:your-password \
  'https://registry.example.com/records?type=all&output=json'
```

## 业务配置

所有业务配置都在 D1 的 `system_config` 表中，更改后对后续请求生效：

| Key | 默认值 | 作用 |
|---|---:|---|
| `record_ttl_seconds` | `3600` | 注册记录有效期（秒） |
| `registration_enabled` | `true` | 是否允许注册 |
| `query_enabled` | `true` | 是否允许查询 |
| `max_records_per_response` | `1000` | `/records` 最大返回条数 |
| `cloudflare_api_token` | `''` | 可选：Cloudflare DNS 同步使用的全局 API Token（需目标 Zone 的 `DNS:Edit` 权限） |
| `cloudflare_zone_id` | `''` | 可选：Cloudflare DNS 同步使用的全局 Zone ID |

示例：

```sql
UPDATE system_config SET value = '7200' WHERE key = 'record_ttl_seconds';
UPDATE system_config SET value = 'false' WHERE key = 'registration_enabled';
```

记录通过查询条件进行逻辑过期。无需 Cron Trigger；如需回收旧行，可偶尔在 D1 Console 执行：

```sql
DELETE FROM host_records WHERE expires_at <= unixepoch();
DELETE FROM host_record_history WHERE expires_at <= unixepoch();
```

### Cloudflare DNS 同步

可为 `hostname_whitelist` 中的指定规则（精确域名或 `*` 通配符）开启 Cloudflare DNS 同步。注册 IP（`POST /register`）时会同时将对应 IPv4（`A`）或 IPv6（`AAAA`）记录同步到 Cloudflare（始终保持 DNS only，`proxied: false`）。

启用步骤：

1. 先应用最新 D1 Migration（包含 `migrations/0004_cloudflare_sync.sql`）。
2. 在 `system_config` 配置全局 `cloudflare_api_token` 和 `cloudflare_zone_id`（Token 仅需目标 Zone 的 `DNS:Edit` 权限；请妥善保管并严格限制 D1 访问权限）。
3. 在 `hostname_whitelist` 开启 `sync_cloudflare = 1`，并按需设置 `cloudflare_ttl`（`1` 表示 `Auto`，其他正整数表示秒数）。

```sql
UPDATE system_config SET value = '<your-cf-api-token>' WHERE key = 'cloudflare_api_token';
UPDATE system_config SET value = '<your-cf-zone-id>' WHERE key = 'cloudflare_zone_id';

UPDATE hostname_whitelist
   SET sync_cloudflare = 1,
       cloudflare_ttl = 120
 WHERE hostname = 'home.example.com';
```

同步行为：

- **DoH 预解析**：先通过 `https://cloudflare-dns.com/dns-query` 查询当前域名的 `A`/`AAAA`；仅当恰好返回 1 条且规范化后与目标 IP 一致时跳过 Cloudflare API 调用。
- **单条去重**：同一 `hostname` 的 `A` 和 `AAAA` 可同时存在，但每种类型在 Cloudflare 仅保留最新一条，多余同类型记录会被删除；若现有单条记录已匹配目标 IP、`proxied: false` 且 TTL 一致则跳过写入。
- **本地注册优先**：本地 D1 写入始终优先；即使 Cloudflare 同步失败（如未配置 Token/Zone ID、网络错误或 API 报错），`/register` 仍返回 HTTP `200`，并在响应 JSON 中附带 `cloudflare_sync` 字段：
  - `status`: `"synced"` | `"skipped"` | `"failed"`
  - `action`（可选）: `"created"` | `"updated"` | `"noop"`
  - `deleted`（可选）: 清理的重复记录条数
  - `reason`（可选）: 跳过或失败原因（不包含 API Token）
- 未开启同步（`sync_cloudflare = 0`）的域名不会发起外部请求，响应 JSON 也不包含 `cloudflare_sync` 字段。

## 测试与检查

```bash
npm run typecheck
npm test
npm run check
```

自动化测试运行在 Cloudflare Workers 本地运行时，并使用隔离的本地 D1。覆盖认证、禁用用户、控制台保护、IPv4/IPv6 注册、重复刷新、白名单与用户权限、业务开关、过期过滤、TXT/JSON 输出、排序、记录上限和错误响应。

可在不部署的情况下验证 Wrangler 是否能完成打包：

```bash
npx wrangler deploy --dry-run
```

## 实现说明

- 基础注册与查询只依赖 Cloudflare Workers、D1 和 Workers Static Assets，不使用 KV、R2 或 Durable Objects；仅在 `hostname_whitelist.sync_cloudflare = 1` 时按需调用 DoH 与 Cloudflare DNS API。
- API SQL 全部使用参数绑定。
- 动态响应和认证页面均设置 `Cache-Control: no-store`。
- 查询会过滤已过期记录以及已禁用/删除白名单对应的记录。
- `POST /register` 会在 `host_record_history` 中按 `(hostname, ip_version)` 维度保留最近 10 条去重后的 IP 记录（重复 IP 会刷新 `updated_at` 和 `expires_at`）。`GET /records` 会将仍在有效期内且非当前生效 IP 的历史记录一并输出，并将 hostname 加上 `.old` 后缀（`/resolve` 仍只返回当前生效 IP）；`.old` 记录与当前记录共享 `max_records_per_response` 上限。
- `hostname_whitelist.hostname` 支持 `*` 域名通配（例如 `*.example.com`），多条规则同时匹配时优先使用更具体的规则。
- `user_host_permissions.hostname` 支持配置为 `*`，用于授权指定用户上报所有已启用的 `hostname_whitelist` 主机名（仍受白名单启用状态与 IPv4/IPv6 限制）。
- `max_records_per_response` 在代码中另有 `10000` 的安全上限，避免误配置产生无界响应。
- TXT 查询错误只返回状态码和空 Body，防止脚本把错误文字误认为 IP。
