import { execFile } from "node:child_process";
import { copyFile, mkdir, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import ExcelJS from "exceljs";
import mammoth from "mammoth";
import type { AppConfig, ExtractedDocument, ExtractedPage, SourceKind } from "./types.js";
import type { OpenAICompatibleClient } from "./llm.js";

const execFileAsync = promisify(execFile);
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);

function decodeXmlEntities(value: string): string {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (match, entity: string) => {
    if (entity.startsWith("#x")) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
    if (entity.startsWith("#")) return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
    return named[entity.toLowerCase()] ?? match;
  });
}

interface PptxSlideEntry {
  path: string;
  hidden: boolean;
}

async function readZipEntry(filePath: string, entry: string): Promise<string> {
  const { stdout } = await execFileAsync("unzip", ["-p", filePath, entry], { maxBuffer: 20 * 1024 * 1024 });
  return stdout;
}

function xmlAttribute(tag: string, name: string): string | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return tag.match(new RegExp(`(?:^|\\s)${escaped}="([^"]*)"`))?.[1];
}

async function pptxSlideEntries(filePath: string): Promise<PptxSlideEntry[]> {
  const presentation = await readZipEntry(filePath, "ppt/presentation.xml");
  const relationships = await readZipEntry(filePath, "ppt/_rels/presentation.xml.rels");
  const targets = new Map<string, string>();
  for (const match of relationships.matchAll(/<Relationship\b[^>]*>/g)) {
    const tag = match[0];
    const id = xmlAttribute(tag, "Id");
    const target = xmlAttribute(tag, "Target");
    if (id && target && /(?:^|\/)slides\/slide\d+\.xml$/.test(target)) {
      targets.set(id, `ppt/${target.replace(/^\.\.\//, "")}`.replace(/\/+/g, "/"));
    }
  }

  const orderedPaths: string[] = [];
  for (const match of presentation.matchAll(/<p:sldId\b[^>]*>/g)) {
    const relationshipId = xmlAttribute(match[0], "r:id");
    const target = relationshipId ? targets.get(relationshipId) : undefined;
    if (target) orderedPaths.push(target);
  }
  if (!orderedPaths.length) throw new Error("Unable to determine PPTX slide order");

  return await Promise.all(orderedPaths.map(async (entryPath) => {
    const xml = await readZipEntry(filePath, entryPath);
    const rootTag = xml.match(/<p:sld\b[^>]*>/)?.[0] ?? "";
    return { path: entryPath, hidden: xmlAttribute(rootTag, "show") === "0" };
  }));
}

async function extractPptxSlideText(filePath: string, entry: string): Promise<string> {
  const xml = await readZipEntry(filePath, entry);
  return [...xml.matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)]
    .map((match) => decodeXmlEntities(match[1] ?? "").trim())
    .filter(Boolean)
    .join("\n");
}

