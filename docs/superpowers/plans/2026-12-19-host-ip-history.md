# Host IP 历史记录与 `.old` 输出实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 `/register` 注册 IP 时按 `(hostname, ip_version)` 维度保存最近 10 条去重后的历史 IP 记录，并在 `/records` 查询时将未过期且非当前的有效历史 IP 以 `hostname.old` 后缀一并输出。

**Architecture:** 新增独立 D1 表 `host_record_history`（无白名单外键以兼容通配符），在 `handleRegister` 中使用 `env.DB.batch()` 原子执行主表更新、历史表 `UPSERT` 与按 `(hostname, ip_version)` 裁剪至 10 条；在 `handleRecords` 中通过 `UNION ALL` 合并当前有效记录与排除当前 IP 后的有效历史记录，统一排序并应用 `max_records_per_response` 上限。

**Tech Stack:** TypeScript (strict), Cloudflare Workers, D1 (SQLite), Vitest (`@cloudflare/vitest-plugin`).

**Spec:** [docs/superpowers/specs/2026-12-19-host-ip-history-design.md](../specs/2026-12-19-host-ip-history-design.md)

## Global Constraints

- 保持现有两空格缩进、双引号、分号、ES module 导入与严格 TypeScript 风格。
- `host_record_history` **不**对 `hostname_whitelist` 建立外键（兼容通配符白名单）。
- 所有 SQL 使用参数化查询。
- 不修改 `/resolve` 接口、Web 控制台 UI、Basic Auth、`no-store` 缓存头与 Cloudflare DNS 同步逻辑。
- 完成后需重新生成 `dist/`（`npm run build`）并通过 `npm run check`。

## Review Focus

- **当前 IP 不得重复输出为 `.old`**：设备 IP 从 A → B → A 切换后，`/records` 仅输出 `host A` 和 `host.old B`，不得出现 `host.old A`。
- **同 IP 重复注册必须去重并刷新有效期**：重复注册同一 IP 仅保留一行历史记录，且 `updated_at` 与 `expires_at` 被刷新。
- **超过 10 条时按 `updated_at DESC, ip_address ASC` 裁剪**：同一 `(hostname, ip_version)` 最多保留 10 条历史记录（含当前 IP），最旧的被删除。
- **IPv4 与 IPv6 各自独立保留 10 条**：IPv4 连续注册超过 10 个不同 IP 时，不影响同 hostname 下 IPv6 的历史记录。
- **过期与禁用白名单过滤**：已过期的历史记录、或所属 raw hostname 在 `hostname_whitelist` 中被禁用的历史记录，均不得出现在 `/records` 中；同时验证 `max_records_per_response` 限制作用于合并后的结果。

---

### Task 1: 新增 `host_record_history` 迁移与 `/register` 原子写入/裁剪

**Files:**
- Create: `migrations/0005_host_record_history.sql`
- Modify: `src/handlers/register.ts`
- Modify: `test/registry.test.ts` (在 `seed()` 中增加 `DELETE FROM host_record_history`，并新增历史写入、去重、裁剪、v4/v6 独立上限测试)

**Interfaces:**
- Consumes: `env.DB` (`D1Database`), `config.recordTtlSeconds`, `hostname`, `target.version`, `target.ip`, `now`, `expiresAt`.
- Produces: SQLite 表 `host_record_history (hostname TEXT, ip_version INTEGER, ip_address TEXT, updated_at INTEGER, expires_at INTEGER, PRIMARY KEY (hostname, ip_version, ip_address))`，及索引 `idx_host_record_history_lookup`、`idx_host_record_history_expires_at`。

- [ ] **Step 1: 创建迁移文件 `migrations/0005_host_record_history.sql`**

内容按设计文档创建 `host_record_history` 表（`ip_version CHECK (ip_version IN (4, 6))`，无外键）及两个索引：
- `idx_host_record_history_lookup ON host_record_history(hostname, ip_version, updated_at DESC)`
- `idx_host_record_history_expires_at ON host_record_history(expires_at)`

- [ ] **Step 2: 更新 `test/registry.test.ts` 的 `seed()` 并编写失败测试**

在 `seed()` 的 `env.DB.batch([...])` 中加入 `env.DB.prepare("DELETE FROM host_record_history")`。
新增 `describe("host record history", ...)` 测试用例：
1. 注册多个 IP 后，`host_record_history` 记录全部已注册 IP，重复注册同一 IP 会去重并刷新 `updated_at` / `expires_at`。
2. 同一 `(hostname, ip_version)` 连续注册 12 个不同 IP（按递增时间戳 `vi.spyOn(Date, "now")`），`host_record_history` 仅保留最新的 10 条。
3. `home-nas` 的 IPv4 注册 12 个不同 IP 后，其 IPv6 历史记录不受影响、仍然完整保留。

- [ ] **Step 3: 运行测试确认失败**

Run: `npm test`
Expected: 新增的历史表写入/裁剪测试 FAIL（`host_record_history` 尚无数据）。

- [ ] **Step 4: 在 `src/handlers/register.ts` 中实现历史写入与裁剪**

