import { copyFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AppConfig, FileInventoryItem, StructuredDocument } from "./types.js";
import { dataPaths } from "./config.js";
import { openDatabase, findDocumentByHash, nextDocumentVersion, recordError, storeStructuredData } from "./database.js";
import { buildChunks } from "./chunk.js";
import { extractDocument, enrichVisualPages } from "./extract.js";
import { normalizeLogicalKey } from "./fs-utils.js";
import { fallbackStructure } from "./fallback.js";
import { OpenAICompatibleClient } from "./llm.js";

export interface IngestResult {
  documentId?: string;
  filename: string;
  status: "ready" | "needs_llm" | "skipped" | "failed";
  message?: string;
}

export async function ingestItems(config: AppConfig, items: FileInventoryItem[], limit?: number, retryFailed = false, reprocess = false): Promise<IngestResult[]> {
  const db = openDatabase(config);
  const llm = new OpenAICompatibleClient(config);
  const paths = dataPaths(config);
  const results: IngestResult[] = [];
  try {
    for (const item of items.slice(0, limit ?? items.length)) {
      if (item.duplicateOf) {
        results.push({ filename: item.filename, status: "skipped", message: `Inbox duplicate of ${item.duplicateOf}` });
        continue;
      }
      const existing = findDocumentByHash(db, item.sha256);
      const retrying = Boolean(existing && (reprocess || (existing.processingStatus === "failed" && retryFailed)));
      if (existing && !retrying) {
        results.push({ documentId: existing.id, filename: item.filename, status: "skipped", message: `Already ingested as ${existing.filename}` });
        continue;
      }

      const documentId = existing?.id ?? item.sha256.slice(0, 16);
      const logicalKey = normalizeLogicalKey(item.relativePath);
      const version = nextDocumentVersion(db, logicalKey);
      const originalDir = path.join(paths.originals, documentId);
      const derivedDir = path.join(paths.derived, documentId);
      await mkdir(originalDir, { recursive: true });
      await mkdir(derivedDir, { recursive: true });
      const originalPath = path.join(originalDir, item.filename);
      await copyFile(item.absolutePath, originalPath);
      const now = new Date().toISOString();

      const insert = db.transaction(() => {
        if (retrying) {
          db.prepare("DELETE FROM chunks_fts WHERE chunk_id IN (SELECT id FROM chunks WHERE document_id = ?)").run(documentId);
          for (const table of ["pages", "chunks", "process_steps", "flow_nodes", "flow_edges", "agreement_clauses", "candidate_contacts", "review_items"]) {
            db.prepare(`DELETE FROM ${table} WHERE document_id = ?`).run(documentId);
          }
          db.prepare("UPDATE documents SET source_path = ?, original_path = ?, page_count = ?, processing_status = 'processing', updated_at = ? WHERE id = ?")
            .run(item.absolutePath, originalPath, item.pageCount, now, documentId);
        } else {
          db.prepare("UPDATE documents SET is_current = 0, updated_at = ? WHERE logical_key = ? AND is_current = 1").run(now, logicalKey);
          db.prepare(`
            INSERT INTO documents(
              id, logical_key, version, sha256, filename, source_path, original_path,
              extension, size_bytes, mtime_ms, page_count, title, processing_status,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'processing', ?, ?)
          `).run(documentId, logicalKey, version, item.sha256, item.filename, item.absolutePath, originalPath,
            item.extension, item.sizeBytes, item.mtimeMs, item.pageCount, path.parse(item.filename).name, now, now);
        }
        db.prepare("INSERT INTO ingestion_jobs(source_path, document_id, status, started_at) VALUES (?, ?, 'processing', ?)")
          .run(item.absolutePath, documentId, now);
      });
      insert();

      try {
        let extracted = await extractDocument(originalPath, derivedDir, item.pageCount, config, llm);
        let structured: StructuredDocument;
        let status: "ready" | "needs_llm" = "ready";
        if (llm.canChat) {
          structured = await llm.structureDocument(item.filename, extracted.pages);
          if (["flow_diagram", "handwritten_sop"].includes(structured.documentType)) {
            extracted = await enrichVisualPages(extracted, llm);
            structured = await llm.structureDocument(item.filename, extracted.pages);
          }
        } else {
          structured = fallbackStructure(item.filename, extracted.pages);
          status = "needs_llm";
        }

        const transaction = db.transaction(() => {
          const insertPage = db.prepare("INSERT INTO pages(document_id, page_number, text, visual_text, image_path, extraction_method, confidence, locator_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
          for (const page of extracted.pages) insertPage.run(
            documentId,
            page.pageNumber,
            page.text,
            page.visualText ?? null,
            page.imagePath ?? null,
            page.extractionMethod,
            page.confidence,
            page.locator ? JSON.stringify(page.locator) : null,
          );

          const chunks = buildChunks(documentId, extracted.pages, config);
          const insertChunk = db.prepare("INSERT INTO chunks(id, document_id, page_from, page_to, heading, content, quote, locator_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
          const insertFts = db.prepare("INSERT INTO chunks_fts(chunk_id, title, filename, content) VALUES (?, ?, ?, ?)");
          for (const chunk of chunks) {
            insertChunk.run(chunk.id, documentId, chunk.pageFrom, chunk.pageTo, chunk.heading, chunk.content, chunk.quote, chunk.sourceLocator ? JSON.stringify(chunk.sourceLocator) : null);
            insertFts.run(chunk.id, structured.title, item.filename, chunk.content);
          }
          db.prepare("UPDATE documents SET page_count = ?, processing_status = ?, updated_at = ? WHERE id = ?")
            .run(extracted.pageCount, status, new Date().toISOString(), documentId);
          db.prepare("UPDATE ingestion_jobs SET status = ?, finished_at = ? WHERE document_id = ? AND status = 'processing'")
            .run(status, new Date().toISOString(), documentId);
        });
        transaction();
        storeStructuredData(db, documentId, structured);
        await writeFile(path.join(paths.review, `${documentId}.json`), JSON.stringify({ documentId, filename: item.filename, structured }, null, 2), "utf8");
        results.push({ documentId, filename: item.filename, status });
      } catch (error) {
        recordError(db, item.absolutePath, "ingest", error, documentId);
        db.prepare("UPDATE documents SET processing_status = 'failed', updated_at = ? WHERE id = ?").run(new Date().toISOString(), documentId);
        db.prepare("UPDATE ingestion_jobs SET status = 'failed', finished_at = ?, message = ? WHERE document_id = ? AND status = 'processing'")
          .run(new Date().toISOString(), error instanceof Error ? error.message : String(error), documentId);
        results.push({ documentId, filename: item.filename, status: "failed", message: error instanceof Error ? error.message : String(error) });
      }
    }
  } finally {
    db.close();
  }
  return results;
}