async function extractPdfText(filePath: string, page: number): Promise<string> {
  const { stdout } = await execFileAsync("pdftotext", ["-f", String(page), "-l", String(page), "-layout", filePath, "-"], {
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout.replace(/\f/g, "").trim();
}

async function pdfPageCount(filePath: string): Promise<number> {
  const { stdout } = await execFileAsync("pdfinfo", [filePath], { maxBuffer: 2 * 1024 * 1024 });
  const match = stdout.match(/^Pages:\s+(\d+)/m);
  if (!match) throw new Error("Unable to determine converted PDF page count");
  return Number(match[1]);
}

async function extractPdf(filePath: string, derivedDir: string, pageCount: number, config: AppConfig, llm: OpenAICompatibleClient, sourceKind: "pdf" | "docx" = "pdf"): Promise<ExtractedDocument> {
  const pagesDir = path.join(derivedDir, "pages");
  await mkdir(pagesDir, { recursive: true });
  const prefix = path.join(pagesDir, "page");
  await execFileAsync("pdftoppm", ["-png", "-r", "144", filePath, prefix], { maxBuffer: 5 * 1024 * 1024 });
  const rendered = (await readdir(pagesDir)).filter((name) => /^page-\d+\.png$/.test(name)).sort((a, b) => {
    const numberOf = (name: string) => Number(name.match(/(\d+)/)?.[1] ?? 0);
    return numberOf(a) - numberOf(b);
  });
  if (rendered.length !== pageCount) throw new Error(`PDF render count mismatch: expected ${pageCount}, got ${rendered.length}`);

  const pages: ExtractedPage[] = [];
  for (let index = 0; index < pageCount; index += 1) {
    const pageNumber = index + 1;
    const text = await extractPdfText(filePath, pageNumber);
    const imagePath = path.join(pagesDir, rendered[index]!);
    if (text.replace(/\s/g, "").length < config.lowTextThreshold && llm.canSee) {
      const vision = await llm.visionTranscribe(imagePath, pageNumber);
      pages.push({ pageNumber, text, visualText: vision.text, imagePath, extractionMethod: text ? "text+vision" : "vision", confidence: vision.confidence, locator: { kind: sourceKind, page: pageNumber, label: `第${pageNumber}页` } });
    } else {
      pages.push({ pageNumber, text, imagePath, extractionMethod: "text", confidence: text ? 0.95 : 0.2, locator: { kind: sourceKind, page: pageNumber, label: `第${pageNumber}页` } });
    }
  }
  return { pageCount, pages };
}

async function extractImage(filePath: string, derivedDir: string, llm: OpenAICompatibleClient): Promise<ExtractedDocument> {
  await mkdir(derivedDir, { recursive: true });
  const target = path.join(derivedDir, `page-1${path.extname(filePath).toLowerCase()}`);
  await copyFile(filePath, target);
  const locator = { kind: "image" as const, page: 1, label: "图片1" };
  if (!llm.canSee) return { pageCount: 1, pages: [{ pageNumber: 1, text: "", imagePath: target, extractionMethod: "vision", confidence: 0, locator }] };
  const vision = await llm.visionTranscribe(target, 1);
  return { pageCount: 1, pages: [{ pageNumber: 1, text: "", visualText: vision.text, imagePath: target, extractionMethod: "vision", confidence: vision.confidence, locator }] };
}

async function extractDocx(filePath: string, derivedDir: string, config: AppConfig, llm: OpenAICompatibleClient): Promise<ExtractedDocument> {
  try {
    await mkdir(derivedDir, { recursive: true });
    await execFileAsync("soffice", ["--headless", "--convert-to", "pdf", "--outdir", derivedDir, filePath], {
      maxBuffer: 20 * 1024 * 1024,
      timeout: 3 * 60 * 1000,
    });
    const renderedPdf = path.join(derivedDir, `${path.parse(filePath).name}.pdf`);
    return await extractPdf(renderedPdf, derivedDir, await pdfPageCount(renderedPdf), config, llm, "docx");
  } catch {
    const result = await mammoth.extractRawText({ path: filePath });
    return onePage(result.value, "docx");
  }
}

async function extractPptx(filePath: string, derivedDir: string, config: AppConfig, llm: OpenAICompatibleClient): Promise<ExtractedDocument> {
  const entries = await pptxSlideEntries(filePath);
  if (!entries.length) throw new Error("Unable to find slides in PPTX; the file may be damaged");

  const pagesDir = path.join(derivedDir, "pages");
  await mkdir(pagesDir, { recursive: true });
  await execFileAsync("soffice", ["--headless", "--convert-to", "pdf", "--outdir", derivedDir, filePath], {
    maxBuffer: 20 * 1024 * 1024,
    timeout: 5 * 60 * 1000,
  });
  const renderedPdf = path.join(derivedDir, `${path.parse(filePath).name}.pdf`);
  await execFileAsync("pdftoppm", ["-png", "-r", "144", renderedPdf, path.join(pagesDir, "page")], {
    maxBuffer: 5 * 1024 * 1024,
    timeout: 5 * 60 * 1000,
  });
  const rendered = (await readdir(pagesDir)).filter((name) => /^page-\d+\.png$/.test(name)).sort((a, b) => {
    const numberOf = (name: string) => Number(name.match(/(\d+)/)?.[1] ?? 0);
    return numberOf(a) - numberOf(b);
  });
  const visibleCount = entries.filter((entry) => !entry.hidden).length;
  if (rendered.length !== visibleCount) {
    throw new Error(`PPTX render count mismatch: expected ${visibleCount} visible slides, got ${rendered.length}`);
  }

  const pages: ExtractedPage[] = [];
  let renderedIndex = 0;
  for (let index = 0; index < entries.length; index += 1) {
    const pageNumber = index + 1;
    const entry = entries[index]!;
    const text = await extractPptxSlideText(filePath, entry.path);
    const imagePath = entry.hidden ? undefined : path.join(pagesDir, rendered[renderedIndex++]!);
    if (imagePath && text.replace(/\s/g, "").length < config.lowTextThreshold && llm.canSee) {
      const vision = await llm.visionTranscribe(imagePath, pageNumber);
      pages.push({ pageNumber, text, visualText: vision.text, imagePath, extractionMethod: text ? "text+vision" : "vision", confidence: vision.confidence, locator: { kind: "pptx", slide: pageNumber, hidden: entry.hidden, label: `幻灯片${pageNumber}${entry.hidden ? "（隐藏）" : ""}` } });
    } else {
      pages.push({ pageNumber, text, ...(imagePath ? { imagePath } : {}), extractionMethod: "text", confidence: text ? 0.93 : 0.2, locator: { kind: "pptx", slide: pageNumber, hidden: entry.hidden, label: `幻灯片${pageNumber}${entry.hidden ? "（隐藏）" : ""}` } });
    }
  }
  return { pageCount: pages.length, pages };
}

function onePage(text: string, kind: SourceKind = "text"): ExtractedDocument {
  return { pageCount: 1, pages: [{ pageNumber: 1, text: text.trim(), extractionMethod: "text", confidence: 0.95, locator: { kind, page: 1, label: "第1页" } }] };
}

function csvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

function excelColumnName(column: number): string {
  let result = "";
  for (let value = column; value > 0; value = Math.floor((value - 1) / 26)) result = String.fromCharCode(65 + ((value - 1) % 26)) + result;
  return result;
}

async function extractWorkbook(filePath: string): Promise<ExtractedDocument> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);
  const pages = workbook.worksheets.map((sheet, index): ExtractedPage => {
    const lines: string[] = [];
    sheet.eachRow({ includeEmpty: true }, (row) => {
      const values: string[] = [];
      for (let column = 1; column <= sheet.columnCount; column += 1) values.push(csvCell(row.getCell(column).text));
      lines.push(values.join(","));
    });
    const rowCount = Math.max(sheet.actualRowCount, 1);
    const columnCount = Math.max(sheet.actualColumnCount, 1);
    const range = `A1:${excelColumnName(columnCount)}${rowCount}`;
    return { pageNumber: index + 1, text: `# Sheet: ${sheet.name}\n${lines.join("\n")}`, extractionMethod: "text", confidence: 0.98, locator: { kind: "xlsx", sheet: sheet.name, range, label: `${sheet.name}!${range}` } };
  });
  return { pageCount: pages.length, pages };
}

