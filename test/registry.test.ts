import { env } from "cloudflare:workers";
import { applyD1Migrations, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const AUTH = `Basic ${btoa("admin:correct horse")}`;
const OTHER_AUTH = `Basic ${btoa("other:other password")}`;

async function seed(): Promise<void> {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM host_records"),
    env.DB.prepare("DELETE FROM host_record_history"),
    env.DB.prepare("DELETE FROM user_host_permissions"),
    env.DB.prepare("DELETE FROM hostname_whitelist"),
    env.DB.prepare("DELETE FROM auth_users"),
    env.DB.prepare("UPDATE system_config SET value = '3600' WHERE key = 'record_ttl_seconds'"),
    env.DB.prepare("UPDATE system_config SET value = 'true' WHERE key IN ('registration_enabled', 'query_enabled')"),
    env.DB.prepare("UPDATE system_config SET value = '1000' WHERE key = 'max_records_per_response'"),
    env.DB.prepare("UPDATE system_config SET value = '' WHERE key IN ('cloudflare_api_token', 'cloudflare_zone_id')"),
  ]);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO auth_users (username, password) VALUES (?, ?)").bind("admin", "correct horse"),
    env.DB.prepare("INSERT INTO auth_users (username, password) VALUES (?, ?)").bind("other", "other password"),
    env.DB.prepare(
      "INSERT INTO hostname_whitelist (hostname, allow_ipv4, allow_ipv6) VALUES ('home-nas', 1, 1), ('v4-only', 1, 0)",
    ),
  ]);
  const users = await env.DB.prepare("SELECT id, username FROM auth_users").all<{ id: number; username: string }>();
  const admin = users.results.find((user) => user.username === "admin")!;
  await env.DB.prepare("INSERT INTO user_host_permissions (user_id, hostname) VALUES (?, 'home-nas'), (?, 'v4-only')")
    .bind(admin.id, admin.id)
    .run();
}

function call(
  path: string,
  options: { method?: string; auth?: string | null; ip?: string } = {},
): Promise<Response> {
  const headers = new Headers();
  if (options.auth !== null) headers.set("Authorization", options.auth ?? AUTH);
  if (options.ip) headers.set("CF-Connecting-IP", options.ip);
  return SELF.fetch(`http://example.test${path}`, { method: options.method ?? "GET", headers });
}

beforeEach(seed);
afterEach(() => {
  vi.restoreAllMocks();
});

