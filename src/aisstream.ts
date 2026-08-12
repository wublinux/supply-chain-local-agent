import type { AppConfig, VesselMovementSnapshot } from "./types.js";
import { openDatabase } from "./database.js";
import { navigationStatusZh, relativeTimeZh } from "./vessel.js";
import { inferAisPortTransitions } from "./ports.js";

interface AisStreamEnvelope {
  MessageType?: string;
  Metadata?: Record<string, unknown>;
  Message?: Record<string, Record<string, unknown>>;
  error?: string;
}

interface ParsedAisMessage {
  mmsi: string;
  observedAt: string;
  positionAt: string | null;
  messageType: string;
  latitude: number | null;
  longitude: number | null;
  speedKnots: number | null;
  courseDegrees: number | null;
  headingDegrees: number | null;
  navStatus: number | null;
  name: string | null;
  imo: number | null;
  callsign: string | null;
  destination: string | null;
  eta: string | null;
}

const POSITION_TYPES = new Set([
  "PositionReport",
  "StandardClassBPositionReport",
  "ExtendedClassBPositionReport",
  "LongRangeAisBroadcastMessage",
]);

function numberValue(...values: unknown[]): number | null {
  for (const value of values) if (typeof value === "number" && Number.isFinite(value)) return value;
  return null;
}

function textValue(...values: unknown[]): string | null {
  for (const value of values) if (typeof value === "string" && value.trim()) return value.trim();
  return null;
}

function isoTime(value: unknown, fallback: Date): string {
  if (typeof value !== "string") return fallback.toISOString();
  const parsed = new Date(value.replace(/ \+0000 UTC$/i, "Z").replace(" ", "T"));
  return Number.isNaN(parsed.valueOf()) ? fallback.toISOString() : parsed.toISOString();
}

export function parseAisStreamMessage(envelope: AisStreamEnvelope, receivedAt = new Date()): ParsedAisMessage | null {
  const messageType = textValue(envelope.MessageType);
  if (!messageType || envelope.error) return null;
  const metadata = envelope.Metadata ?? {};
  const body = envelope.Message?.[messageType] ?? {};
  const rawMmsi = numberValue(metadata.MMSI, body.UserID) ?? textValue(metadata.MMSI, body.UserID);
  const mmsi = rawMmsi === null ? "" : String(rawMmsi).padStart(9, "0");
  if (!/^\d{9}$/.test(mmsi)) return null;
  const isPosition = POSITION_TYPES.has(messageType);
  const observedAt = isoTime(metadata.time_utc, receivedAt);
  const heading = numberValue(body.TrueHeading, body.Heading);
  return {
    mmsi,
    observedAt,
    positionAt: isPosition ? observedAt : null,
    messageType,
    latitude: numberValue(body.Latitude, metadata.Latitude, metadata.latitude),
    longitude: numberValue(body.Longitude, metadata.Longitude, metadata.longitude),
    speedKnots: numberValue(body.Sog, body.SpeedOverGround),
    courseDegrees: numberValue(body.Cog, body.CourseOverGround),
    headingDegrees: heading === 511 ? null : heading,
    navStatus: numberValue(body.NavigationalStatus, body.NavStatus),
    name: textValue(body.Name, body.ShipName, metadata.ShipName),
    imo: numberValue(body.ImoNumber, body.IMO, metadata.IMO),
    callsign: textValue(body.CallSign, body.Callsign, metadata.CallSign),
    destination: textValue(body.Destination, metadata.Destination),
    eta: textValue(body.Eta, body.ETA, metadata.ETA),
  };
}

export class AisStreamStore {
  constructor(private readonly config: AppConfig) {}

  addWatch(mmsi: string, label?: string): void {
    if (!/^\d{9}$/.test(mmsi)) throw new Error("MMSI must contain exactly 9 digits");
    const db = openDatabase(this.config);
    try {
      db.prepare(`INSERT INTO vessel_watchlist(mmsi, label, enabled, added_at) VALUES (?, ?, 1, ?)
        ON CONFLICT(mmsi) DO UPDATE SET label = excluded.label, enabled = 1`).run(mmsi, label?.trim() || null, new Date().toISOString());
    } finally { db.close(); }
  }

  removeWatch(mmsi: string): void {
    const db = openDatabase(this.config);
    try { db.prepare("UPDATE vessel_watchlist SET enabled = 0 WHERE mmsi = ?").run(mmsi); }
    finally { db.close(); }
  }

  listWatch(): Array<{ mmsi: string; label: string | null; enabled: boolean; addedAt: string }> {
    const db = openDatabase(this.config);
    try {
      return (db.prepare("SELECT mmsi, label, enabled, added_at AS addedAt FROM vessel_watchlist ORDER BY added_at").all() as Array<{ mmsi: string; label: string | null; enabled: number; addedAt: string }>)
        .map((item) => ({ ...item, enabled: item.enabled === 1 }));
    } finally { db.close(); }
  }

