import { afterEach, describe, expect, it, vi } from "vitest";
import { syncCloudflareDnsRecord, type CloudflareSyncInput } from "../src/cloudflare";

const BASE_INPUT: CloudflareSyncInput = {
  apiToken: "cf-secret-token-123",
  zoneId: "zone-abc",
  hostname: "home.example.com",
  ip: "203.0.113.10",
  version: 4,
  ttl: 120,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function requestUrl(input: RequestInfo | URL): string {
  return input instanceof Request ? input.url : String(input);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("syncCloudflareDnsRecord", () => {
  it("fails immediately when token or zone id is missing or blank", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    expect(await syncCloudflareDnsRecord({ ...BASE_INPUT, apiToken: "   " })).toEqual({
      status: "failed",
      reason: "cloudflare_not_configured",
    });
    expect(await syncCloudflareDnsRecord({ ...BASE_INPUT, zoneId: "" })).toEqual({
      status: "failed",
      reason: "cloudflare_not_configured",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("skips Cloudflare API when DoH returns a single matching IPv4 record", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonResponse({
        Status: 0,
        Answer: [{ name: "home.example.com", type: 1, data: "203.0.113.10" }],
      }),
    );

    const result = await syncCloudflareDnsRecord(BASE_INPUT);
    expect(result).toEqual({ status: "skipped", reason: "dns_up_to_date" });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(requestUrl(fetchSpy.mock.calls[0]![0])).toContain("https://cloudflare-dns.com/dns-query");
  });

  it("normalizes IPv6 addresses during DoH pre-check", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonResponse({
        Status: 0,
        Answer: [{ name: "home.example.com", type: 28, data: "2001:0DB8:0000:0000::0001" }],
      }),
    );

    const result = await syncCloudflareDnsRecord({
      ...BASE_INPUT,
      ip: "2001:db8::1",
      version: 6,
    });
    expect(result).toEqual({ status: "skipped", reason: "dns_up_to_date" });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("proceeds to Cloudflare API and deletes duplicates when DoH returns multiple answers", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const target = requestUrl(url);
      if (target.startsWith("https://cloudflare-dns.com/dns-query")) {
        return jsonResponse({
          Status: 0,
          Answer: [
            { name: "home.example.com", type: 1, data: "203.0.113.10" },
            { name: "home.example.com", type: 1, data: "203.0.113.11" },
          ],
        });
      }
      if (init?.method === "DELETE") {
        return jsonResponse({ success: true, result: { id: "rec-2" } });
      }
      return jsonResponse({
        success: true,
        result: [
          {
            id: "rec-1",
            type: "A",
            name: "home.example.com",
            content: "203.0.113.10",
            proxied: false,
            ttl: 120,
            modified_on: "2026-01-02T00:00:00Z",
          },
          {
            id: "rec-2",
            type: "A",
            name: "home.example.com",
            content: "203.0.113.11",
            proxied: false,
            ttl: 120,
            modified_on: "2026-01-01T00:00:00Z",
          },
        ],
      });
    });

    const result = await syncCloudflareDnsRecord(BASE_INPUT);
    expect(result).toEqual({ status: "synced", action: "noop", deleted: 1 });
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(requestUrl(fetchSpy.mock.calls[2]![0])).toContain("/dns_records/rec-2");
    expect(fetchSpy.mock.calls[2]![1]?.method).toBe("DELETE");
  });

  it("falls through to Cloudflare API when DoH fails and creates a DNS-only record", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const target = requestUrl(url);
      if (target.startsWith("https://cloudflare-dns.com/dns-query")) {
        throw new Error("DoH timeout");
      }
      if (init?.method === "POST") {
        expect(JSON.parse(String(init.body))).toEqual({
          type: "A",
          name: "home.example.com",
          content: "203.0.113.10",
          ttl: 120,
          proxied: false,
        });
        return jsonResponse({ success: true, result: { id: "new-1" } });
      }
      return jsonResponse({ success: true, result: [] });
    });

    const result = await syncCloudflareDnsRecord(BASE_INPUT);
    expect(result).toEqual({ status: "synced", action: "created", deleted: 0 });
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it("returns skipped noop when a single CF record already matches IP, proxied=false, and TTL", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      if (requestUrl(url).startsWith("https://cloudflare-dns.com/dns-query")) {
        return jsonResponse({ Status: 3, Answer: [] });
      }
      return jsonResponse({
        success: true,
        result: [
          {
            id: "rec-1",
            type: "A",
            name: "home.example.com",
            content: "203.0.113.10",
            proxied: false,
            ttl: 120,
            modified_on: "2026-01-01T00:00:00Z",
          },
        ],
      });
    });

    const result = await syncCloudflareDnsRecord(BASE_INPUT);
    expect(result).toEqual({ status: "skipped", action: "noop", deleted: 0, reason: "already_synced" });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("patches a single CF record when TTL or proxied differs", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (requestUrl(url).startsWith("https://cloudflare-dns.com/dns-query")) {
        return jsonResponse({ Status: 0, Answer: [] });
      }
      if (init?.method === "PATCH") {
        expect(JSON.parse(String(init.body))).toEqual({
          type: "A",
          name: "home.example.com",
          content: "203.0.113.10",
          ttl: 120,
          proxied: false,
        });
        return jsonResponse({ success: true, result: { id: "rec-1" } });
      }
      return jsonResponse({
        success: true,
        result: [
          {
            id: "rec-1",
            type: "A",
            name: "home.example.com",
            content: "203.0.113.10",
            proxied: true,
            ttl: 300,
            modified_on: "2026-01-01T00:00:00Z",
          },
        ],
      });
    });

    const result = await syncCloudflareDnsRecord(BASE_INPUT);
    expect(result).toEqual({ status: "synced", action: "updated", deleted: 0 });
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it("keeps the matching record and deletes the other two duplicates", async () => {
    const deletedUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const target = requestUrl(url);
      if (target.startsWith("https://cloudflare-dns.com/dns-query")) {
        return jsonResponse({ Status: 0, Answer: [] });
      }
      if (init?.method === "DELETE") {
        deletedUrls.push(target);
        return jsonResponse({ success: true, result: {} });
      }
      return jsonResponse({
        success: true,
        result: [
          {
            id: "rec-old-1",
            type: "A",
            name: "home.example.com",
            content: "203.0.113.1",
            proxied: false,
            ttl: 120,
            modified_on: "2026-01-03T00:00:00Z",
          },
          {
            id: "rec-match",
            type: "A",
            name: "home.example.com",
            content: "203.0.113.10",
            proxied: false,
            ttl: 120,
            modified_on: "2026-01-02T00:00:00Z",
          },
          {
            id: "rec-old-2",
            type: "A",
            name: "home.example.com",
            content: "203.0.113.2",
            proxied: false,
            ttl: 120,
            modified_on: "2026-01-01T00:00:00Z",
          },
        ],
      });
    });

    const result = await syncCloudflareDnsRecord(BASE_INPUT);
    expect(result).toEqual({ status: "synced", action: "noop", deleted: 2 });
    expect(deletedUrls).toEqual([
      "https://api.cloudflare.com/client/v4/zones/zone-abc/dns_records/rec-old-1",
      "https://api.cloudflare.com/client/v4/zones/zone-abc/dns_records/rec-old-2",
    ]);
  });

  it("updates the newest record and deletes older ones when none match target IP", async () => {
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const target = requestUrl(url);
      if (target.startsWith("https://cloudflare-dns.com/dns-query")) {
        return jsonResponse({ Status: 0, Answer: [] });
      }
      calls.push(`${init?.method ?? "GET"} ${target}`);
      if (init?.method === "PATCH" || init?.method === "DELETE") {
        return jsonResponse({ success: true, result: {} });
      }
      return jsonResponse({
        success: true,
        result: [
          {
            id: "rec-older",
            type: "A",
            name: "home.example.com",
            content: "203.0.113.1",
            proxied: false,
            ttl: 120,
            modified_on: "2026-01-01T00:00:00Z",
          },
          {
            id: "rec-newest",
            type: "A",
            name: "home.example.com",
            content: "203.0.113.2",
            proxied: false,
            ttl: 120,
            modified_on: "2026-01-05T00:00:00Z",
          },
        ],
      });
    });

    const result = await syncCloudflareDnsRecord(BASE_INPUT);
    expect(result).toEqual({ status: "synced", action: "updated", deleted: 1 });
    expect(calls).toContain(
      "PATCH https://api.cloudflare.com/client/v4/zones/zone-abc/dns_records/rec-newest",
    );
    expect(calls).toContain(
      "DELETE https://api.cloudflare.com/client/v4/zones/zone-abc/dns_records/rec-older",
    );
  });

  it("returns failed without leaking token when CF API returns HTTP 403 or delete fails", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      if (requestUrl(url).startsWith("https://cloudflare-dns.com/dns-query")) {
        return jsonResponse({ Status: 0, Answer: [] });
      }
      return jsonResponse(
        {
          success: false,
          errors: [{ code: 10000, message: `Authentication error for ${BASE_INPUT.apiToken}` }],
        },
        403,
      );
    });

    const forbidden = await syncCloudflareDnsRecord(BASE_INPUT);
    expect(forbidden.status).toBe("failed");
    expect(forbidden.reason).toBeTruthy();
    expect(forbidden.reason).not.toContain(BASE_INPUT.apiToken);

    vi.restoreAllMocks();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (requestUrl(url).startsWith("https://cloudflare-dns.com/dns-query")) {
        return jsonResponse({ Status: 0, Answer: [] });
      }
      if (init?.method === "DELETE") {
        return jsonResponse({ success: false, errors: [{ code: 9999, message: "boom" }] }, 500);
      }
      return jsonResponse({
        success: true,
        result: [
          {
            id: "rec-1",
            type: "A",
            name: "home.example.com",
            content: "203.0.113.10",
            proxied: false,
            ttl: 120,
            modified_on: "2026-01-02T00:00:00Z",
          },
          {
            id: "rec-2",
            type: "A",
            name: "home.example.com",
            content: "203.0.113.11",
            proxied: false,
            ttl: 120,
            modified_on: "2026-01-01T00:00:00Z",
          },
        ],
      });
    });

    const deleteFail = await syncCloudflareDnsRecord(BASE_INPUT);
    expect(deleteFail.status).toBe("failed");
    expect(deleteFail.reason).toBe("cloudflare_http_500");
  });
});