describe("authentication and console", () => {
  it("returns a Basic challenge when credentials are missing or wrong", async () => {
    const missing = await call("/", { auth: null });
    expect(missing.status).toBe(401);
    expect(missing.headers.get("WWW-Authenticate")).toContain("Basic");
    expect((await call("/", { auth: `Basic ${btoa("admin:wrong")}` })).status).toBe(401);
  });

  it("rejects disabled users", async () => {
    await env.DB.prepare("UPDATE auth_users SET enabled = 0 WHERE username = 'admin'").run();
    expect((await call("/")).status).toBe(401);
  });

  it.each([null, `Basic ${btoa("admin:wrong")}`])(
    "keeps the console authentication challenge as HTML for credentials %s",
    async (auth) => {
      for (const path of ["/", "/index.html"]) {
        const challenge = await call(path, { auth });
        expect(challenge.status).toBe(401);
        expect(challenge.headers.get("WWW-Authenticate")).toContain("Basic");
        expect(challenge.headers.get("Cache-Control")).toBe("no-store");
        expect(challenge.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
        expect(await challenge.text()).not.toContain("Host IP Registry");

        const response = await call(path);
        expect(response.status).toBe(200);
        expect(response.headers.get("Content-Type")).toContain("text/html");
        expect(await response.text()).toContain("Host IP Registry");
      }
    },
  );

  it.each(["/app.js", "/style.css"])("protects the static asset %s without a JSON challenge", async (path) => {
    const response = await call(path, { auth: null });
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain("Basic");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Content-Type")).not.toContain("application/json");
    await response.text();
  });

  it.each([
    ["/register?hostname=home-nas", "application/json; charset=utf-8"],
    ["/resolve?hostname=home-nas&type=v4&output=json", "application/json; charset=utf-8"],
    ["/records?type=all&output=json", "application/json; charset=utf-8"],
    ["/resolve?hostname=home-nas&type=v4&output=txt", "text/plain; charset=utf-8"],
    ["/records?type=all&output=txt", "text/plain; charset=utf-8"],
    ["/ip", "text/plain; charset=utf-8"],
  ])("preserves the API authentication response format for %s", async (path, contentType) => {
    const response = await call(path, { auth: null });
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain("Basic");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Content-Type")).toBe(contentType);
    if (contentType.startsWith("application/json")) {
      expect(await response.json()).toEqual({ error: "unauthorized", message: "Authentication required" });
    } else {
      expect(await response.text()).toBe("");
    }
  });

  it("serves the authenticated responsive web console", async () => {
    const response = await call("/");
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.text();
    expect(body).toContain("Host IP Registry");
    expect(body).toContain('data-operation="register"');
    expect(body).toContain('data-operation="resolve"');
    expect(body).toContain('data-operation="records"');
  });
});

describe("source IP", () => {
  it.each(["203.0.113.10", "2001:db8::10"])("returns %s as plain text", async (ip) => {
    const response = await call("/ip", { ip });
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.text()).toBe(ip);
  });

  it("requires authentication and returns an empty error body", async () => {
    const response = await call("/ip", { auth: null, ip: "203.0.113.10" });
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain("Basic");
    expect(await response.text()).toBe("");
  });

  it.each([undefined, "999.1.1.1", "not-an-ip"])("rejects missing or invalid source IP %s", async (ip) => {
    const response = await call("/ip", { ip });
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("");
  });

  it("does not trust X-Forwarded-For as a source IP fallback", async () => {
    const response = await SELF.fetch("http://example.test/ip", {
      headers: { Authorization: AUTH, "X-Forwarded-For": "198.51.100.20" },
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("");
  });

  it("rejects unsupported methods", async () => {
    const response = await call("/ip", { method: "POST", ip: "203.0.113.10" });
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("GET");
    expect(await response.text()).toBe("");
  });

  it("works when registration and record queries are disabled", async () => {
    await env.DB.prepare("UPDATE system_config SET value = 'false' WHERE key IN ('registration_enabled', 'query_enabled')").run();
    const response = await call("/ip", { auth: OTHER_AUTH, ip: "203.0.113.10" });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("203.0.113.10");
    expect((await env.DB.prepare("SELECT * FROM host_records").all()).results).toHaveLength(0);
  });
});

describe("register", () => {
  it("registers IPv4 and IPv6 independently", async () => {
    const v4 = await call("/register?hostname=HOME-NAS", { method: "POST", ip: "203.0.113.10" });
    expect(v4.status).toBe(200);
    expect(await v4.json()).toMatchObject({ hostname: "home-nas", type: "v4", ip: "203.0.113.10" });

    const v6 = await call("/register?hostname=home-nas", { method: "POST", ip: "2001:db8::10" });
    expect(v6.status).toBe(200);
    expect(await v6.json()).toMatchObject({ hostname: "home-nas", type: "v6", ip: "[2001:db8::10]".slice(1, -1) });

    const rows = await env.DB.prepare("SELECT ip_version FROM host_records ORDER BY ip_version").all();
    expect(rows.results).toHaveLength(2);
  });

  it("updates the IP and refreshes expiration on repeated registration", async () => {
    await call("/register?hostname=home-nas", { method: "POST", ip: "203.0.113.10" });
    await env.DB.prepare("UPDATE host_records SET expires_at = 1 WHERE hostname = 'home-nas'").run();
    const response = await call("/register?hostname=home-nas", { method: "POST", ip: "198.51.100.20" });
    expect(response.status).toBe(200);
    const row = await env.DB.prepare("SELECT ip_address, expires_at FROM host_records WHERE hostname = 'home-nas'")
      .first<{ ip_address: string; expires_at: number }>();
    expect(row?.ip_address).toBe("198.51.100.20");
    expect(row!.expires_at).toBeGreaterThan(Math.floor(Date.now() / 1000));
  });

  it("enforces whitelist, user permission, hostname, IP version, and registration switch", async () => {
    expect((await call("/register?hostname=unknown", { method: "POST", ip: "203.0.113.1" })).status).toBe(403);
    expect((await call("/register?hostname=home-nas", { method: "POST", auth: OTHER_AUTH, ip: "203.0.113.1" })).status).toBe(403);
    expect((await call("/register?hostname=bad_host", { method: "POST", ip: "203.0.113.1" })).status).toBe(400);
    expect((await call("/register?hostname=v4-only", { method: "POST", ip: "2001:db8::1" })).status).toBe(403);
    await env.DB.prepare("UPDATE system_config SET value = 'false' WHERE key = 'registration_enabled'").run();
    expect((await call("/register?hostname=home-nas", { method: "POST", ip: "203.0.113.1" })).status).toBe(403);
  });

  it("rejects a missing or invalid Cloudflare source IP", async () => {
    expect((await call("/register?hostname=home-nas", { method: "POST" })).status).toBe(400);
    expect((await call("/register?hostname=home-nas", { method: "POST", ip: "999.1.1.1" })).status).toBe(400);
  });

  it("supports wildcard domain patterns in whitelist and permissions", async () => {
    const admin = (await env.DB.prepare("SELECT id FROM auth_users WHERE username = 'admin'").first<{ id: number }>())!;
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO hostname_whitelist (hostname, allow_ipv4, allow_ipv6) VALUES ('*.example.com', 1, 1), ('*.sub.example.com', 1, 0), ('v4.example.com', 1, 0)",
      ),
      env.DB.prepare(
        "INSERT INTO user_host_permissions (user_id, hostname) VALUES (?, '*.example.com'), (?, '*.sub.example.com'), (?, 'v4.example.com')",
      ).bind(admin.id, admin.id, admin.id),
    ]);

    // Single-level and multi-level subdomains match *.example.com
    const sub1 = await call("/register?hostname=NAS.EXAMPLE.COM", { method: "POST", ip: "203.0.113.10" });
    expect(sub1.status).toBe(200);
    expect(await sub1.json()).toMatchObject({ hostname: "nas.example.com", type: "v4", ip: "203.0.113.10" });

    const sub2 = await call("/register?hostname=a.b.example.com", { method: "POST", ip: "2001:db8::10" });
    expect(sub2.status).toBe(200);
    expect(await sub2.json()).toMatchObject({ hostname: "a.b.example.com", type: "v6", ip: "2001:db8::10" });

    // Apex domain and non-matching suffix are rejected
    expect((await call("/register?hostname=example.com", { method: "POST", ip: "203.0.113.10" })).status).toBe(403);
    expect((await call("/register?hostname=badexample.com", { method: "POST", ip: "203.0.113.10" })).status).toBe(403);

    // Unpermitted user cannot register under wildcard
    expect((await call("/register?hostname=other.example.com", { method: "POST", auth: OTHER_AUTH, ip: "203.0.113.10" })).status).toBe(403);

    // More specific rules override *.example.com
    expect((await call("/register?hostname=v4.example.com", { method: "POST", ip: "2001:db8::1" })).status).toBe(403);
    expect((await call("/register?hostname=v4.example.com", { method: "POST", ip: "203.0.113.20" })).status).toBe(200);
    expect((await call("/register?hostname=host.sub.example.com", { method: "POST", ip: "2001:db8::1" })).status).toBe(403);
    expect((await call("/register?hostname=host.sub.example.com", { method: "POST", ip: "203.0.113.30" })).status).toBe(200);

    // Resolve and records work for wildcard-registered hostnames without duplicates
    expect(await (await call("/resolve?hostname=nas.example.com&type=v4")).text()).toBe("203.0.113.10\n");
    expect(await (await call("/resolve?hostname=a.b.example.com&type=v6")).text()).toBe("2001:db8::10\n");
    const listText = await (await call("/records")).text();
    expect(listText).toBe(
      "a.b.example.com 2001:db8::10\nhost.sub.example.com 203.0.113.30\nnas.example.com 203.0.113.10\nv4.example.com 203.0.113.20\n",
    );

    // Disabling the wildcard hides matching records and blocks registration
    await env.DB.prepare("UPDATE hostname_whitelist SET enabled = 0 WHERE hostname = '*.example.com'").run();
    expect((await call("/resolve?hostname=nas.example.com&type=v4")).status).toBe(404);
    expect((await call("/register?hostname=nas.example.com", { method: "POST", ip: "203.0.113.10" })).status).toBe(403);
    expect(await (await call("/records")).text()).toBe(
      "host.sub.example.com 203.0.113.30\nv4.example.com 203.0.113.20\n",
    );
  });

  it("allows a user with '*' permission to register any enabled whitelist hostname", async () => {
    const other = (await env.DB.prepare("SELECT id FROM auth_users WHERE username = 'other'").first<{ id: number }>())!;
    await env.DB.batch([
      env.DB.prepare("INSERT INTO hostname_whitelist (hostname, allow_ipv4, allow_ipv6) VALUES ('*.example.com', 1, 1)"),
      env.DB.prepare("INSERT INTO user_host_permissions (user_id, hostname) VALUES (?, '*')").bind(other.id),
    ]);

    expect((await call("/register?hostname=home-nas", { method: "POST", auth: OTHER_AUTH, ip: "203.0.113.10" })).status).toBe(200);
    expect((await call("/register?hostname=nas.example.com", { method: "POST", auth: OTHER_AUTH, ip: "2001:db8::10" })).status).toBe(200);
    // Whitelist IP version limits and non-whitelisted hostnames still apply
    expect((await call("/register?hostname=v4-only", { method: "POST", auth: OTHER_AUTH, ip: "2001:db8::1" })).status).toBe(403);
    expect((await call("/register?hostname=not-whitelisted", { method: "POST", auth: OTHER_AUTH, ip: "203.0.113.10" })).status).toBe(403);
  });

  it("supports registering a manually specified IPv4 or IPv6 address", async () => {
    // Manual IP works without CF-Connecting-IP and overrides it when present
    const v4 = await call("/register?hostname=home-nas&ip=198.51.100.42", { method: "POST" });
    expect(v4.status).toBe(200);
    expect(await v4.json()).toMatchObject({ hostname: "home-nas", type: "v4", ip: "198.51.100.42" });

    const v6 = await call("/register?hostname=home-nas&ip=2001:DB8::42", { method: "POST", ip: "203.0.113.10" });
    expect(v6.status).toBe(200);
    expect(await v6.json()).toMatchObject({ hostname: "home-nas", type: "v6", ip: "2001:db8::42" });

    // Blank ip parameter falls back to CF-Connecting-IP
    const fallback = await call("/register?hostname=home-nas&ip=", { method: "POST", ip: "203.0.113.11" });
    expect(fallback.status).toBe(200);
    expect(await fallback.json()).toMatchObject({ hostname: "home-nas", type: "v4", ip: "203.0.113.11" });

    // Invalid manual IP returns 400 invalid_ip even when CF-Connecting-IP is valid
    const invalid = await call("/register?hostname=home-nas&ip=999.1.1.1", { method: "POST", ip: "203.0.113.10" });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: "invalid_ip" });

    // Whitelist IP version restrictions still apply to manual IP
    const forbiddenV6 = await call("/register?hostname=v4-only&ip=2001:db8::1", { method: "POST", ip: "203.0.113.10" });
    expect(forbiddenV6.status).toBe(403);
  });
});

