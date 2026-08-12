import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { AppConfig } from "./types.js";
import { openDatabase, type SqliteDatabase } from "./database.js";

interface PortRow {
  portId: string;
  name: string;
  alternateName: string | null;
  countryCode: string | null;
  locode: string | null;
  latitude: number;
  longitude: number;
}

interface ObservationRow {
  observedAt: string;
  latitude: number | null;
  longitude: number | null;
  speedKnots: number | null;
  navStatus: number | null;
}

export interface InferredPortTransition {
  event: "arrival" | "departure";
  timestamp: string;
  port: string;
  country: string | null;
  locode: string | null;
}

export interface PortCatalogStatus {
  source: "nga_wpi";
  ports: number;
  importedAt: string | null;
  sourceSha256: string | null;
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]!;
    if (quoted) {
      if (character === '"' && text[index + 1] === '"') { field += '"'; index += 1; }
      else if (character === '"') quoted = false;
      else field += character;
    } else if (character === '"') quoted = true;
    else if (character === ",") { row.push(field); field = ""; }
    else if (character === "\n") {
      row.push(field.replace(/\r$/, ""));
      if (row.some((value) => value.trim())) rows.push(row);
      row = [];
      field = "";
    } else field += character;
  }
  if (field || row.length) {
    row.push(field.replace(/\r$/, ""));
    if (row.some((value) => value.trim())) rows.push(row);
  }
  if (quoted) throw new Error("Port catalog CSV contains an unclosed quoted field");
  return rows;
}

function normalizedHeader(value: string): string {
  return value.replace(/^\uFEFF/, "").toLocaleLowerCase().replace(/[^a-z0-9]/g, "");
}

function headerIndex(headers: string[], ...aliases: string[]): number {
  const normalized = headers.map(normalizedHeader);
  return normalized.findIndex((header) => aliases.includes(header));
}

function optionalCell(row: string[], index: number): string | null {
  if (index < 0) return null;
  return row[index]?.trim() || null;
}

