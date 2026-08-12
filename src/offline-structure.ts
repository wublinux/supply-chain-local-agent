import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { buildChunks } from "./chunk.js";
import { dataPaths } from "./config.js";
import { openDatabase, recordError, storeStructuredData } from "./database.js";
import { structuredDocumentSchema } from "./llm.js";
import type { AppConfig, ExtractedPage, OfflineStructurePackage, SourceLocator } from "./types.js";

const locatorSchema = z.object({
  kind: z.enum(["pdf", "docx", "pptx", "xlsx", "image", "text"]),
  page: z.number().int().positive().optional(),
  slide: z.number().int().positive().optional(),
  hidden: z.boolean().optional(),
  sheet: z.string().min(1).optional(),
  range: z.string().regex(/^[A-Z]+\d+:[A-Z]+\d+$/).optional(),
  label: z.string().min(1),
}).superRefine((locator, context) => {
  if (locator.kind === "pptx" && locator.slide === undefined) context.addIssue({ code: "custom", message: "PPTX locator requires slide" });
  if (locator.kind === "xlsx" && (!locator.sheet || !locator.range)) context.addIssue({ code: "custom", message: "XLSX locator requires sheet and range" });
  if (!["pptx", "xlsx"].includes(locator.kind) && locator.page === undefined) context.addIssue({ code: "custom", message: `${locator.kind} locator requires page` });
});

const packageSchema = z.object({
  documentId: z.string().min(1),
  processor: z.literal("codex_bootstrap"),
  processedAt: z.string().datetime(),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  batch: z.object({ index: z.number().int().positive(), total: z.number().int().positive(), pageFrom: z.number().int().positive(), pageTo: z.number().int().positive() }).optional(),
  batches: z.array(z.object({ index: z.number().int().positive(), total: z.number().int().positive(), pageFrom: z.number().int().positive(), pageTo: z.number().int().positive() })).optional(),
  errors: z.array(z.object({ pageNumber: z.number().int().positive(), stage: z.enum(["visual_ocr", "structure"]), message: z.string().min(1) })).optional(),
  pageUpdates: z.array(z.object({ pageNumber: z.number().int().positive(), visualText: z.string().optional(), confidence: z.number().min(0).max(1).optional(), locator: locatorSchema.optional() })),
  structured: structuredDocumentSchema,
});

interface PageRow {
  pageNumber: number;
  text: string;
  visualText: string | null;
  imagePath: string | null;
  extractionMethod: ExtractedPage["extractionMethod"];
  confidence: number;
  locatorJson: string | null;
}

interface DocumentRow {
  id: string;
  filename: string;
  extension: string;
  sha256: string;
  sourcePath: string;
  reviewStatus: string;
}

function normalizeEvidence(value: string): string {
  return value.replace(/\s+/gu, "").normalize("NFKC");
}

function parseLocator(value: string | null): SourceLocator | undefined {
  if (!value) return undefined;
  return locatorSchema.parse(JSON.parse(value)) as SourceLocator;
}