describe("resolve", () => {
  it("returns exact default TXT and structured JSON for IPv4 and IPv6", async () => {
    await call("/register?hostname=home-nas", { method: "POST", ip: "203.0.113.10" });
    await call("/register?hostname=home-nas", { method: "POST", ip: "2001:db8::10" });

    const txt = await call("/resolve?hostname=home-nas&type=v4");
    expect(txt.status).toBe(200);
    expect(await txt.text()).toBe("203.0.113.10\n");
    const json = await call("/resolve?hostname=home-nas&type=v6&output=json");
    const body = await json.json<{ hostname: string; type: string; ip: string; expires_at: string }>();
    expect(body).toMatchObject({ hostname: "home-nas", type: "v6", ip: "2001:db8::10" });
    expect(body.expires_at).toMatch(/Z$/);
  });

  it("hides expired, missing, and disabled whitelist records", async () => {
    await call("/register?hostname=home-nas", { method: "POST", ip: "203.0.113.10" });
    await env.DB.prepare("UPDATE host_records SET expires_at = 1").run();
    const expired = await call("/resolve?hostname=home-nas&type=v4");
    expect(expired.status).toBe(404);
    expect(await expired.text()).toBe("");
    expect((await call("/resolve?hostname=missing&type=v4&output=json")).status).toBe(404);
  });

  it("returns empty TXT errors and JSON errors according to output", async () => {
    const txt = await call("/resolve?hostname=home-nas&type=nope");
    expect(txt.status).toBe(400);
    expect(await txt.text()).toBe("");
    const json = await call("/resolve?hostname=home-nas&type=nope&output=json");
    expect(json.status).toBe(400);
    expect(await json.json()).toMatchObject({ error: "invalid_parameters" });
  });
});