export async function extractDocument(filePath: string, derivedDir: string, pageCount: number | null, config: AppConfig, llm: OpenAICompatibleClient): Promise<ExtractedDocument> {
  const extension = path.extname(filePath).toLowerCase();
  if (extension === ".pdf") {
    if (!pageCount) throw new Error("Unable to determine PDF page count; the file may be damaged");
    return await extractPdf(filePath, derivedDir, pageCount, config, llm);
  }
  if (IMAGE_EXTENSIONS.has(extension)) return await extractImage(filePath, derivedDir, llm);
  if (extension === ".pptx") return await extractPptx(filePath, derivedDir, config, llm);
  if (extension === ".docx") return await extractDocx(filePath, derivedDir, config, llm);
  if (extension === ".xlsx") {
    return await extractWorkbook(filePath);
  }
  if ([".md", ".txt", ".csv"].includes(extension)) return onePage(await readFile(filePath, "utf8"));
  throw new Error(`Unsupported file type: ${extension}`);
}

export async function enrichVisualPages(document: ExtractedDocument, llm: OpenAICompatibleClient): Promise<ExtractedDocument> {
  if (!llm.canSee) return document;
  const pages = await Promise.all(document.pages.map(async (page) => {
    if (!page.imagePath || page.extractionMethod.includes("vision")) return page;
    const vision = await llm.visionTranscribe(page.imagePath, page.pageNumber);
    return {
      ...page,
      visualText: vision.text,
      extractionMethod: "text+vision" as const,
      confidence: Math.min(page.confidence, vision.confidence),
    };
  }));
  return { ...document, pages };
}
