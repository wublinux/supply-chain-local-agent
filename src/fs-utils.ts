import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { AppConfig } from "./types.js";
import { dataPaths } from "./config.js";

export const SUPPORTED_EXTENSIONS = new Set([".pdf", ".png", ".jpg", ".jpeg", ".webp", ".md", ".txt", ".docx", ".csv", ".xlsx", ".pptx"]);

export function ensureDataDirectories(config: AppConfig): void {
  mkdirSync(config.dataDir, { recursive: true });
  for (const directory of Object.values(dataPaths(config))) mkdirSync(directory, { recursive: true });
}

export async function sha256File(filePath: string): Promise<string> {
  return await new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}

export function normalizeLogicalKey(relativePath: string): string {
  const parsed = path.parse(relativePath);
  return path.join(parsed.dir, parsed.name).normalize().toLocaleLowerCase("zh-CN");
}

export function fileExists(filePath: string | undefined): filePath is string {
  return Boolean(filePath && existsSync(filePath));
}