describe("records", () => {
  beforeEach(async () => {
    const now = Math.floor(Date.now() / 1000);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO host_records VALUES ('home-nas', 6, '2001:db8::10', ?, ?)").bind(now, now + 1000),
      env.DB.prepare("INSERT INTO host_records VALUES ('home-nas', 4, '203.0.113.10', ?, ?)").bind(now, now + 1000),
      env.DB.prepare("INSERT INTO host_records VALUES ('v4-only', 4, '198.51.100.20', ?, ?)").bind(now, now + 1000),
    ]);
  });

  it("returns sorted lines by default and filters by type", async () => {
    const all = await call("/records");
    expect(await all.text()).toBe(
      "home-nas 203.0.113.10\nhome-nas 2001:db8::10\nv4-only 198.51.100.20\n",
    );
    expect(await (await call("/records?type=v6")).text()).toBe("home-nas 2001:db8::10\n");
  });

  it("returns JSON expiration fields and honors the configured maximum", async () => {
    await env.DB.prepare("UPDATE system_config SET value = '2' WHERE key = 'max_records_per_response'").run();
    const body = await (await call("/records?type=all&output=json")).json<{ records: Array<Record<string, unknown>> }>();
    expect(body.records).toHaveLength(2);
    expect(body.records[0]).toHaveProperty("expires_at");
  });

  it("returns the specified empty representations", async () => {
    await env.DB.prepare("UPDATE host_records SET expires_at = 1").run();
    expect(await (await call("/records")).text()).toBe("");
    expect(await (await call("/records?output=json")).json()).toEqual({ records: [] });
  });
});