function numericCell(row: string[], index: number): number | null {
  const value = optionalCell(row, index);
  if (value === null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export async function importNgaWorldPortIndex(config: AppConfig, csvPath: string): Promise<{ imported: number; skipped: number; importedAt: string; sourceSha256: string }> {
  const bytes = await readFile(csvPath);
  const sourceSha256 = createHash("sha256").update(bytes).digest("hex");
  const rows = parseCsv(bytes.toString("utf8"));
  const headers = rows.shift();
  if (!headers) throw new Error("Port catalog CSV is empty");
  const indexes = {
    id: headerIndex(headers, "oid", "objectid", "worldportindexnumber", "wpinumber"),
    name: headerIndex(headers, "mainportname", "portname"),
    alternateName: headerIndex(headers, "alternateportname"),
    countryCode: headerIndex(headers, "countrycode", "wpicountrycode"),
    locode: headerIndex(headers, "unlocode"),
    latitude: headerIndex(headers, "latitude"),
    longitude: headerIndex(headers, "longitude"),
  };
  if (indexes.name < 0 || indexes.latitude < 0 || indexes.longitude < 0) {
    throw new Error("Port catalog must contain Main Port Name, Latitude and Longitude columns");
  }
  const parsed: PortRow[] = [];
  const usedIds = new Set<string>();
  let skipped = 0;
  for (const [index, row] of rows.entries()) {
    const name = optionalCell(row, indexes.name);
    const latitude = numericCell(row, indexes.latitude);
    const longitude = numericCell(row, indexes.longitude);
    if (!name || latitude === null || longitude === null
      || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
      skipped += 1;
      continue;
    }
    const basePortId = optionalCell(row, indexes.id) ?? `row-${index + 2}`;
    const portId = usedIds.has(basePortId) ? `${basePortId}:row-${index + 2}` : basePortId;
    usedIds.add(portId);
    parsed.push({
      portId,
      name,
      alternateName: optionalCell(row, indexes.alternateName),
      countryCode: optionalCell(row, indexes.countryCode),
      locode: optionalCell(row, indexes.locode)?.replace(/\s+/g, "") || null,
      latitude,
      longitude,
    });
  }
  if (parsed.length === 0) throw new Error("Port catalog contains no valid port rows");
  const importedAt = new Date().toISOString();
  const db = openDatabase(config);
  try {
    const replace = db.transaction(() => {
      db.prepare("DELETE FROM port_reference WHERE source = 'nga_wpi'").run();
      const insert = db.prepare(`INSERT INTO port_reference(
        source, port_id, name, alternate_name, country_code, locode,
        latitude, longitude, source_sha256, imported_at
      ) VALUES ('nga_wpi', ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const port of parsed) insert.run(
        port.portId, port.name, port.alternateName, port.countryCode, port.locode,
        port.latitude, port.longitude, sourceSha256, importedAt,
      );
    });
    replace();
  } finally { db.close(); }
  return { imported: parsed.length, skipped, importedAt, sourceSha256 };
}

export function portCatalogStatus(config: AppConfig): PortCatalogStatus {
  const db = openDatabase(config);
  try {
    const row = db.prepare(`SELECT COUNT(*) AS ports, MAX(imported_at) AS importedAt,
      MAX(source_sha256) AS sourceSha256 FROM port_reference WHERE source = 'nga_wpi'`).get() as {
        ports: number; importedAt: string | null; sourceSha256: string | null;
      };
    return { source: "nga_wpi", ports: Number(row.ports), importedAt: row.importedAt, sourceSha256: row.sourceSha256 };
  } finally { db.close(); }
}

function haversineNauticalMiles(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const radians = (degrees: number) => degrees * Math.PI / 180;
  const deltaLatitude = radians(lat2 - lat1);
  const deltaLongitude = radians(lon2 - lon1);
  const a = Math.sin(deltaLatitude / 2) ** 2
    + Math.cos(radians(lat1)) * Math.cos(radians(lat2)) * Math.sin(deltaLongitude / 2) ** 2;
  const bounded = Math.min(1, Math.max(0, a));
  return 3440.065 * 2 * Math.atan2(Math.sqrt(bounded), Math.sqrt(1 - bounded));
}

type PortGrid = Map<string, PortRow[]>;

function gridKey(latitudeCell: number, longitudeCell: number): string {
  const wrappedLongitude = ((longitudeCell + 180) % 360 + 360) % 360 - 180;
  return `${latitudeCell}:${wrappedLongitude}`;
}

function buildPortGrid(db: SqliteDatabase): PortGrid {
  const ports = db.prepare(`SELECT port_id AS portId, name, alternate_name AS alternateName,
      country_code AS countryCode, locode, latitude, longitude FROM port_reference`).all() as PortRow[];
  const grid: PortGrid = new Map();
  for (const port of ports) {
    const key = gridKey(Math.floor(port.latitude), Math.floor(port.longitude));
    const bucket = grid.get(key) ?? [];
    bucket.push(port);
    grid.set(key, bucket);
  }
  return grid;
}

function nearestPort(grid: PortGrid, latitude: number, longitude: number, radiusNauticalMiles: number): PortRow | null {
  const latitudeCell = Math.floor(latitude);
  const longitudeCell = Math.floor(longitude);
  const latitudeCells = Math.max(1, Math.ceil(radiusNauticalMiles / 60));
  const longitudeDelta = radiusNauticalMiles / Math.max(1, 60 * Math.cos(latitude * Math.PI / 180));
  const longitudeCells = Math.max(1, Math.ceil(longitudeDelta));
  const candidates: PortRow[] = [];
  for (let latOffset = -latitudeCells; latOffset <= latitudeCells; latOffset += 1) {
    for (let lonOffset = -longitudeCells; lonOffset <= longitudeCells; lonOffset += 1) {
      candidates.push(...(grid.get(gridKey(latitudeCell + latOffset, longitudeCell + lonOffset)) ?? []));
    }
  }
  let nearest: { port: PortRow; distance: number } | null = null;
  for (const port of candidates) {
    const distance = haversineNauticalMiles(latitude, longitude, port.latitude, port.longitude);
    if (distance <= radiusNauticalMiles && (!nearest || distance < nearest.distance)) nearest = { port, distance };
  }
  return nearest?.port ?? null;
}

function validDate(value: string): Date | null {
  const parsed = new Date(value);
  return Number.isNaN(parsed.valueOf()) ? null : parsed;
}

export function inferAisPortTransitions(config: AppConfig, db: SqliteDatabase, mmsi: string, now = new Date()): InferredPortTransition[] {
  const cutoff = new Date(now.valueOf() - config.aisHistoryDays * 86_400_000).toISOString();
  const observations = db.prepare(`SELECT observation.observed_at AS observedAt,
      observation.latitude, observation.longitude, observation.speed_knots AS speedKnots,
      observation.nav_status AS navStatus
    FROM ais_observations observation
    JOIN (
      SELECT MIN(id) AS id FROM ais_observations
      WHERE mmsi = ? AND observed_at >= ?
      GROUP BY CAST(strftime('%s', observed_at) / 300 AS INTEGER)
    ) sample ON sample.id = observation.id
    ORDER BY observation.observed_at ASC, observation.id ASC`).all(mmsi, cutoff) as ObservationRow[];
  const portGrid = buildPortGrid(db);
  type Session = { port: PortRow; start: string; end: string; count: number; exitAt: string | null };
  const sessions: Session[] = [];
  let active: Session | null = null;
  for (const observation of observations) {
    const hasPosition = typeof observation.latitude === "number" && typeof observation.longitude === "number";
    const stopped = (typeof observation.speedKnots === "number" && observation.speedKnots <= 1.5)
      || observation.navStatus === 1 || observation.navStatus === 5;
    const port = hasPosition && stopped
      ? nearestPort(portGrid, observation.latitude!, observation.longitude!, config.aisPortRadiusNauticalMiles)
      : null;
    if (active && port?.portId === active.port.portId) {
      active.end = observation.observedAt;
      active.count += 1;
      continue;
    }
    if (active) {
      active.exitAt = observation.observedAt;
      sessions.push(active);
      active = null;
    }
    if (port) active = { port, start: observation.observedAt, end: observation.observedAt, count: 1, exitAt: null };
  }
  if (active) sessions.push(active);

  const transitions: InferredPortTransition[] = [];
  for (const session of sessions) {
    const start = validDate(session.start);
    const end = validDate(session.end);
    if (!start || !end || session.count < 2 || end.valueOf() - start.valueOf() < config.aisPortMinDwellMinutes * 60_000) continue;
    const shared = { port: session.port.name, country: session.port.countryCode, locode: session.port.locode };
    transitions.push({ event: "arrival", timestamp: start.toISOString(), ...shared });
    const departure = session.exitAt ? validDate(session.exitAt) : null;
    if (departure) transitions.push({ event: "departure", timestamp: departure.toISOString(), ...shared });
  }
  return transitions.sort((left, right) => right.timestamp.localeCompare(left.timestamp)).slice(0, 20);
}