function defaultLocator(extension: string, page: PageRow): SourceLocator {
  if (extension === ".pptx") return { kind: "pptx", slide: page.pageNumber, hidden: page.imagePath === null, label: `幻灯片${page.pageNumber}${page.imagePath === null ? "（隐藏）" : ""}` };
  if (extension === ".xlsx") {
    const sheet = page.text.match(/^# Sheet:\s*([^\n]+)/)?.[1]?.trim() ?? `Sheet${page.pageNumber}`;
    return { kind: "xlsx", sheet, range: "A1:A1", label: `${sheet}!A1:A1` };
  }
  if ([".png", ".jpg", ".jpeg", ".webp"].includes(extension)) return { kind: "image", page: page.pageNumber, label: `图片${page.pageNumber}` };
  const kind = extension === ".docx" ? "docx" : extension === ".pdf" ? "pdf" : "text";
  return { kind, page: page.pageNumber, label: `第${page.pageNumber}页` };
}

function sameLocator(expected: SourceLocator, actual: SourceLocator): boolean {
  return expected.kind === actual.kind && expected.page === actual.page && expected.slide === actual.slide && expected.hidden === actual.hidden && expected.sheet === actual.sheet && expected.range === actual.range;
}

function validatePackage(pkg: OfflineStructurePackage, document: DocumentRow, pages: ExtractedPage[]): void {
  if (pkg.documentId !== document.id) throw new Error(`Package documentId does not match source document: ${pkg.documentId}`);
  if (pkg.sourceSha256 !== document.sha256) throw new Error(`Source hash mismatch for ${document.filename}`);
  if (document.reviewStatus !== "draft") throw new Error(`Refusing to replace an ${document.reviewStatus} human review result`);
  const pageMap = new Map(pages.map((page) => [page.pageNumber, page]));
  const requirePage = (pageNumber: number) => {
    const page = pageMap.get(pageNumber);
    if (!page) throw new Error(`Source page/slide/workbook page does not exist: ${pageNumber}`);
    return page;
  };
  const validateCitation = (citation: { page: number; quote: string; locator?: SourceLocator }, label: string) => {
    const page = requirePage(citation.page);
    if (!citation.quote.trim()) throw new Error(`${label}: empty verbatim quote`);
    const evidence = normalizeEvidence(`${page.text}\n${page.visualText ?? ""}`);
    if (!evidence.includes(normalizeEvidence(citation.quote))) throw new Error(`${label}: quote is not verbatim on source ${page.locator?.label ?? citation.page}`);
    if (citation.locator && page.locator && !sameLocator(citation.locator, page.locator)) throw new Error(`${label}: locator does not match imported source`);
  };
  const stepNumbers = pkg.structured.processSteps.map((step) => step.stepNumber);
  if (new Set(stepNumbers).size !== stepNumbers.length) throw new Error("Process step numbers must be unique");
  for (const [index, step] of pkg.structured.processSteps.entries()) {
    if (step.stepNumber !== index + 1) throw new Error("Process step numbers must be consecutive and ordered from 1");
    for (const [citationIndex, citation] of step.citations.entries()) validateCitation(citation, `processSteps[${index}].citations[${citationIndex}]`);
  }
  for (const [index, clause] of pkg.structured.agreementClauses.entries()) {
    for (const [citationIndex, citation] of clause.citations.entries()) validateCitation(citation, `agreementClauses[${index}].citations[${citationIndex}]`);
  }
  for (const [index, contact] of pkg.structured.candidateContacts.entries()) validateCitation({ page: contact.page, quote: contact.quote }, `candidateContacts[${index}]`);
  const nodeIds = new Set(pkg.structured.flowNodes.map((node) => node.id));
  if (nodeIds.size !== pkg.structured.flowNodes.length) throw new Error("Flow node ids must be unique");
  for (const node of pkg.structured.flowNodes) requirePage(node.page);
  for (const edge of pkg.structured.flowEdges) {
    if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to)) throw new Error(`Flow edge references missing node: ${edge.from} -> ${edge.to}`);
  }
  const batches = pkg.batches ?? (pkg.batch ? [pkg.batch] : []);
  for (const batch of batches) if (batch.pageFrom > batch.pageTo || batch.pageTo > pages.length || batch.index > batch.total) throw new Error("Invalid batch checkpoint range");
  if (pkg.batches?.length) {
    const total = pkg.batches[0]!.total;
    if (pkg.batches.length !== total || pkg.batches.some((batch, index) => batch.index !== index + 1 || batch.total !== total)) throw new Error("Batch checkpoints must be complete, ordered and share the same total");
  }
}