  pruneObservations(retentionDays = 30): number {
    const days = Math.min(Math.max(Math.floor(retentionDays), 1), 365);
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
    const db = openDatabase(this.config);
    try { return db.prepare("DELETE FROM ais_observations WHERE observed_at < ?").run(cutoff).changes; }
    finally { db.close(); }
  }

  ingest(envelope: AisStreamEnvelope, receivedAt = new Date()): ParsedAisMessage | null {
    if (envelope.error) throw new Error(`AISStream: ${envelope.error}`);
    const parsed = parseAisStreamMessage(envelope, receivedAt);
    if (!parsed) return null;
    const db = openDatabase(this.config);
    try {
      const transaction = db.transaction(() => {
        db.prepare(`INSERT INTO ais_latest(
          mmsi, observed_at, position_at, message_type, latitude, longitude, speed_knots,
          course_degrees, heading_degrees, nav_status, name, imo, callsign, destination, eta, raw_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(mmsi) DO UPDATE SET
          observed_at = excluded.observed_at,
          position_at = COALESCE(excluded.position_at, ais_latest.position_at),
          message_type = excluded.message_type,
          latitude = COALESCE(excluded.latitude, ais_latest.latitude),
          longitude = COALESCE(excluded.longitude, ais_latest.longitude),
          speed_knots = COALESCE(excluded.speed_knots, ais_latest.speed_knots),
          course_degrees = COALESCE(excluded.course_degrees, ais_latest.course_degrees),
          heading_degrees = COALESCE(excluded.heading_degrees, ais_latest.heading_degrees),
          nav_status = COALESCE(excluded.nav_status, ais_latest.nav_status),
          name = COALESCE(excluded.name, ais_latest.name),
          imo = COALESCE(excluded.imo, ais_latest.imo),
          callsign = COALESCE(excluded.callsign, ais_latest.callsign),
          destination = COALESCE(excluded.destination, ais_latest.destination),
          eta = COALESCE(excluded.eta, ais_latest.eta),
          raw_json = excluded.raw_json`).run(
          parsed.mmsi, parsed.observedAt, parsed.positionAt, parsed.messageType,
          parsed.latitude, parsed.longitude, parsed.speedKnots, parsed.courseDegrees,
          parsed.headingDegrees, parsed.navStatus, parsed.name, parsed.imo,
          parsed.callsign, parsed.destination, parsed.eta, JSON.stringify(envelope),
        );
        if (parsed.positionAt) db.prepare(`INSERT INTO ais_observations(
          mmsi, observed_at, message_type, latitude, longitude, speed_knots,
          course_degrees, heading_degrees, nav_status, raw_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          parsed.mmsi, parsed.positionAt, parsed.messageType, parsed.latitude, parsed.longitude,
          parsed.speedKnots, parsed.courseDegrees, parsed.headingDegrees, parsed.navStatus, JSON.stringify(envelope),
        );
      });
      transaction();
      return parsed;
    } finally { db.close(); }
  }

  lookup(mmsi: string, now = new Date()): VesselMovementSnapshot | null {
    const db = openDatabase(this.config);
    try {
      const row = db.prepare(`SELECT mmsi, observed_at AS observedAt, position_at AS positionAt,
        latitude, longitude, speed_knots AS speedKnots, course_degrees AS courseDegrees,
        heading_degrees AS headingDegrees, nav_status AS navStatus, name, imo, callsign,
        destination, eta FROM ais_latest WHERE mmsi = ?`).get(mmsi) as Record<string, unknown> | undefined;
      if (!row) return null;
      const positionAt = typeof row.positionAt === "string" ? new Date(row.positionAt) : null;
      const ageMinutes = positionAt && !Number.isNaN(positionAt.valueOf()) ? Math.max(0, (now.valueOf() - positionAt.valueOf()) / 60_000) : null;
      const navStatus = numberValue(row.navStatus);
      const recentEvents = inferAisPortTransitions(this.config, db, mmsi, now).map((item) => {
        const ageHours = Math.max(0, (now.valueOf() - new Date(item.timestamp).valueOf()) / 3_600_000);
        return {
          ...item,
          ageHours: Number(ageHours.toFixed(2)),
          relativeTimeZh: relativeTimeZh(ageHours),
          source: "ais_geofence_inference" as const,
          inferred: true,
        };
      });
      const snapshotBase = {
        provider: "aisstream" as const,
        mmsi,
        fetchedAt: String(row.observedAt),
        vessel: { name: textValue(row.name), imo: numberValue(row.imo), callsign: textValue(row.callsign) },
        current: {
          timestamp: positionAt?.toISOString() ?? null,
          ageMinutes: ageMinutes === null ? null : Number(ageMinutes.toFixed(1)),
          latitude: numberValue(row.latitude), longitude: numberValue(row.longitude),
          speedKnots: numberValue(row.speedKnots), courseDegrees: numberValue(row.courseDegrees),
          headingDegrees: numberValue(row.headingDegrees), navigationStatusCode: navStatus,
          navigationStatus: navigationStatusZh(navStatus), destination: textValue(row.destination),
          destinationLocode: null, eta: textValue(row.eta), source: "unknown" as const, zone: null,
        },
        recentEvents,
        latestArrival: recentEvents.find((item) => item.event === "arrival") ?? null,
        latestDeparture: recentEvents.find((item) => item.event === "departure") ?? null,
        lastVoyage: null,
        warnings: [
          recentEvents.length > 0
            ? "到港/离港事件由本地 AIS 轨迹和 NGA World Port Index 地理围栏推断，不是港口或船公司的官方 PortCalls。"
            : "AISStream 是免费实时流；本地尚无可推断的到离港事件。请导入 NGA World Port Index 并持续采集，或用 VesselFinder/区域开放接口补全官方 PortCalls。",
          ageMinutes !== null && ageMinutes > this.config.aisStreamMaxAgeMinutes ? `本地 AISStream 位置已超过 ${Math.floor(ageMinutes)} 分钟` : undefined,
        ].filter((value): value is string => Boolean(value)),
      };
      const name = snapshotBase.vessel.name ?? `MMSI ${mmsi}`;
      const freshness = ageMinutes === null ? "更新时间未知" : `最近更新于${relativeTimeZh(ageMinutes / 60)}`;
      const arrival = snapshotBase.latestArrival ? `；推断最近到港：${snapshotBase.latestArrival.port}（${snapshotBase.latestArrival.relativeTimeZh}）` : "";
      const departure = snapshotBase.latestDeparture ? `；推断最近离港：${snapshotBase.latestDeparture.port}（${snapshotBase.latestDeparture.relativeTimeZh}）` : "";
      return { ...snapshotBase, cacheHit: true, summaryZh: `${name}当前状态：${snapshotBase.current.navigationStatus}；${freshness}${arrival}${departure}。` };
    } finally { db.close(); }
  }
}

export class AisStreamCollector {
  private readonly store: AisStreamStore;
  constructor(private readonly config: AppConfig) { this.store = new AisStreamStore(config); }

  private async runConnection(mmsi: string[], signal?: AbortSignal): Promise<void> {
    const apiKey = this.config.aisStreamApiKey?.trim();
    if (!apiKey) throw new Error("AISSTREAM_API_KEY is not configured; create a free AISStream key and set it locally");
    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(this.config.aisStreamUrl);
      let opened = false;
      const abort = () => { socket.close(1000, "shutdown"); resolve(); };
      signal?.addEventListener("abort", abort, { once: true });
      socket.addEventListener("open", () => {
        opened = true;
        socket.send(JSON.stringify({
          APIKey: apiKey,
          BoundingBoxes: [[[-90, -180], [90, 180]]],
          FiltersShipMMSI: mmsi,
          FilterMessageTypes: ["PositionReport", "StandardClassBPositionReport", "ExtendedClassBPositionReport", "LongRangeAisBroadcastMessage", "ShipStaticData", "StaticDataReport"],
        }));
      });
      socket.addEventListener("message", (event) => {
        try { this.store.ingest(JSON.parse(String(event.data)) as AisStreamEnvelope); }
        catch (error) { console.error(error instanceof Error ? error.message : String(error)); }
      });
      socket.addEventListener("error", () => reject(new Error("AISStream WebSocket connection failed")));
      socket.addEventListener("close", () => {
        signal?.removeEventListener("abort", abort);
        if (signal?.aborted) resolve();
        else reject(new Error(opened ? "AISStream connection closed" : "AISStream connection failed before opening"));
      });
    });
  }

  async run(signal?: AbortSignal): Promise<void> {
    this.store.pruneObservations(this.config.aisHistoryDays);
    const mmsi = this.store.listWatch().filter((item) => item.enabled).map((item) => item.mmsi);
    if (mmsi.length === 0) throw new Error("Vessel watchlist is empty; add at least one MMSI first");
    if (mmsi.length > 50) throw new Error("AISStream supports at most 50 MMSI values per subscription");
    let delayMs = 1_000;
    while (!signal?.aborted) {
      try { await this.runConnection(mmsi, signal); delayMs = 1_000; }
      catch (error) {
        if (signal?.aborted) break;
        console.error(error instanceof Error ? error.message : String(error));
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        delayMs = Math.min(delayMs * 2, 30_000);
      }
    }
  }
}
