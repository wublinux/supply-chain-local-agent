import path from "node:path";
import process from "node:process";
import { config as loadDotEnv } from "dotenv";
import type { AppConfig } from "./types.js";

loadDotEnv({ quiet: true });

function positiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function positiveNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function booleanValue(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const dataDir = path.resolve(overrides.dataDir ?? process.env.KB_DATA_DIR ?? "./data");
  return {
    dataDir,
    dbPath: overrides.dbPath ?? path.join(dataDir, "knowledge.sqlite"),
    obsidianVaultPath: path.resolve(overrides.obsidianVaultPath ?? process.env.KB_OBSIDIAN_VAULT ?? path.join(dataDir, "obsidian-vault")),
    llmBaseUrl: overrides.llmBaseUrl ?? process.env.LLM_BASE_URL,
    llmApiKey: overrides.llmApiKey ?? process.env.LLM_API_KEY,
    textModel: overrides.textModel ?? process.env.LLM_TEXT_MODEL,
    visionModel: overrides.visionModel ?? process.env.LLM_VISION_MODEL,
    embeddingModel: overrides.embeddingModel ?? process.env.EMBEDDING_MODEL,
    lowTextThreshold: overrides.lowTextThreshold ?? positiveInteger(process.env.KB_LOW_TEXT_THRESHOLD, 160),
    chunkSize: overrides.chunkSize ?? positiveInteger(process.env.KB_CHUNK_SIZE, 1200),
    chunkOverlap: overrides.chunkOverlap ?? positiveInteger(process.env.KB_CHUNK_OVERLAP, 160),
    topK: overrides.topK ?? positiveInteger(process.env.KB_TOP_K, 5),
    vesselDataProvider: overrides.vesselDataProvider ?? (["vesselfinder", "aisstream", "digitraffic"].includes(process.env.VESSEL_DATA_PROVIDER ?? "")
      ? process.env.VESSEL_DATA_PROVIDER as "vesselfinder" | "aisstream" | "digitraffic"
      : "hybrid"),
    vesselFinderApiKey: overrides.vesselFinderApiKey ?? process.env.VESSELFINDER_API_KEY,
    vesselFinderBaseUrl: overrides.vesselFinderBaseUrl ?? process.env.VESSELFINDER_BASE_URL ?? "https://api.vesselfinder.com",
    vesselCacheTtlMinutes: overrides.vesselCacheTtlMinutes ?? positiveInteger(process.env.VESSEL_CACHE_TTL_MINUTES, 30),
    vesselPortCallIntervalMinutes: overrides.vesselPortCallIntervalMinutes ?? positiveInteger(process.env.VESSEL_PORTCALL_INTERVAL_MINUTES, 43200),
    vesselIncludeSatellite: overrides.vesselIncludeSatellite ?? booleanValue(process.env.VESSELFINDER_INCLUDE_SATELLITE, false),
    aisStreamApiKey: overrides.aisStreamApiKey ?? process.env.AISSTREAM_API_KEY,
    aisStreamUrl: overrides.aisStreamUrl ?? process.env.AISSTREAM_URL ?? "wss://stream.aisstream.io/v0/stream",
    aisStreamMaxAgeMinutes: overrides.aisStreamMaxAgeMinutes ?? positiveInteger(process.env.AISSTREAM_MAX_AGE_MINUTES, 30),
    aisHistoryDays: overrides.aisHistoryDays ?? positiveInteger(process.env.AIS_HISTORY_DAYS, 30),
    aisPortRadiusNauticalMiles: overrides.aisPortRadiusNauticalMiles ?? positiveNumber(process.env.AIS_PORT_RADIUS_NM, 8),
    aisPortMinDwellMinutes: overrides.aisPortMinDwellMinutes ?? positiveInteger(process.env.AIS_PORT_MIN_DWELL_MINUTES, 15),
    digitrafficBaseUrl: overrides.digitrafficBaseUrl ?? process.env.DIGITRAFFIC_BASE_URL ?? "https://meri.digitraffic.fi",
    digitrafficUser: overrides.digitrafficUser ?? process.env.DIGITRAFFIC_USER ?? "SupplyChainLocalAgent/0.4",
  };
}

export function dataPaths(config: AppConfig) {
  const at = (name: string) => path.join(config.dataDir, name);
  return {
    inbox: at("inbox"),
    originals: at("originals"),
    derived: at("derived"),
    review: at("review"),
    approved: at("approved"),
    reports: at("reports"),
    obsidianVault: config.obsidianVaultPath,
  };
}
