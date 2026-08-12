import type { AppConfig, VesselMovementSnapshot, VesselPortEvent } from "./types.js";
import { openDatabase } from "./database.js";

type FetchLike = typeof fetch;

interface VesselFinderAis {
  MMSI?: number;
  TIMESTAMP?: string;
  LATITUDE?: number;
  LONGITUDE?: number;
  COURSE?: number;
  SPEED?: number;
  HEADING?: number;
  NAVSTAT?: number;
  IMO?: number;
  NAME?: string;
  CALLSIGN?: string;
  DESTINATION?: string;
  LOCODE?: string | null;
  ETA?: string;
  SRC?: string;
  ZONE?: string;
}

interface VesselFinderVoyage {
  LOCODE?: string;
  DEPARTURE?: string;
  LASTPORT?: string;
  LASTCOUNTRY?: string;
}

interface VesselFinderPortCall {
  MMSI?: number;
  IMO?: number;
  LOCODE?: string;
  EVENT?: string;
  TIMESTAMP?: string;
  PORT?: string;
  COUNTRY?: string;
}

interface RawVesselPayload {
  vessel: Array<{ AIS?: VesselFinderAis; VOYAGE?: VesselFinderVoyage }>;
  portCalls: Array<{ PORTCALL?: VesselFinderPortCall }>;
  portCallsWarning?: string;
  creditCost?: string;
  creditBalance?: string;
}

const NAVIGATION_STATUS: Record<number, string> = {
  0: "航行中（主机推进）",
  1: "锚泊",
  2: "失去控制",
  3: "操纵能力受限",
  4: "受吃水限制",
  5: "靠泊",
  6: "搁浅",
  7: "从事捕捞",
  8: "帆航中",
  14: "AIS-SART 活动",
  15: "未定义",
};

