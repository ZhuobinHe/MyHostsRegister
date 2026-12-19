# Host 历史 IP 记录与 `.old` 输出设计

## 背景与意图

本服务作为个人 DDNS 使用，`/records` 的输出会被其他个人服务读取，用作 IP 访问白名单。设备可能同时拥有多个出口 IP（例如手机在 Wi-Fi 和移动数据之间切换），如果每次注册只保留最新一条 IP，网络切换会导致旧出口 IP 立刻从白名单失效。

通过在注册时保留历史 IP 记录，并在 `/records` 中将仍在有效期内的历史 IP 以 `hostname.old` 后缀一并输出，可以在网络切换期间平滑保留旧出口 IP。

## 目标 / 非目标 / 反向目标

- **目标**：
  - 在 `/register` 注册 IP 时，按 `(hostname, ip_version)` 维度保留最近 10 条去重后的 IP 记录（IPv4 与 IPv6 各自最多 10 条）。
  - 在 `/records`（`txt` 和 `json` 格式）查询时，将仍在有效期内的历史 IP 一并输出，且 `hostname` 增加 `.old` 后缀。
- **非目标**：
  - 不修改 `/resolve` 接口，单域名精确解析仍只返回当前生效 IP。
  - 不修改 Web 控制台 UI（现有表单已可直接请求 `/register` 和 `/records`）。
  - 不改变现有 Basic Auth、`no-store` 缓存头、`hostname_whitelist` 匹配规则或 Cloudflare DNS 同步逻辑。
- **反向目标（应避免）**：
  - 不要将当前已生效的 IP 重复作为 `hostname.old` 输出。
  - 不要输出已过期（`expires_at <= now`）或已从白名单禁用的 host 的历史记录。

## 约束

- 沿用现有 Cloudflare Workers + D1（SQLite）架构与编号迁移规范（新增 `migrations/0005_host_record_history.sql`）。
- 兼容通配符白名单：`host_record_history` **不**对 `hostname_whitelist` 建立外键（与 `0002_wildcard_whitelist.sql` 对 `host_records` 的处理一致）。
- 所有数据库操作使用参数化查询；保持 `max_records_per_response` 限制。

## 方案对比

### 方案 A：新增独立 `host_record_history` 表（已选）
- 新建 `host_record_history` 表存储 `(hostname, ip_version, ip_address, updated_at, expires_at)`，以 `(hostname, ip_version, ip_address)` 为主键。
- `/register` 通过 `env.DB.batch()` 原子执行主表更新、历史表 `UPSERT` 和按 `(hostname, ip_version)` 裁剪至最新 10 条。
- `/records` 通过 `UNION ALL` 合并 `host_records` 与排除当前 IP 后的有效历史记录，历史行输出 `hostname || '.old'`。
- **权衡**：多一张小表和一段 `UNION ALL`，但数据库层直接保证去重、无并发 read-modify-write 丢失更新，SQL 层直接过滤过期时间与控制 `LIMIT`，且完全不改动 `host_records` 和 `/resolve`。

### 方案 B：在 `host_records` 表增加 `history_json` 字段
- 在主表用 JSON 数组保存历史，注册时先读后改再写回，查询时在 JS 中展开。
- **权衡**：少一张表，但无法在 SQL 层按 `expires_at` 过滤和精确分页，并发注册易丢失更新，且侵入 `/resolve` 依赖的主表。

**决策**：采用 **方案 A**。

## 核心设计

1. **数据库迁移（`migrations/0005_host_record_history.sql`）**
   ```sql
   CREATE TABLE host_record_history (
     hostname TEXT NOT NULL,
     ip_version INTEGER NOT NULL CHECK (ip_version IN (4, 6)),
     ip_address TEXT NOT NULL,
     updated_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL,
     PRIMARY KEY (hostname, ip_version, ip_address)
   );

   CREATE INDEX idx_host_record_history_lookup
     ON host_record_history(hostname, ip_version, updated_at DESC);

   CREATE INDEX idx_host_record_history_expires_at
     ON host_record_history(expires_at);
   ```

2. **`/register` 写入与裁剪（`src/handlers/register.ts`）**
   在完成校验并计算 `now`、`expiresAt` 后，使用 `env.DB.batch([...])` 顺序原子执行：
   1. 现有 `host_records` 的 `INSERT ... ON CONFLICT DO UPDATE`。
   2. `host_record_history` 的 `INSERT ... ON CONFLICT(hostname, ip_version, ip_address) DO UPDATE SET updated_at = excluded.updated_at, expires_at = excluded.expires_at`（重复 IP 自动去重并刷新有效期）。
   3. 裁剪该 `(hostname, ip_version)` 下超出最近 10 条的记录：
      ```sql
      DELETE FROM host_record_history
       WHERE hostname = ?
         AND ip_version = ?
         AND ip_address NOT IN (
           SELECT ip_address
             FROM host_record_history
            WHERE hostname = ? AND ip_version = ?
            ORDER BY updated_at DESC, ip_address ASC
            LIMIT 10
         )
      ```
   响应体保持不变。

3. **`/records` 合并查询（`src/handlers/records.ts`）**
   - 保持 `output`（`txt` / `json`）、`type`（`v4` / `v6` / `all`）与 `query_enabled` 校验不变。
   - 查询将两部分 `UNION ALL`：
     - 当前记录：`host_records` 中 `expires_at > now`、匹配 `type`、且 `hostname_whitelist` 启用的记录，输出原始 `hostname`。
     - 历史记录：`host_record_history` 中 `expires_at > now`、匹配 `type`、原始 `hostname` 匹配已启用的 `hostname_whitelist`，且 `NOT EXISTS` 对应 `host_records` 中相同 `(hostname, ip_version, ip_address)` 的记录，输出 `hostname || '.old'`。
   - 统一按 `hostname ASC, ip_version ASC, ip_address ASC` 排序，并应用 `LIMIT max_records_per_response`。
   - `txt` 输出示例（每行 `<hostname> <ip>`）：
     ```text
     phone.example.com 203.0.113.20
     phone.example.com.old 198.51.100.5
     phone.example.com.old 203.0.113.10
     ```
   - `json` 输出字段保持 `{ hostname, type, ip, expires_at }` 不变，历史行的 `hostname` 带 `.old` 后缀。

## 个人默认决定（供审阅确认）

- 历史记录保留上限为 `10`（包含最近一次注册的当前 IP 在 `host_record_history` 中占位，因此同一 `(hostname, ip_version)` 最多同时输出 1 条当前记录 + 9 条 `.old` 记录；若某次切换后有超过 10 个不同 IP，最旧的会被裁剪）。
- 历史记录使用其**自身最后一次注册时**的 `expires_at` 判断是否过期。
- `.old` 记录与当前记录共享 `max_records_per_response` 总条数限制，统一排序后截断。
- 已有历史数据不做回填迁移（新功能从迁移后新发生的 `/register` 开始累积）。

## 留给实现者决定的细节

- `MAX_HISTORY_RECORDS_PER_HOST_VERSION = 10` 等常量位置与 SQL 绑定参数组织方式。
- 集成测试覆盖场景：IP 去重与刷新 `expires_at`、A→B→A 切换不重复输出 `.old`、超过 10 条裁剪、v4/v6 独立保留 10 条、历史过期过滤、白名单禁用过滤、`txt` 与 `json` 输出格式及 `max_records_per_response`。
- 实现完成后按仓库规范执行 `npm run check` 与 `npm run build`（更新 `dist/`）。
