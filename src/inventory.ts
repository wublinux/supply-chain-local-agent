import { readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AppConfig, FileInventoryItem } from "./types.js";
import { dataPaths } from "./config.js";
import { ensureDataDirectories, sha256File, SUPPORTED_EXTENSIONS } from "./fs-utils.js";

const execFileAsync = promisify(execFile);

async function walk(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async (entry) => {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return await walk(fullPath);
    return entry.isFile() ? [fullPath] : [];
  }));
  return nested.flat();
}

async function pdfPageCount(filePath: string): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync("pdfinfo", [filePath], { maxBuffer: 2 * 1024 * 1024 });
    const match = stdout.match(/^Pages:\s+(\d+)/m);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

async function pptxSlideCount(filePath: string): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync("unzip", ["-Z1", filePath], { maxBuffer: 10 * 1024 * 1024 });
    const slides = stdout.split(/\r?\n/).filter((entry) => /^ppt\/slides\/slide\d+\.xml$/.test(entry));
    return slides.length || null;
  } catch {
    return null;
  }
}

export async function buildInventory(config: AppConfig, writeReport = true): Promise<FileInventoryItem[]> {
  ensureDataDirectories(config);
  const paths = dataPaths(config);
  const files = (await walk(paths.inbox)).filter((file) => SUPPORTED_EXTENSIONS.has(path.extname(file).toLowerCase()));
  const seen = new Map<string, string>();
  const items: FileInventoryItem[] = [];
  for (const absolutePath of files.sort()) {
    const metadata = await stat(absolutePath);
    const sha256 = await sha256File(absolutePath);
    const relativePath = path.relative(paths.inbox, absolutePath);
    const extension = path.extname(absolutePath).toLowerCase();
    const duplicateOf = seen.get(sha256);
    if (!duplicateOf) seen.set(sha256, relativePath);
    items.push({
      absolutePath,
      relativePath,
      filename: path.basename(absolutePath),
      extension,
      sizeBytes: metadata.size,
      mtimeMs: metadata.mtimeMs,
      sha256,
      pageCount: extension === ".pdf"
        ? await pdfPageCount(absolutePath)
        : extension === ".pptx"
          ? await pptxSlideCount(absolutePath)
          : 1,
      duplicateOf,
    });
  }
  if (writeReport) {
    const reportPath = path.join(paths.reports, `inventory-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
    await writeFile(reportPath, JSON.stringify({ generatedAt: new Date().toISOString(), items }, null, 2), "utf8");
  }
  return items;
}
