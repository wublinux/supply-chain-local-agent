import type { AppConfig, HandoffDraftInput, SearchFilters } from "./types.js";
import { loadConfig } from "./config.js";
import { ensureDataDirectories } from "./fs-utils.js";
import { getKnowledgeStatus, openDatabase } from "./database.js";
import { searchKnowledge } from "./search.js";
import { answerQuestion } from "./answer.js";
import { approveHandoff, createHandoffDraft, getHandoff, listHandoffs, prepareHandoffEvidence } from "./handoff.js";
import { diagnoseSystemIssue, type SystemIssueInput } from "./troubleshooting.js";
import { VesselTrackingService } from "./vessel.js";
import { searchVendorSupport, type VendorSupportSearchInput } from "./vendor-support.js";

export class KnowledgeBase {
  readonly config: AppConfig;

  constructor(config: Partial<AppConfig> = {}) {
    this.config = loadConfig(config);
    ensureDataDirectories(this.config);
  }

  async search(query: string, options: { topK?: number; filters?: SearchFilters; rerank?: boolean } = {}) {
    return await searchKnowledge(this.config, query, options);
  }

  async ask(question: string) {
    return await answerQuestion(this.config, question);
  }

  get(chunkId: string) {
    const db = openDatabase(this.config);
    try {
      const result = db.prepare(`
        SELECT c.id AS chunkId, c.content, c.quote, c.page_from AS pageFrom, c.page_to AS pageTo,
               c.locator_json AS locatorJson,
               d.id AS documentId, d.filename, d.title, d.original_path AS originalPath,
               d.review_status AS reviewStatus, d.document_type AS documentType
        FROM chunks c JOIN documents d ON d.id = c.document_id WHERE c.id = ?
      `).get(chunkId) as Record<string, unknown> | undefined;
      const resolved = result ?? db.prepare(`
        SELECT id AS chunkId, content, quote,
               COALESCE(json_extract(locator_json, '$.page'), json_extract(locator_json, '$.slide'), 1) AS pageFrom,
               COALESCE(json_extract(locator_json, '$.page'), json_extract(locator_json, '$.slide'), 1) AS pageTo,
               locator_json AS locatorJson, document_id AS documentId,
               filename, title, note_path AS originalPath,
               review_status AS reviewStatus, document_type AS documentType
        FROM obsidian_note_chunks WHERE id = ?
      `).get(chunkId) as Record<string, unknown> | undefined;
      if (!resolved) return undefined;
      let sourceLocator: unknown;
      try { sourceLocator = resolved.locatorJson ? JSON.parse(String(resolved.locatorJson)) : undefined; } catch { sourceLocator = undefined; }
      const { locatorJson: _, ...rest } = resolved;
      return { ...rest, ...(sourceLocator ? { sourceLocator } : {}) };
    } finally { db.close(); }
  }

  status() {
    const db = openDatabase(this.config);
    try { return getKnowledgeStatus(db); } finally { db.close(); }
  }

  async troubleshoot(input: SystemIssueInput) {
    return await diagnoseSystemIssue(this.config, input);
  }

  async searchVendorSupport(input: VendorSupportSearchInput) {
    return await searchVendorSupport(input);
  }

  async lookupVessel(mmsi: string, options: { forceRefresh?: boolean } = {}) {
    return await new VesselTrackingService(this.config).lookup(mmsi, options);
  }

  async prepareHandoff(subject: string, queries: string[] = [], topK = 5) {
    return await prepareHandoffEvidence(this.config, subject, queries, topK);
  }

  async createHandoffDraft(input: HandoffDraftInput) {
    return await createHandoffDraft(this.config, input);
  }

  async listHandoffs() {
    return await listHandoffs(this.config);
  }

  async getHandoff(id: string) {
    return await getHandoff(this.config, id);
  }

  async approveHandoff(id: string, note?: string) {
    return await approveHandoff(this.config, id, note);
  }
}
