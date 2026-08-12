import type { AppConfig, VesselMovementSnapshot, VesselPortEvent } from "./types.js";
import { navigationStatusZh, relativeTimeZh } from "./vessel.js";

type FetchLike = typeof fetch;

interface LocationFeatureCollection {
  dataUpdatedTime?: string;
  features?: Array<{
    mmsi?: number;
    geometry?: { coordinates?: unknown[] };
    properties?: {
      mmsi?: number;
      sog?: number;
      cog?: number;
      navStat?: number;
      heading?: number;
      timestampExternal?: number;
    };
  }>;
}

interface VesselMetadata {
  name?: string;
  timestamp?: number;
  mmsi?: number;
  imo?: number;
  callSign?: string;
  destination?: string;
  eta?: number;
}

interface PortAreaDetails {
  ata?: string;
  atd?: string;
  portAreaName?: string;
}

interface PortCall {
  portCallTimestamp?: string;
  portToVisit?: string;
  prevPort?: string;
  nextPort?: string;
  vesselName?: string;
  mmsi?: number;
  portAreaDetails?: PortAreaDetails[];
}

interface PortCallsResponse {
  dataUpdatedTime?: string;
  portCalls?: PortCall[];
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function number(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function date(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.valueOf()) ? null : parsed;
}

function portDisplayName(area: PortAreaDetails, call: PortCall): string | null {
  const areaName = text(area.portAreaName);
  const normalized = areaName?.toLocaleLowerCase();
  if (normalized && !["ei tiedossa", "unknown", "not known"].includes(normalized)) return areaName;
  return text(call.portToVisit)?.replace(/\s+/g, "") ?? areaName;
}

function decodeAisEta(value: number | undefined): string | null {
  if (!Number.isInteger(value)) return null;
  const month = (value! >> 16) & 0x0f;
  const day = (value! >> 11) & 0x1f;
  const hour = (value! >> 6) & 0x1f;
  const minute = value! & 0x3f;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return null;
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${pad(month)}-${pad(day)} ${pad(hour)}:${pad(minute)} UTC（AIS 未提供年份）`;
}

function eventFrom(timestamp: string | undefined, event: "arrival" | "departure", call: PortCall, area: PortAreaDetails, now: Date, cutoff: Date): VesselPortEvent | null {
  const parsed = date(timestamp);
  if (!parsed || parsed < cutoff || parsed.valueOf() > now.valueOf() + 5 * 60_000) return null;
  const ageHours = Math.max(0, (now.valueOf() - parsed.valueOf()) / 3_600_000);
  return {
    event,
    timestamp: parsed.toISOString(),
    port: portDisplayName(area, call),
    country: "Finland",
    locode: text(call.portToVisit)?.replace(/\s+/g, "") ?? null,
    ageHours: Number(ageHours.toFixed(2)),
    relativeTimeZh: relativeTimeZh(ageHours),
    source: "digitraffic_portcalls",
    inferred: false,
  };
}

function summary(snapshot: Omit<VesselMovementSnapshot, "summaryZh" | "cacheHit">): string {
  const name = snapshot.vessel.name ?? `MMSI ${snapshot.mmsi}`;
  const parts = [`${name}当前状态：${snapshot.current.navigationStatus}`];
  if (snapshot.current.ageMinutes !== null) parts.push(`最近 AIS 更新于${relativeTimeZh(snapshot.current.ageMinutes / 60)}`);
  if (snapshot.latestArrival) parts.push(`最近到港：${snapshot.latestArrival.port ?? "未知港口"}（${snapshot.latestArrival.relativeTimeZh}）`);
  if (snapshot.latestDeparture) parts.push(`最近离港：${snapshot.latestDeparture.port ?? "未知港口"}（${snapshot.latestDeparture.relativeTimeZh}）`);
  if (snapshot.current.destination) parts.push(`AIS 申报目的地：${snapshot.current.destination}`);
  return `${parts.join("；")}。`;
}

export class DigitrafficVesselService {
  constructor(
    private readonly config: AppConfig,
    private readonly fetchFn: FetchLike = fetch,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private async request(pathname: string, search?: URLSearchParams, allowMissing = false): Promise<unknown | null> {
    const base = this.config.digitrafficBaseUrl.replace(/\/$/, "");
    const url = new URL(`${base}${pathname}`);
    if (search) url.search = search.toString();
    const response = await this.fetchFn(url, {
      headers: {
        accept: "application/json",
        "accept-encoding": "gzip",
        "digitraffic-user": this.config.digitrafficUser,
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (allowMissing && response.status === 404) return null;
    if (!response.ok) throw new Error(`Digitraffic HTTP ${response.status}`);
    return await response.json();
  }

  async lookup(mmsi: string): Promise<VesselMovementSnapshot | null> {
    const now = this.now();
    const locationPayload = await this.request("/api/ais/v1/locations", new URLSearchParams({ mmsi })) as LocationFeatureCollection;
    const feature = locationPayload.features?.find((item) => String(item.mmsi ?? item.properties?.mmsi) === mmsi);
    const coordinates = feature?.geometry?.coordinates;
    const longitude = number(coordinates?.[0]);
    const latitude = number(coordinates?.[1]);
    const properties = feature?.properties;
    if (!feature || latitude === null || longitude === null || !properties) return null;

    const from = new Date(now.valueOf() - this.config.aisHistoryDays * 86_400_000).toISOString();
    const cutoff = new Date(from);
    const [metadataPayload, callsPayload] = await Promise.all([
      this.request(`/api/ais/v1/vessels/${mmsi}`, undefined, true),
      this.request("/api/port-call/v1/port-calls", new URLSearchParams({ mmsi, from, to: now.toISOString() })),
    ]);
    const metadata = (metadataPayload ?? {}) as VesselMetadata;
    const calls = callsPayload as PortCallsResponse;
    const events = (calls.portCalls ?? []).flatMap((call) => (call.portAreaDetails ?? []).flatMap((area) => [
      eventFrom(area.ata, "arrival", call, area, now, cutoff),
      eventFrom(area.atd, "departure", call, area, now, cutoff),
    ])).filter((item): item is VesselPortEvent => item !== null)
      .sort((left, right) => right.timestamp.localeCompare(left.timestamp));
    const positionAt = number(properties.timestampExternal) === null ? null : new Date(properties.timestampExternal!);
    const positionValid = positionAt && !Number.isNaN(positionAt.valueOf());
    const ageMinutes = positionValid ? Math.max(0, (now.valueOf() - positionAt.valueOf()) / 60_000) : null;
    const navStatus = number(properties.navStat);
    const imo = number(metadata.imo);
    const mostRecentCall = (calls.portCalls ?? []).sort((left, right) => (right.portCallTimestamp ?? "").localeCompare(left.portCallTimestamp ?? ""))[0];
    const base = {
      provider: "digitraffic" as const,
      mmsi,
      fetchedAt: date(locationPayload.dataUpdatedTime)?.toISOString() ?? now.toISOString(),
      vessel: { name: text(metadata.name), imo: imo !== null && imo > 0 ? imo : null, callsign: text(metadata.callSign) },
      current: {
        timestamp: positionValid ? positionAt.toISOString() : null,
        ageMinutes: ageMinutes === null ? null : Number(ageMinutes.toFixed(1)),
        latitude, longitude,
        speedKnots: number(properties.sog), courseDegrees: properties.cog === 360 ? null : number(properties.cog),
        headingDegrees: properties.heading === 511 ? null : number(properties.heading),
        navigationStatusCode: navStatus, navigationStatus: navigationStatusZh(navStatus),
        destination: text(metadata.destination), destinationLocode: null,
        eta: decodeAisEta(metadata.eta), source: "terrestrial" as const, zone: "Finnish waterways",
      },
      recentEvents: events,
      latestArrival: events.find((item) => item.event === "arrival") ?? null,
      latestDeparture: events.find((item) => item.event === "departure") ?? null,
      lastVoyage: mostRecentCall ? {
        departureAt: events.find((item) => item.event === "departure")?.timestamp ?? null,
        lastPort: text(mostRecentCall.prevPort), lastCountry: null,
        locode: text(mostRecentCall.prevPort)?.replace(/\s+/g, "") ?? null,
      } : null,
      warnings: [
        "Digitraffic 是无需密钥的芬兰水域开放数据；范围外 MMSI 通常没有结果。",
        "Portnet 港口事件按原样提供，时间可能存在异常；不得代替港口或船公司确认。",
        properties.navStat === 0 && number(properties.sog) !== null && number(properties.sog)! <= 0.5
          ? "AIS 申报为航行中但对地速度接近 0，状态可能未及时更新。" : undefined,
        positionValid && positionAt.valueOf() > now.valueOf() + 5 * 60_000 ? "AIS 位置时间异常地晚于当前时间" : undefined,
        ageMinutes !== null && ageMinutes > this.config.aisStreamMaxAgeMinutes ? `Digitraffic AIS 位置已超过 ${Math.floor(ageMinutes)} 分钟` : undefined,
      ].filter((item): item is string => Boolean(item)),
    };
    return { ...base, cacheHit: false, summaryZh: summary(base) };
  }
}
