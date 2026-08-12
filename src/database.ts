import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import path from "node:path";
import type {
  AppConfig,
  KnowledgeStatus,
  ReviewStatus,
  SearchFilters,
  StructuredDocument,
} from "./types.js";

export type SqliteDatabase = Database.Database;

export function openDatabase(config: AppConfig): SqliteDatabase {
  mkdirSync(path.dirname(config.dbPath), { recursive: true });
  const db = new Database(config.dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  migrate(db);
  return db;
}

function migrate(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS documents (
      id TEXT PRIMARY KEY,
      logical_key TEXT NOT NULL,
      version INTEGER NOT NULL,
      sha256 TEXT NOT NULL UNIQUE,
      filename TEXT NOT NULL,
      source_path TEXT NOT NULL,
      original_path TEXT NOT NULL,
      extension TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      mtime_ms INTEGER NOT NULL,
      page_count INTEGER,
      language TEXT NOT NULL DEFAULT 'zh',
      document_type TEXT NOT NULL DEFAULT 'other',
      title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      region TEXT,
      transport_mode TEXT,
      owner_department TEXT,
      version_label TEXT,
      effective_date TEXT,
      risk_level TEXT NOT NULL DEFAULT 'low',
      review_status TEXT NOT NULL DEFAULT 'draft',
      processing_status TEXT NOT NULL DEFAULT 'processing',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      is_current INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(logical_key, version)
    );

    CREATE INDEX IF NOT EXISTS idx_documents_logical_key ON documents(logical_key);
    CREATE INDEX IF NOT EXISTS idx_documents_current ON documents(is_current, review_status);

    CREATE TABLE IF NOT EXISTS pages (
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      page_number INTEGER NOT NULL,
      text TEXT NOT NULL,
      image_path TEXT,
      extraction_method TEXT NOT NULL,
      confidence REAL NOT NULL,
      PRIMARY KEY(document_id, page_number)
    );

    CREATE TABLE IF NOT EXISTS chunks (
      id TEXT PRIMARY KEY,
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      page_from INTEGER NOT NULL,
      page_to INTEGER NOT NULL,
      heading TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL,
      quote TEXT NOT NULL,
      embedding_json TEXT,
      review_status TEXT NOT NULL DEFAULT 'draft',
      indexed_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_chunks_document ON chunks(document_id);

    CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
      chunk_id UNINDEXED,
      title,
      filename,
      content,
      tokenize='unicode61'
    );

    CREATE TABLE IF NOT EXISTS process_steps (
      id TEXT PRIMARY KEY,
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      step_number INTEGER NOT NULL,
      payload_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS flow_nodes (
      id TEXT PRIMARY KEY,
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      node_key TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS flow_edges (
      id TEXT PRIMARY KEY,
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      payload_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agreement_clauses (
      id TEXT PRIMARY KEY,
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      category TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS candidate_contacts (
      id TEXT PRIMARY KEY,
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      role TEXT,
      page_number INTEGER NOT NULL,
      quote TEXT NOT NULL,
      confirmed INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS review_items (
      id TEXT PRIMARY KEY,
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      category TEXT NOT NULL,
      risk_level TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      reviewed_at TEXT,
      reviewer_note TEXT
    );

    CREATE TABLE IF NOT EXISTS ingestion_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_path TEXT NOT NULL,
      document_id TEXT,
      status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      message TEXT
    );

    CREATE TABLE IF NOT EXISTS processing_errors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_path TEXT NOT NULL,
      document_id TEXT,
      stage TEXT NOT NULL,
      message TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS obsidian_sync_reviews (
      id TEXT PRIMARY KEY,
      document_id TEXT NOT NULL,
      note_path TEXT NOT NULL,
      note_kind TEXT NOT NULL,
      base_sha256 TEXT NOT NULL,
      edited_sha256 TEXT NOT NULL,
      base_content TEXT NOT NULL,
      edited_content TEXT NOT NULL,
      diff_text TEXT NOT NULL,
      risk_level TEXT NOT NULL,
      previous_review_status TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      reviewed_at TEXT,
      reviewer_note TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_obsidian_sync_reviews_status
      ON obsidian_sync_reviews(status, created_at);

    CREATE TABLE IF NOT EXISTS obsidian_note_chunks (
      id TEXT PRIMARY KEY,
      document_id TEXT NOT NULL,
      note_path TEXT NOT NULL,
      note_kind TEXT NOT NULL,
      heading TEXT NOT NULL,
      content TEXT NOT NULL,
      quote TEXT NOT NULL,
      filename TEXT NOT NULL,
      title TEXT NOT NULL,
      document_type TEXT NOT NULL,
      risk_level TEXT NOT NULL,
      review_status TEXT NOT NULL,
      region TEXT,
      transport_mode TEXT,
      locator_json TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      embedding_json TEXT,
      indexed_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_obsidian_note_chunks_document
      ON obsidian_note_chunks(document_id, review_status);

    CREATE TABLE IF NOT EXISTS vessel_cache (
      provider TEXT NOT NULL,
      mmsi TEXT NOT NULL,
      fetched_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      PRIMARY KEY(provider, mmsi)
    );

    CREATE TABLE IF NOT EXISTS vessel_watchlist (
      mmsi TEXT PRIMARY KEY,
      label TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      added_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ais_latest (
      mmsi TEXT PRIMARY KEY,
      observed_at TEXT NOT NULL,
      position_at TEXT,
      message_type TEXT NOT NULL,
      latitude REAL,
      longitude REAL,
      speed_knots REAL,
      course_degrees REAL,
      heading_degrees REAL,
      nav_status INTEGER,
      name TEXT,
      imo INTEGER,
      callsign TEXT,
      destination TEXT,
      eta TEXT,
      raw_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ais_observations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mmsi TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      message_type TEXT NOT NULL,
      latitude REAL,
      longitude REAL,
      speed_knots REAL,
      course_degrees REAL,
      heading_degrees REAL,
      nav_status INTEGER,
      raw_json TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_ais_observations_mmsi_time
      ON ais_observations(mmsi, observed_at DESC);

    CREATE TABLE IF NOT EXISTS port_reference (
      source TEXT NOT NULL,
      port_id TEXT NOT NULL,
      name TEXT NOT NULL,
      alternate_name TEXT,
      country_code TEXT,
      locode TEXT,
      latitude REAL NOT NULL,
      longitude REAL NOT NULL,
      source_sha256 TEXT NOT NULL,
      imported_at TEXT NOT NULL,
      PRIMARY KEY(source, port_id)
    );

    CREATE INDEX IF NOT EXISTS idx_port_reference_coordinates
      ON port_reference(latitude, longitude);
  `);
  ensureColumn(db, "documents", "processor", "TEXT");
  ensureColumn(db, "documents", "structured_at", "TEXT");
  ensureColumn(db, "pages", "visual_text", "TEXT");
  ensureColumn(db, "pages", "locator_json", "TEXT");
  ensureColumn(db, "chunks", "locator_json", "TEXT");
  ensureColumn(db, "ais_latest", "position_at", "TEXT");
}

function ensureColumn(db: SqliteDatabase, table: string, column: string, declaration: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!columns.some((item) => item.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${declaration}`);
}

export function nextDocumentVersion(db: SqliteDatabase, logicalKey: string): number {
  const row = db.prepare("SELECT MAX(version) AS maxVersion FROM documents WHERE logical_key = ?").get(logicalKey) as { maxVersion: number | null };
  return (row.maxVersion ?? 0) + 1;
}

export function findDocumentByHash(db: SqliteDatabase, sha256: string): { id: string; filename: string; processingStatus: string } | undefined {
  return db.prepare("SELECT id, filename, processing_status AS processingStatus FROM documents WHERE sha256 = ?").get(sha256) as
    { id: string; filename: string; processingStatus: string } | undefined;
}

export function storeStructuredData(
  db: SqliteDatabase,
  documentId: string,
  structured: StructuredDocument,
  audit?: { processor: string; processedAt: string; sourceSha256: string },
): void {
  const transaction = db.transaction(() => {
    const now = new Date().toISOString();
    const current = db.prepare("SELECT metadata_json AS metadataJson, sha256 FROM documents WHERE id = ?").get(documentId) as
      { metadataJson: string; sha256: string } | undefined;
    if (!current) throw new Error(`Document not found: ${documentId}`);
    if (audit && current.sha256 !== audit.sourceSha256) throw new Error(`Source hash mismatch for ${documentId}`);
    let previousMetadata: Record<string, unknown> = {};
    try { previousMetadata = JSON.parse(current.metadataJson); } catch { previousMetadata = {}; }
    const metadata = {
      ...previousMetadata,
      topics: structured.topics,
      missingFields: structured.missingFields,
      warnings: structured.warnings,
      ...(audit ? { processor: audit.processor, processedAt: audit.processedAt, sourceSha256: audit.sourceSha256 } : {}),
    };
    db.prepare(`
      UPDATE documents SET
        document_type = @documentType,
        title = @title,
        summary = @summary,
        region = @region,
        transport_mode = @transportMode,
        owner_department = @ownerDepartment,
        version_label = @versionLabel,
        effective_date = @effectiveDate,
        risk_level = @riskLevel,
        metadata_json = @metadata,
        processor = COALESCE(@processor, processor),
        structured_at = COALESCE(@structuredAt, structured_at),
        updated_at = @now
      WHERE id = @documentId
    `).run({
      documentType: structured.documentType,
      title: structured.title,
      summary: structured.summary,
      region: structured.region,
      transportMode: structured.transportMode,
      ownerDepartment: structured.ownerDepartment,
      versionLabel: structured.versionLabel,
      effectiveDate: structured.effectiveDate,
      riskLevel: structured.riskLevel,
      metadata: JSON.stringify(metadata),
      processor: audit?.processor ?? null,
      structuredAt: audit?.processedAt ?? null,
      documentId,
      now,
    });

    db.prepare("DELETE FROM process_steps WHERE document_id = ?").run(documentId);
    db.prepare("DELETE FROM flow_nodes WHERE document_id = ?").run(documentId);
    db.prepare("DELETE FROM flow_edges WHERE document_id = ?").run(documentId);
    db.prepare("DELETE FROM agreement_clauses WHERE document_id = ?").run(documentId);
    db.prepare("DELETE FROM candidate_contacts WHERE document_id = ?").run(documentId);
    db.prepare("DELETE FROM review_items WHERE document_id = ?").run(documentId);

    const insertStep = db.prepare("INSERT INTO process_steps(id, document_id, step_number, payload_json) VALUES (?, ?, ?, ?)");
    for (const step of structured.processSteps) insertStep.run(`${documentId}:step:${step.stepNumber}`, documentId, step.stepNumber, JSON.stringify(step));

    const insertNode = db.prepare("INSERT INTO flow_nodes(id, document_id, node_key, payload_json) VALUES (?, ?, ?, ?)");
    for (const [index, node] of structured.flowNodes.entries()) insertNode.run(`${documentId}:node:${index}`, documentId, node.id, JSON.stringify(node));

    const insertEdge = db.prepare("INSERT INTO flow_edges(id, document_id, payload_json) VALUES (?, ?, ?)");
    for (const [index, edge] of structured.flowEdges.entries()) insertEdge.run(`${documentId}:edge:${index}`, documentId, JSON.stringify(edge));

    const insertClause = db.prepare("INSERT INTO agreement_clauses(id, document_id, category, payload_json) VALUES (?, ?, ?, ?)");
    for (const [index, clause] of structured.agreementClauses.entries()) insertClause.run(`${documentId}:clause:${index}`, documentId, clause.category, JSON.stringify(clause));

    const insertContact = db.prepare("INSERT INTO candidate_contacts(id, document_id, name, role, page_number, quote) VALUES (?, ?, ?, ?, ?, ?)");
    for (const [index, contact] of structured.candidateContacts.entries()) insertContact.run(`${documentId}:contact:${index}`, documentId, contact.name, contact.role, contact.page, contact.quote);

    const reviewPayload = JSON.stringify(structured);
    db.prepare("INSERT INTO review_items(id, document_id, category, risk_level, payload_json) VALUES (?, ?, ?, ?, ?)")
      .run(`${documentId}:document`, documentId, structured.documentType, structured.riskLevel, reviewPayload);
  });
  transaction();
}

export function setReviewStatus(db: SqliteDatabase, documentId: string, status: ReviewStatus, note?: string): void {
  const now = new Date().toISOString();
  const transaction = db.transaction(() => {
    db.prepare("UPDATE documents SET review_status = ?, updated_at = ? WHERE id = ?").run(status, now, documentId);
    db.prepare("UPDATE chunks SET review_status = ? WHERE document_id = ?").run(status, documentId);
    db.prepare("UPDATE review_items SET status = ?, reviewed_at = ?, reviewer_note = ? WHERE document_id = ?")
      .run(status, now, note ?? null, documentId);
  });
  transaction();
}

export function listReviewItems(db: SqliteDatabase) {
  return db.prepare(`
    SELECT r.id, r.document_id AS documentId, r.category, r.risk_level AS riskLevel,
           r.status, d.filename, d.title, d.version, d.effective_date AS effectiveDate
    FROM review_items r JOIN documents d ON d.id = r.document_id
    WHERE r.status = 'pending'
    ORDER BY CASE r.risk_level WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, d.filename
  `).all();
}

export function getDocumentForSearch(db: SqliteDatabase, filters: SearchFilters = {}) {
  const obsidianIndexActive = (db.prepare("SELECT value FROM settings WHERE key = 'obsidian_index_active'").get() as { value: string } | undefined)?.value === "1";
  if (obsidianIndexActive) {
    const conditions = ["1=1"];
    const params: Record<string, unknown> = {};
    if (filters.documentType) { conditions.push("document_type = @documentType"); params.documentType = filters.documentType; }
    if (filters.region) { conditions.push("region = @region"); params.region = filters.region; }
    if (filters.transportMode) { conditions.push("transport_mode = @transportMode"); params.transportMode = filters.transportMode; }
    if (filters.reviewStatus) { conditions.push("review_status = @reviewStatus"); params.reviewStatus = filters.reviewStatus; }
    return db.prepare(`
      SELECT id AS chunkId, document_id AS documentId,
             COALESCE(json_extract(locator_json, '$.page'), json_extract(locator_json, '$.slide'), 1) AS pageFrom,
             COALESCE(json_extract(locator_json, '$.page'), json_extract(locator_json, '$.slide'), 1) AS pageTo,
             content, quote, embedding_json AS embeddingJson, locator_json AS locatorJson,
             filename, title, document_type AS documentType, risk_level AS riskLevel,
             review_status AS reviewStatus
      FROM obsidian_note_chunks
      WHERE ${conditions.join(" AND ")}
    `).all(params);
  }
  const conditions = ["1=1"];
  const params: Record<string, unknown> = {};
  if (filters.currentOnly !== false) conditions.push("d.is_current = 1");
  if (filters.documentType) { conditions.push("d.document_type = @documentType"); params.documentType = filters.documentType; }
  if (filters.region) { conditions.push("d.region = @region"); params.region = filters.region; }
  if (filters.transportMode) { conditions.push("d.transport_mode = @transportMode"); params.transportMode = filters.transportMode; }
  if (filters.reviewStatus) { conditions.push("d.review_status = @reviewStatus"); params.reviewStatus = filters.reviewStatus; }
  return db.prepare(`
    SELECT c.id AS chunkId, c.document_id AS documentId, c.page_from AS pageFrom,
           c.page_to AS pageTo, c.content, c.quote, c.embedding_json AS embeddingJson,
           c.locator_json AS locatorJson,
           d.filename, d.title, d.document_type AS documentType, d.risk_level AS riskLevel,
           d.review_status AS reviewStatus
    FROM chunks c JOIN documents d ON d.id = c.document_id
    WHERE ${conditions.join(" AND ")}
  `).all(params);
}

export function getKnowledgeStatus(db: SqliteDatabase): KnowledgeStatus {
  const scalar = (sql: string) => (db.prepare(sql).get() as { value: number | string | null } | undefined)?.value ?? null;
  const obsidianIndexActive = scalar("SELECT value FROM settings WHERE key = 'obsidian_index_active'") === "1";
  const pendingObsidianReviews = Number(scalar("SELECT COUNT(*) AS value FROM obsidian_sync_reviews WHERE status = 'pending'"));
  const baseIndexedChunks = Number(scalar("SELECT COUNT(*) AS value FROM chunks WHERE embedding_json IS NOT NULL"));
  const obsidianIndexedChunks = Number(scalar("SELECT COUNT(*) AS value FROM obsidian_note_chunks WHERE embedding_json IS NOT NULL"));
  return {
    documents: Number(scalar("SELECT COUNT(*) AS value FROM documents")),
    currentDocuments: Number(scalar("SELECT COUNT(*) AS value FROM documents WHERE is_current = 1")),
    draftDocuments: Number(scalar("SELECT COUNT(*) AS value FROM documents WHERE review_status = 'draft'")),
    approvedDocuments: Number(scalar("SELECT COUNT(*) AS value FROM documents WHERE review_status = 'approved'")),
    rejectedDocuments: Number(scalar("SELECT COUNT(*) AS value FROM documents WHERE review_status = 'rejected'")),
    readyDocuments: Number(scalar("SELECT COUNT(*) AS value FROM documents WHERE processing_status = 'ready'")),
    failedDocuments: Number(scalar("SELECT COUNT(*) AS value FROM documents WHERE processing_status = 'failed'")),
    chunks: Number(scalar("SELECT COUNT(*) AS value FROM chunks")),
    indexedChunks: obsidianIndexActive ? obsidianIndexedChunks : baseIndexedChunks,
    obsidianIndexActive,
    obsidianIndexedChunks,
    pendingObsidianReviews,
    pendingReviews: Number(scalar("SELECT COUNT(*) AS value FROM review_items WHERE status = 'pending'"))
      + pendingObsidianReviews,
    errors: Number(scalar("SELECT COUNT(*) AS value FROM processing_errors")),
    lastIndexedAt: scalar(obsidianIndexActive
      ? "SELECT MAX(indexed_at) AS value FROM obsidian_note_chunks"
      : "SELECT MAX(indexed_at) AS value FROM chunks") as string | null,
  };
}

export function recordError(db: SqliteDatabase, sourcePath: string, stage: string, error: unknown, documentId?: string): void {
  const message = error instanceof Error ? error.message : String(error);
  db.prepare("INSERT INTO processing_errors(source_path, document_id, stage, message, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(sourcePath, documentId ?? null, stage, message, new Date().toISOString());
}