新增常量 `const MAX_HISTORY_RECORDS_PER_HOST_VERSION = 10;`。
将原有的单条 `host_records` 写入替换为 `await env.DB.batch([...])`，依次执行：
1. 原有的 `host_records` `INSERT ... ON CONFLICT(hostname, ip_version) DO UPDATE`。
2. `host_record_history` `INSERT ... ON CONFLICT(hostname, ip_version, ip_address) DO UPDATE SET updated_at = excluded.updated_at, expires_at = excluded.expires_at`。
3. 裁剪 SQL：
   ```sql
   DELETE FROM host_record_history
    WHERE hostname = ?
      AND ip_version = ?
      AND ip_address NOT IN (
        SELECT ip_address
          FROM host_record_history
         WHERE hostname = ? AND ip_version = ?
         ORDER BY updated_at DESC, ip_address ASC
         LIMIT ?
      )
   ```
   绑定 `[hostname, target.version, hostname, target.version, MAX_HISTORY_RECORDS_PER_HOST_VERSION]`。

- [ ] **Step 5: 运行测试确认通过**

Run: `npm test`
Expected: PASS（含新增的历史写入、去重、裁剪与 v4/v6 独立上限用例）。

- [ ] **Step 6: 提交 Task 1**

```bash
git add migrations/0005_host_record_history.sql src/handlers/register.ts test/registry.test.ts
git commit -m "feat: persist deduplicated host IP history on registration"
```

---

### Task 2: `/records` 合并输出未过期历史记录（`.old` 后缀）

**Files:**
- Modify: `src/handlers/records.ts`
- Modify: `test/registry.test.ts` (新增 `/records` 历史输出、`txt`/`json`、A→B→A 不重复、过期与禁用白名单过滤、`max_records_per_response` 截断测试)

**Interfaces:**
- Consumes: `host_records` 表与 Task 1 创建的 `host_record_history` 表。
- Produces: `/records` 响应在 `txt` 与 `json` 两种格式下均输出当前有效记录与带 `.old` 后缀的未过期历史记录。

- [ ] **Step 1: 在 `test/registry.test.ts` 中编写失败测试**

在 `describe("host record history", ...)` 中新增用例：
1. `txt` 和 `json` 输出：先注册 `203.0.113.10`、再注册 `203.0.113.20`、再注册 `198.51.100.5`（在同一 TTL 内），`/records?type=v4&output=txt` 返回：
   ```text
   home-nas 198.51.100.5
   home-nas.old 203.0.113.10
   home-nas.old 203.0.113.20
   ```
   `/records?type=v4&output=json` 返回对应 3 条 `{ hostname, type, ip, expires_at }`，其中历史记录 `hostname` 为 `"home-nas.old"`。
2. A → B → A 切换后，`/records` 仅输出 `home-nas A` 和 `home-nas.old B`，不出现 `home-nas.old A`。
3. 历史记录自身过期后（更新其中一条历史记录 `expires_at <= now`），不再出现在 `/records` 中，而未过期的当前记录和其它未过期历史记录正常输出。
4. 禁用 `hostname_whitelist` 中对应规则后，当前记录和 `.old` 历史记录均不再输出。
5. 当 `max_records_per_response` 小于合并后总条数时，严格按 `hostname ASC, ip_version ASC, ip_address ASC` 排序后截断至 `max_records_per_response` 条。
6. `/resolve?hostname=home-nas&type=v4&output=txt` 仍只返回当前生效 IP，不受历史记录影响。

- [ ] **Step 2: 运行测试确认失败**

Run: `npm test`
Expected: 新增 `/records` 历史输出测试 FAIL。

- [ ] **Step 3: 更新 `src/handlers/records.ts` 查询**

使用 `UNION ALL` 合并 `host_records` 与 `host_record_history`：
- 当前部分：`SELECT r.hostname AS hostname, r.ip_version, r.ip_address, r.expires_at FROM host_records r WHERE r.expires_at > ? ${currentVersionClause} AND EXISTS (SELECT 1 FROM hostname_whitelist w WHERE w.enabled = 1 AND r.hostname GLOB RTRIM(LOWER(w.hostname), '.'))`
- 历史部分：`SELECT h.hostname || '.old' AS hostname, h.ip_version, h.ip_address, h.expires_at FROM host_record_history h WHERE h.expires_at > ? ${historyVersionClause} AND EXISTS (SELECT 1 FROM hostname_whitelist w WHERE w.enabled = 1 AND h.hostname GLOB RTRIM(LOWER(w.hostname), '.')) AND NOT EXISTS (SELECT 1 FROM host_records c WHERE c.hostname = h.hostname AND c.ip_version = h.ip_version AND c.ip_address = h.ip_address)`
- 统一排序与截断：`ORDER BY hostname ASC, ip_version ASC, ip_address ASC LIMIT ?`
- 注意：参数化绑定 `type === "all"` 时为 `[now, now, config.maxRecordsPerResponse]`，否则为 `[now, version, now, version, config.maxRecordsPerResponse]`。

- [ ] **Step 4: 运行测试、类型检查与构建**

Run: `npm run check && npm run build`
Expected: 类型检查通过，全部 Vitest 测试 PASS，`dist/` 成功重新生成。

- [ ] **Step 5: 提交 Task 2 与构建产物**

```bash
git add src/handlers/records.ts test/registry.test.ts dist/
git commit -m "feat: include unexpired .old history IPs in /records"
```
