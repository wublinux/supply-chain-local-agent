import path from "node:path";
import process from "node:process";
import { config as loadDotEnv } from "dotenv";
import type { AppConfig } from "./types.js";

loadDotEnv({ quiet: true });

function positiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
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