describe("routing and query switch", () => {
  it("returns 405 with Allow for unsupported methods", async () => {
    const response = await call("/register", { method: "GET" });
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("POST");
  });

  it("refuses queries when query_enabled is false", async () => {
    await env.DB.prepare("UPDATE system_config SET value = 'false' WHERE key = 'query_enabled'").run();
    expect((await call("/records?output=json")).status).toBe(403);
  });
});

describe("cloudflare dns sync", () => {
  async function enableCloudflareHost(hostname: string, ttl: number): Promise<void> {
    const admin = await env.DB.prepare("SELECT id FROM auth_users WHERE username = 'admin'").first<{ id: number }>();
    await env.DB.batch([
      env.DB
        .prepare(
          "INSERT INTO hostname_whitelist (hostname, allow_ipv4, allow_ipv6, sync_cloudflare, cloudflare_ttl) VALUES (?, 1, 1, 1, ?)",
        )
        .bind(hostname, ttl),
      env.DB.prepare("INSERT INTO user_host_permissions (user_id, hostname) VALUES (?, ?)").bind(admin!.id, hostname),
    ]);
  }

  async function configureCloudflare(token = "test-cf-token", zoneId = "zone-123"): Promise<void> {
    await env.DB.batch([
      env.DB.prepare("UPDATE system_config SET value = ? WHERE key = 'cloudflare_api_token'").bind(token),
      env.DB.prepare("UPDATE system_config SET value = ? WHERE key = 'cloudflare_zone_id'").bind(zoneId),
    ]);
  }

  it("omits cloudflare_sync and skips outbound requests when sync_cloudflare is 0", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const response = await call("/register?hostname=home-nas&ip=203.0.113.10", { method: "POST" });
    expect(response.status).toBe(200);
    const body = await response.json<Record<string, unknown>>();
    expect(body).not.toHaveProperty("cloudflare_sync");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("skips Cloudflare API when DoH returns a single matching IP", async () => {
    await enableCloudflareHost("cf.example.com", 120);
    await configureCloudflare();
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const target = url instanceof Request ? url.url : String(url);
      calls.push(target);
      if (target.startsWith("https://cloudflare-dns.com/dns-query")) {
        return new Response(
          JSON.stringify({
            Status: 0,
            Answer: [{ name: "cf.example.com", type: 1, data: "203.0.113.10" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected outbound call: ${target}`);
    });

    const response = await call("/register?hostname=cf.example.com&ip=203.0.113.10", { method: "POST" });
    expect(response.status).toBe(200);
    const body = await response.json<Record<string, unknown>>();
    expect(body.cloudflare_sync).toEqual({ status: "skipped", reason: "dns_up_to_date" });
    expect(calls).toEqual(["https://cloudflare-dns.com/dns-query?name=cf.example.com&type=A"]);
  });

  it("creates a DNS-only record with hostname_whitelist.cloudflare_ttl", async () => {
    await enableCloudflareHost("cf.example.com", 120);
    await configureCloudflare();
    let postBody: unknown = null;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const target = url instanceof Request ? url.url : String(url);
      if (target.startsWith("https://cloudflare-dns.com/dns-query")) {
        return new Response(JSON.stringify({ Status: 3, Answer: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (init?.method === "POST") {
        postBody = JSON.parse(String(init.body));
        return new Response(JSON.stringify({ success: true, result: { id: "rec-1" } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ success: true, result: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const response = await call("/register?hostname=cf.example.com&ip=203.0.113.10", { method: "POST" });
    expect(response.status).toBe(200);
    const body = await response.json<Record<string, unknown>>();
    expect(body.cloudflare_sync).toEqual({ status: "synced", action: "created", deleted: 0 });
    expect(postBody).toEqual({
      type: "A",
      name: "cf.example.com",
      content: "203.0.113.10",
      ttl: 120,
      proxied: false,
    });
  });

  it("still persists local D1 record and returns 200 when Cloudflare is not configured", async () => {
    await enableCloudflareHost("cf.example.com", 120);

    const response = await call("/register?hostname=cf.example.com&ip=203.0.113.10", { method: "POST" });
    expect(response.status).toBe(200);
    const body = await response.json<Record<string, unknown>>();
    expect(body.cloudflare_sync).toEqual({ status: "failed", reason: "cloudflare_not_configured" });

    const resolved = await call("/resolve?hostname=cf.example.com&type=v4");
    expect(resolved.status).toBe(200);
    expect(await resolved.text()).toBe("203.0.113.10\n");
  });
});

describe("host record history", () => {
  it("deduplicates repeated IPs and refreshes updated_at and expires_at", async () => {
    const nowSpy = vi.spyOn(Date, "now");
    nowSpy.mockReturnValue(1_700_000_000_000);
    expect((await call("/register?hostname=home-nas&ip=203.0.113.10", { method: "POST" })).status).toBe(200);
    nowSpy.mockReturnValue(1_700_000_100_000);
    expect((await call("/register?hostname=home-nas&ip=203.0.113.20", { method: "POST" })).status).toBe(200);
    nowSpy.mockReturnValue(1_700_000_200_000);
    expect((await call("/register?hostname=home-nas&ip=203.0.113.10", { method: "POST" })).status).toBe(200);

    const rows = await env.DB
      .prepare(
        `SELECT ip_address, updated_at, expires_at
           FROM host_record_history
          WHERE hostname = 'home-nas' AND ip_version = 4
          ORDER BY updated_at DESC`,
      )
      .all<{ ip_address: string; updated_at: number; expires_at: number }>();

    expect(rows.results).toEqual([
      { ip_address: "203.0.113.10", updated_at: 1_700_000_200, expires_at: 1_700_003_800 },
      { ip_address: "203.0.113.20", updated_at: 1_700_000_100, expires_at: 1_700_003_700 },
    ]);
  });

  it("keeps only the 10 most recent unique records per (hostname, ip_version)", async () => {
    const nowSpy = vi.spyOn(Date, "now");
    const baseMs = 1_700_000_000_000;
    for (let i = 1; i <= 12; i += 1) {
      nowSpy.mockReturnValue(baseMs + i * 1000);
      const response = await call(`/register?hostname=home-nas&ip=203.0.113.${i}`, { method: "POST" });
      expect(response.status).toBe(200);
    }

    const rows = await env.DB
      .prepare(
        `SELECT ip_address
           FROM host_record_history
          WHERE hostname = 'home-nas' AND ip_version = 4
          ORDER BY updated_at DESC`,
      )
      .all<{ ip_address: string }>();

    expect(rows.results.map((row) => row.ip_address)).toEqual([
      "203.0.113.12",
      "203.0.113.11",
      "203.0.113.10",
      "203.0.113.9",
      "203.0.113.8",
      "203.0.113.7",
      "203.0.113.6",
      "203.0.113.5",
      "203.0.113.4",
      "203.0.113.3",
    ]);
  });

  it("tracks IPv4 and IPv6 history limits independently", async () => {
    const nowSpy = vi.spyOn(Date, "now");
    const baseMs = 1_700_000_000_000;
    nowSpy.mockReturnValue(baseMs);
    expect((await call("/register?hostname=home-nas&ip=2001:db8::1", { method: "POST" })).status).toBe(200);
    nowSpy.mockReturnValue(baseMs + 1000);
    expect((await call("/register?hostname=home-nas&ip=2001:db8::2", { method: "POST" })).status).toBe(200);

    for (let i = 1; i <= 12; i += 1) {
      nowSpy.mockReturnValue(baseMs + (i + 2) * 1000);
      expect((await call(`/register?hostname=home-nas&ip=203.0.113.${i}`, { method: "POST" })).status).toBe(200);
    }

    const v6Rows = await env.DB
      .prepare(
        `SELECT ip_address
           FROM host_record_history
          WHERE hostname = 'home-nas' AND ip_version = 6
          ORDER BY updated_at DESC`,
      )
      .all<{ ip_address: string }>();

    expect(v6Rows.results.map((row) => row.ip_address)).toEqual(["2001:db8::2", "2001:db8::1"]);
  });

  it("outputs unexpired history IPs with .old suffix in txt and json", async () => {
    const nowSpy = vi.spyOn(Date, "now");
    nowSpy.mockReturnValue(1_700_000_000_000);
    expect((await call("/register?hostname=home-nas&ip=203.0.113.10", { method: "POST" })).status).toBe(200);
    nowSpy.mockReturnValue(1_700_000_010_000);
    expect((await call("/register?hostname=home-nas&ip=203.0.113.20", { method: "POST" })).status).toBe(200);
    nowSpy.mockReturnValue(1_700_000_020_000);
    expect((await call("/register?hostname=home-nas&ip=198.51.100.5", { method: "POST" })).status).toBe(200);

    const txtResponse = await call("/records?type=v4&output=txt");
    expect(txtResponse.status).toBe(200);
    expect(await txtResponse.text()).toBe(
      "home-nas 198.51.100.5\nhome-nas.old 203.0.113.10\nhome-nas.old 203.0.113.20\n",
    );

    const jsonResponse = await call("/records?type=v4&output=json");
    expect(jsonResponse.status).toBe(200);
    expect(await jsonResponse.json()).toEqual({
      records: [
        { hostname: "home-nas", type: "v4", ip: "198.51.100.5", expires_at: "2023-11-14T23:13:40Z" },
        { hostname: "home-nas.old", type: "v4", ip: "203.0.113.10", expires_at: "2023-11-14T23:13:20Z" },
        { hostname: "home-nas.old", type: "v4", ip: "203.0.113.20", expires_at: "2023-11-14T23:13:30Z" },
      ],
    });
  });

  it("does not duplicate the current IP as .old after switching A -> B -> A", async () => {
    const nowSpy = vi.spyOn(Date, "now");
    nowSpy.mockReturnValue(1_700_000_000_000);
    expect((await call("/register?hostname=home-nas&ip=203.0.113.10", { method: "POST" })).status).toBe(200);
    nowSpy.mockReturnValue(1_700_000_010_000);
    expect((await call("/register?hostname=home-nas&ip=203.0.113.20", { method: "POST" })).status).toBe(200);
    nowSpy.mockReturnValue(1_700_000_020_000);
    expect((await call("/register?hostname=home-nas&ip=203.0.113.10", { method: "POST" })).status).toBe(200);

    const response = await call("/records?type=v4&output=txt");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("home-nas 203.0.113.10\nhome-nas.old 203.0.113.20\n");

    const resolved = await call("/resolve?hostname=home-nas&type=v4&output=txt");
    expect(resolved.status).toBe(200);
    expect(await resolved.text()).toBe("203.0.113.10\n");
  });

  it("filters out expired history entries and disabled whitelist hosts", async () => {
    const nowSpy = vi.spyOn(Date, "now");
    nowSpy.mockReturnValue(1_700_000_000_000);
    expect((await call("/register?hostname=home-nas&ip=203.0.113.10", { method: "POST" })).status).toBe(200);
    expect((await call("/register?hostname=home-nas&ip=203.0.113.20", { method: "POST" })).status).toBe(200);
    expect((await call("/register?hostname=home-nas&ip=203.0.113.30", { method: "POST" })).status).toBe(200);

    await env.DB
      .prepare(
        "UPDATE host_record_history SET expires_at = ? WHERE hostname = 'home-nas' AND ip_address = '203.0.113.10'",
      )
      .bind(1_700_000_000)
      .run();

    const filtered = await call("/records?type=v4&output=txt");
    expect(filtered.status).toBe(200);
    expect(await filtered.text()).toBe("home-nas 203.0.113.30\nhome-nas.old 203.0.113.20\n");

    await env.DB.prepare("UPDATE hostname_whitelist SET enabled = 0 WHERE hostname = 'home-nas'").run();
    const disabled = await call("/records?type=v4&output=txt");
    expect(disabled.status).toBe(200);
    expect(await disabled.text()).toBe("");
  });

  it("applies max_records_per_response across current and .old records", async () => {
    const nowSpy = vi.spyOn(Date, "now");
    nowSpy.mockReturnValue(1_700_000_000_000);
    expect((await call("/register?hostname=home-nas&ip=203.0.113.10", { method: "POST" })).status).toBe(200);
    expect((await call("/register?hostname=home-nas&ip=203.0.113.20", { method: "POST" })).status).toBe(200);
    expect((await call("/register?hostname=home-nas&ip=203.0.113.30", { method: "POST" })).status).toBe(200);
    await env.DB.prepare("UPDATE system_config SET value = '2' WHERE key = 'max_records_per_response'").run();

    const limited = await call("/records?type=v4&output=txt");
    expect(limited.status).toBe(200);
    expect(await limited.text()).toBe("home-nas 203.0.113.30\nhome-nas.old 203.0.113.10\n");
  });
});