export async function applyOfflineStructure(config: AppConfig, packagePath: string): Promise<{ documentId: string; filename: string; pages: number; chunks: number; reviewStatus: "draft" }> {
  const raw = JSON.parse(await readFile(packagePath, "utf8"));
  const pkg = packageSchema.parse(raw) as OfflineStructurePackage;
  const db = openDatabase(config);
  const paths = dataPaths(config);
  try {
    const document = db.prepare("SELECT id, filename, extension, sha256, source_path AS sourcePath, review_status AS reviewStatus FROM documents WHERE id = ?").get(pkg.documentId) as DocumentRow | undefined;
    if (!document) throw new Error(`Document not found: ${pkg.documentId}`);
    const rows = db.prepare("SELECT page_number AS pageNumber, text, visual_text AS visualText, image_path AS imagePath, extraction_method AS extractionMethod, confidence, locator_json AS locatorJson FROM pages WHERE document_id = ? ORDER BY page_number").all(pkg.documentId) as PageRow[];
    const updates = new Map(pkg.pageUpdates.map((update) => [update.pageNumber, update]));
    for (const update of pkg.pageUpdates) if (!rows.some((row) => row.pageNumber === update.pageNumber)) throw new Error(`Page update targets missing page ${update.pageNumber}`);
    const pages: ExtractedPage[] = rows.map((row) => {
      const update = updates.get(row.pageNumber);
      const locator = update?.locator ?? parseLocator(row.locatorJson) ?? defaultLocator(document.extension, row);
      return {
        pageNumber: row.pageNumber,
        text: row.text,
        ...(update?.visualText !== undefined || row.visualText ? { visualText: update?.visualText ?? row.visualText ?? undefined } : {}),
        ...(row.imagePath ? { imagePath: row.imagePath } : {}),
        extractionMethod: (update?.visualText !== undefined || row.visualText) ? (row.text ? "text+vision" : "vision") : row.extractionMethod,
        confidence: update?.confidence ?? row.confidence,
        locator,
      };
    });
    validatePackage(pkg, document, pages);
    const chunks = buildChunks(document.id, pages, config);
    const transaction = db.transaction(() => {
      const updatePage = db.prepare("UPDATE pages SET visual_text = ?, extraction_method = ?, confidence = ?, locator_json = ? WHERE document_id = ? AND page_number = ?");
      for (const page of pages) updatePage.run(page.visualText ?? null, page.extractionMethod, page.confidence, JSON.stringify(page.locator), document.id, page.pageNumber);
      db.prepare("DELETE FROM chunks_fts WHERE chunk_id IN (SELECT id FROM chunks WHERE document_id = ?)").run(document.id);
      db.prepare("DELETE FROM chunks WHERE document_id = ?").run(document.id);
      const insertChunk = db.prepare("INSERT INTO chunks(id, document_id, page_from, page_to, heading, content, quote, locator_json, review_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'draft')");
      const insertFts = db.prepare("INSERT INTO chunks_fts(chunk_id, title, filename, content) VALUES (?, ?, ?, ?)");
      for (const chunk of chunks) {
        insertChunk.run(chunk.id, document.id, chunk.pageFrom, chunk.pageTo, chunk.heading, chunk.content, chunk.quote, chunk.sourceLocator ? JSON.stringify(chunk.sourceLocator) : null);
        insertFts.run(chunk.id, pkg.structured.title, document.filename, chunk.content);
      }
      db.prepare("UPDATE documents SET page_count = ?, processing_status = 'ready', review_status = 'draft', updated_at = ? WHERE id = ?").run(pages.length, pkg.processedAt, document.id);
      db.prepare("UPDATE ingestion_jobs SET status = 'ready', finished_at = ?, message = 'codex_bootstrap' WHERE document_id = ? AND status != 'failed'").run(pkg.processedAt, document.id);
    });
    transaction();
    storeStructuredData(db, document.id, pkg.structured, { processor: pkg.processor, processedAt: pkg.processedAt, sourceSha256: pkg.sourceSha256 });
    for (const error of pkg.errors ?? []) {
      const message = `第${error.pageNumber}页/幻灯片：${error.message}`;
      const exists = db.prepare("SELECT 1 FROM processing_errors WHERE document_id = ? AND stage = ? AND message = ? LIMIT 1").get(document.id, error.stage, message);
      if (!exists) recordError(db, document.sourcePath, error.stage, new Error(message), document.id);
    }
    await mkdir(paths.review, { recursive: true });
    await writeFile(path.join(paths.review, `${document.id}.json`), JSON.stringify({ filename: document.filename, ...pkg }, null, 2), "utf8");
    const checkpointDir = path.join(paths.review, "codex-bootstrap", "checkpoints");
    await mkdir(checkpointDir, { recursive: true });
    await writeFile(path.join(checkpointDir, `${document.id}.json`), JSON.stringify({ documentId: document.id, filename: document.filename, sourceSha256: document.sha256, processor: pkg.processor, processedAt: pkg.processedAt, pages: pages.length, chunks: chunks.length, batch: pkg.batch ?? null, status: "applied", reviewStatus: "draft" }, null, 2), "utf8");
    for (const batch of pkg.batches ?? []) await writeFile(path.join(checkpointDir, `${document.id}-batch-${String(batch.index).padStart(2, "0")}.json`), JSON.stringify({ documentId: document.id, filename: document.filename, sourceSha256: document.sha256, processor: pkg.processor, processedAt: pkg.processedAt, ...batch, status: "applied", reviewStatus: "draft" }, null, 2), "utf8");
    return { documentId: document.id, filename: document.filename, pages: pages.length, chunks: chunks.length, reviewStatus: "draft" };
  } finally {
    db.close();
  }
}

export function offlineStructureStatus(config: AppConfig) {
  const db = openDatabase(config);
  try {
    return db.prepare("SELECT id AS documentId, filename, page_count AS pages, processor, structured_at AS structuredAt, processing_status AS processingStatus, review_status AS reviewStatus, sha256 AS sourceSha256 FROM documents ORDER BY filename").all();
  } finally { db.close(); }
}

export function finalizeOfflineBootstrap(config: AppConfig): { readyDrafts: number; encryptedWaiting: number; incomplete: number } {
  const db = openDatabase(config);
  try {
    const readyDrafts = Number((db.prepare("SELECT COUNT(*) AS count FROM documents WHERE processor = 'codex_bootstrap' AND processing_status = 'ready' AND review_status = 'draft'").get() as { count: number }).count);
    const failed = db.prepare("SELECT id, filename, source_path AS sourcePath FROM documents WHERE processing_status = 'failed'").all() as Array<{ id: string; filename: string; sourcePath: string }>;
    const message = "E-SafeNet LOCK 加密容器：等待通过公司授权客户端解密并另存为普通 PDF；不自动重试";
    const transaction = db.transaction(() => {
      for (const document of failed) {
        db.prepare("UPDATE ingestion_jobs SET message = ? WHERE document_id = ? AND status = 'failed'").run(message, document.id);
        const exists = db.prepare("SELECT 1 FROM processing_errors WHERE document_id = ? AND stage = 'decrypt' AND message = ? LIMIT 1").get(document.id, message);
        if (!exists) db.prepare("INSERT INTO processing_errors(source_path, document_id, stage, message, created_at) VALUES (?, ?, 'decrypt', ?, ?)").run(document.sourcePath, document.id, message, new Date().toISOString());
      }
    });
    transaction();
    const incomplete = Number((db.prepare("SELECT COUNT(*) AS count FROM documents WHERE processing_status NOT IN ('ready','failed')").get() as { count: number }).count);
    return { readyDrafts, encryptedWaiting: failed.length, incomplete };
  } finally { db.close(); }
}