export function navigationStatusZh(code: number | null): string {
  return code === null ? "未知" : NAVIGATION_STATUS[code] ?? `AIS 状态码 ${code}`;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseUtc(value: string | undefined): Date | null {
  if (!value?.trim()) return null;
  const normalized = value.trim().replace(/ UTC$/i, "Z").replace(" ", "T");
  const parsed = new Date(normalized);
  return Number.isNaN(parsed.valueOf()) ? null : parsed;
}

function ageHours(timestamp: Date, now: Date): number {
  return Math.max(0, (now.valueOf() - timestamp.valueOf()) / 3_600_000);
}

export function relativeTimeZh(hours: number): string {
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}分钟前`;
  if (hours < 24) return `${Math.round(hours)}小时前`;
  const days = hours / 24;
  return `${days < 10 ? days.toFixed(1) : Math.round(days)}天前`;
}

function normalizeEvent(item: VesselFinderPortCall | undefined, now: Date): VesselPortEvent | null {
  const timestamp = parseUtc(item?.TIMESTAMP);
  const event = item?.EVENT?.toLowerCase();
  if (!timestamp || (event !== "arrival" && event !== "departure")) return null;
  const hours = ageHours(timestamp, now);
  return {
    event,
    timestamp: timestamp.toISOString(),
    port: stringOrNull(item?.PORT),
    country: stringOrNull(item?.COUNTRY),
    locode: stringOrNull(item?.LOCODE),
    ageHours: Number(hours.toFixed(2)),
    relativeTimeZh: relativeTimeZh(hours),
    source: "vesselfinder_portcalls",
    inferred: false,
  };
}

function summarize(snapshot: Omit<VesselMovementSnapshot, "summaryZh" | "cacheHit">): string {
  const name = snapshot.vessel.name ?? `MMSI ${snapshot.mmsi}`;
  const parts = [`${name}当前状态：${snapshot.current.navigationStatus}`];
  if (snapshot.current.timestamp && snapshot.current.ageMinutes !== null) {
    parts.push(`最近 AIS 更新于${relativeTimeZh(snapshot.current.ageMinutes / 60)}`);
  }
  if (snapshot.latestArrival) parts.push(`最近一次到港为${snapshot.latestArrival.port ?? "未知港口"}，${snapshot.latestArrival.relativeTimeZh}`);
  if (snapshot.latestDeparture) parts.push(`最近一次离港为${snapshot.latestDeparture.port ?? "未知港口"}，${snapshot.latestDeparture.relativeTimeZh}`);
  if (snapshot.current.destination) parts.push(`AIS 申报目的地：${snapshot.current.destination}`);
  return `${parts.join("；")}。`;
}

function normalizeSnapshot(mmsi: string, payload: RawVesselPayload, fetchedAt: Date, now: Date, cacheHit: boolean): VesselMovementSnapshot {
  const first = payload.vessel[0];
  const ais = first?.AIS;
  const voyage = first?.VOYAGE;
  if (!ais) throw new Error(`VesselFinder returned no AIS record for MMSI ${mmsi}`);
  const positionTime = parseUtc(ais.TIMESTAMP);
  const events = payload.portCalls.map((item) => normalizeEvent(item.PORTCALL, now))
    .filter((item): item is VesselPortEvent => Boolean(item))
    .sort((left, right) => right.timestamp.localeCompare(left.timestamp));
  const navigationCode = numberOrNull(ais.NAVSTAT);
  const base = {
    provider: "vesselfinder" as const,
    mmsi,
    fetchedAt: fetchedAt.toISOString(),
    vessel: {
      name: stringOrNull(ais.NAME),
      imo: numberOrNull(ais.IMO),
      callsign: stringOrNull(ais.CALLSIGN),
    },
    current: {
      timestamp: positionTime?.toISOString() ?? null,
      ageMinutes: positionTime ? Number((ageHours(positionTime, now) * 60).toFixed(1)) : null,
      latitude: numberOrNull(ais.LATITUDE),
      longitude: numberOrNull(ais.LONGITUDE),
      speedKnots: numberOrNull(ais.SPEED),
      courseDegrees: numberOrNull(ais.COURSE),
      headingDegrees: ais.HEADING === 511 ? null : numberOrNull(ais.HEADING),
      navigationStatusCode: navigationCode,
      navigationStatus: navigationStatusZh(navigationCode),
      destination: stringOrNull(ais.DESTINATION),
      destinationLocode: stringOrNull(ais.LOCODE),
      eta: stringOrNull(ais.ETA),
      source: ais.SRC === "TER" ? "terrestrial" as const : ais.SRC === "SAT" ? "satellite" as const : "unknown" as const,
      zone: stringOrNull(ais.ZONE),
    },
    recentEvents: events,
    latestArrival: events.find((item) => item.event === "arrival") ?? null,
    latestDeparture: events.find((item) => item.event === "departure") ?? null,
    lastVoyage: voyage ? {
      departureAt: parseUtc(voyage.DEPARTURE)?.toISOString() ?? stringOrNull(voyage.DEPARTURE),
      lastPort: stringOrNull(voyage.LASTPORT),
      lastCountry: stringOrNull(voyage.LASTCOUNTRY),
      locode: stringOrNull(voyage.LOCODE),
    } : null,
    warnings: [
      payload.portCallsWarning,
      positionTime && ageHours(positionTime, now) > 24 ? `AIS 位置已超过 ${Math.floor(ageHours(positionTime, now) / 24)} 天未更新` : undefined,
      ais.SRC === "SAT" ? "本次使用卫星 AIS 数据，VesselFinder 计费高于陆基数据" : undefined,
      payload.creditCost ? `VesselFinder 本次返回的信用点成本：${payload.creditCost}` : undefined,
      payload.creditBalance ? `VesselFinder 剩余信用点：${payload.creditBalance}` : undefined,
    ].filter((value): value is string => Boolean(value)),
  };
  return { ...base, cacheHit, summaryZh: summarize(base) };
}

function safeError(error: unknown, apiKey: string): string {
  return (error instanceof Error ? error.message : String(error)).replaceAll(apiKey, "[REDACTED]");
}

export class VesselTrackingService {
  constructor(
    private readonly config: AppConfig,
    private readonly fetchFn: FetchLike = fetch,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private async request(url: URL): Promise<{ body: unknown; headers: Headers }> {
    const response = await this.fetchFn(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`VesselFinder HTTP ${response.status}`);
    const body = await response.json();
    if (body && typeof body === "object" && !Array.isArray(body) && "error" in body) throw new Error(`VesselFinder: ${String((body as { error: unknown }).error)}`);
    return { body, headers: response.headers };
  }

  private digitrafficCache(mmsi: string, now: Date): VesselMovementSnapshot | null {
    const db = openDatabase(this.config);
    try {
      const cached = db.prepare(`SELECT expires_at AS expiresAt, payload_json AS payloadJson
        FROM vessel_cache WHERE provider = 'digitraffic' AND mmsi = ?`).get(mmsi) as {
          expiresAt: string; payloadJson: string;
        } | undefined;
      if (!cached || new Date(cached.expiresAt) <= now) return null;
      return { ...(JSON.parse(cached.payloadJson) as VesselMovementSnapshot), cacheHit: true };
    } finally { db.close(); }
  }

  private storeDigitrafficCache(snapshot: VesselMovementSnapshot, now: Date): void {
    const db = openDatabase(this.config);
    try {
      const ttlMinutes = Math.min(this.config.vesselCacheTtlMinutes, 1);
      const expiresAt = new Date(now.valueOf() + ttlMinutes * 60_000).toISOString();
      db.prepare(`INSERT INTO vessel_cache(provider, mmsi, fetched_at, expires_at, payload_json)
        VALUES ('digitraffic', ?, ?, ?, ?)
        ON CONFLICT(provider, mmsi) DO UPDATE SET fetched_at = excluded.fetched_at,
          expires_at = excluded.expires_at, payload_json = excluded.payload_json`)
        .run(snapshot.mmsi, snapshot.fetchedAt, expiresAt, JSON.stringify(snapshot));
    } finally { db.close(); }
  }

  async lookup(mmsi: string, options: { forceRefresh?: boolean } = {}): Promise<VesselMovementSnapshot> {
    const normalizedMmsi = mmsi.trim();
    if (!/^\d{9}$/.test(normalizedMmsi)) throw new Error("MMSI must contain exactly 9 digits");
    const now = this.now();
    let staleLocal: VesselMovementSnapshot | null = null;
    if (!options.forceRefresh && this.config.vesselDataProvider !== "vesselfinder" && this.config.vesselDataProvider !== "digitraffic") {
      const { AisStreamStore } = await import("./aisstream.js");
      const local = new AisStreamStore(this.config).lookup(normalizedMmsi, now);
      const isFresh = local?.current.ageMinutes !== null && local?.current.ageMinutes !== undefined
        && local.current.ageMinutes <= this.config.aisStreamMaxAgeMinutes;
      if (local && (isFresh || this.config.vesselDataProvider === "aisstream")) return local;
      staleLocal = local;
      if (!local && this.config.vesselDataProvider === "aisstream") {
        throw new Error(`No local AISStream observation for MMSI ${normalizedMmsi}; add it to the watchlist and run the collector`);
      }
    }
    let digitrafficMessage = "Digitraffic 中没有该 MMSI 的芬兰水域记录";
    if (this.config.vesselDataProvider === "hybrid" || this.config.vesselDataProvider === "digitraffic") {
      if (!options.forceRefresh) {
        const cached = this.digitrafficCache(normalizedMmsi, now);
        if (cached) return cached;
      }
      try {
        const { DigitrafficVesselService } = await import("./digitraffic.js");
        const digitraffic = await new DigitrafficVesselService(this.config, this.fetchFn, this.now).lookup(normalizedMmsi);
        if (digitraffic) {
          this.storeDigitrafficCache(digitraffic, now);
          return digitraffic;
        }
      } catch (error) {
        digitrafficMessage = error instanceof Error ? error.message : String(error);
        if (this.config.vesselDataProvider === "digitraffic") throw error;
      }
      if (this.config.vesselDataProvider === "digitraffic") throw new Error(digitrafficMessage);
    }
    const db = openDatabase(this.config);
    try {
      if (!options.forceRefresh) {
        const cached = db.prepare("SELECT fetched_at AS fetchedAt, expires_at AS expiresAt, payload_json AS payloadJson FROM vessel_cache WHERE provider = 'vesselfinder' AND mmsi = ?")
          .get(normalizedMmsi) as { fetchedAt: string; expiresAt: string; payloadJson: string } | undefined;
        if (cached && new Date(cached.expiresAt) > now) {
          return normalizeSnapshot(normalizedMmsi, JSON.parse(cached.payloadJson) as RawVesselPayload, new Date(cached.fetchedAt), now, true);
        }
      }
      const apiKey = this.config.vesselFinderApiKey?.trim();
      if (!apiKey) {
        if (staleLocal) return staleLocal;
        throw new Error(`${digitrafficMessage}; VESSELFINDER_API_KEY is not configured; obtain an official VesselFinder API key or configure AISStream`);
      }
      const base = this.config.vesselFinderBaseUrl.replace(/\/$/, "");
      const vesselUrl = new URL(`${base}/vessels`);
      vesselUrl.search = new URLSearchParams({
        userkey: apiKey,
        mmsi: normalizedMmsi,
        format: "json",
        extradata: "voyage",
        sat: this.config.vesselIncludeSatellite ? "1" : "0",
        errormode: "409",
      }).toString();
      let vesselResponse: { body: unknown; headers: Headers };
      try { vesselResponse = await this.request(vesselUrl); }
      catch (error) { throw new Error(safeError(error, apiKey)); }
      if (!Array.isArray(vesselResponse.body)) throw new Error("VesselFinder vessels response is not an array");

      const portCallsUrl = new URL(`${base}/portcalls`);
      portCallsUrl.search = new URLSearchParams({
        userkey: apiKey,
        mmsi: normalizedMmsi,
        format: "json",
        interval: String(this.config.vesselPortCallIntervalMinutes),
        limit: "20",
        anchorage: "1",
        errormode: "409",
      }).toString();
      let portCalls: unknown[] = [];
      let portCallsWarning: string | undefined;
      let portCallsCreditCost: string | undefined;
      let portCallsCreditBalance: string | undefined;
      try {
        const response = await this.request(portCallsUrl);
        if (Array.isArray(response.body)) portCalls = response.body;
        else portCallsWarning = "VesselFinder PortCalls response is not an array";
        portCallsCreditCost = response.headers.get("x-api-credit-cost") ?? undefined;
        portCallsCreditBalance = response.headers.get("x-api-balance-new") ?? undefined;
      } catch (error) {
        portCallsWarning = `近期到离港事件不可用：${safeError(error, apiKey)}`;
      }
      const creditCosts = [vesselResponse.headers.get("x-api-credit-cost"), portCallsCreditCost]
        .filter((value): value is string => value !== null && value !== undefined && value.trim() !== "")
        .map(Number)
        .filter(Number.isFinite);
      const payload: RawVesselPayload = {
        vessel: vesselResponse.body as RawVesselPayload["vessel"],
        portCalls: portCalls as RawVesselPayload["portCalls"],
        ...(portCallsWarning ? { portCallsWarning } : {}),
        creditCost: creditCosts.length > 0
          ? String(creditCosts.reduce((sum, value) => sum + value, 0))
          : undefined,
        creditBalance: portCallsCreditBalance ?? vesselResponse.headers.get("x-api-balance-new") ?? undefined,
      };
      const fetchedAt = this.now();
      const expiresAt = new Date(fetchedAt.valueOf() + this.config.vesselCacheTtlMinutes * 60_000);
      db.prepare(`INSERT INTO vessel_cache(provider, mmsi, fetched_at, expires_at, payload_json)
        VALUES ('vesselfinder', ?, ?, ?, ?)
        ON CONFLICT(provider, mmsi) DO UPDATE SET fetched_at = excluded.fetched_at, expires_at = excluded.expires_at, payload_json = excluded.payload_json`)
        .run(normalizedMmsi, fetchedAt.toISOString(), expiresAt.toISOString(), JSON.stringify(payload));
      return normalizeSnapshot(normalizedMmsi, payload, fetchedAt, fetchedAt, false);
    } finally { db.close(); }
  }
}
