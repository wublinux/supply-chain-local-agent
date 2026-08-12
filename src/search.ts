import type { AppConfig, SearchFilters, SearchResult } from "./types.js";
import { getDocumentForSearch, openDatabase } from "./database.js";
import { OpenAICompatibleClient } from "./llm.js";

interface SearchRow {
  chunkId: string;
  documentId: string;
  pageFrom: number;
  pageTo: number;
  content: string;
  quote: string;
  embeddingJson: string | null;
  filename: string;
  title: string;
  documentType: SearchResult["documentType"];
  riskLevel: SearchResult["riskLevel"];
  reviewStatus: SearchResult["reviewStatus"];
  locatorJson: string | null;
}

function normalize(text: string): string {
  const traditional = "機採購規運輸貨結實業務發訂單應風險門責爭議時審號項體國內約終對關聯係電話範強臺灣與為這個處從後會還據則將來屬於開長達價額幣證據據";
  const simplified =  "机采购规运输货结实业务发订单应风险门责争议时审号项体国内约终对关联系电话范强台湾与为这个处从后会还据则将来属于开长达价额币证据据";
  const map = new Map([...traditional].map((character, index) => [character, [...simplified][index] ?? character]));
  return [...text.toLocaleLowerCase("zh-CN")].map((character) => map.get(character) ?? character).join("")
    .replace(/\s+/g, "").replace(/[，。；：！？、,.!?;:()（）\[\]【】]/g, "");
}

function grams(text: string): Set<string> {
  const normalized = normalize(text);
  const result = new Set<string>();
  if (normalized.length <= 2) result.add(normalized);
  for (let i = 0; i < normalized.length - 1; i += 1) result.add(normalized.slice(i, i + 2));
  return result;
}

function lexicalScore(query: string, row: SearchRow): number {
  const q = normalize(query);
  const body = normalize(`${row.title}${row.filename}${row.content}`);
  if (!q || !body) return 0;
  let score = body.includes(q) ? 1 : 0;
  const queryGrams = grams(q);
  const bodyGrams = grams(body);
  let matches = 0;
  for (const gram of queryGrams) if (bodyGrams.has(gram)) matches += 1;
  score = Math.max(score, queryGrams.size ? matches / queryGrams.size : 0);
  if (normalize(row.title).includes(q) || normalize(row.filename).includes(q)) score += 0.3;
  return Math.min(score, 1.3);
}

function cosine(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const av = a[i]!;
    const bv = b[i]!;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  return normA && normB ? dot / (Math.sqrt(normA) * Math.sqrt(normB)) : 0;
}

function toResult(row: SearchRow, score: number): SearchResult {
  let sourceLocator: SearchResult["sourceLocator"];
  try { sourceLocator = row.locatorJson ? JSON.parse(row.locatorJson) : undefined; } catch { sourceLocator = undefined; }
  return {
    chunkId: row.chunkId,
    documentId: row.documentId,
    filename: row.filename,
    title: row.title,
    documentType: row.documentType,
    riskLevel: row.riskLevel,
    reviewStatus: row.reviewStatus,
    pageFrom: row.pageFrom,
    pageTo: row.pageTo,
    content: row.content,
    quote: row.quote,
    ...(sourceLocator ? { sourceLocator } : {}),
    score,
  };
}

export async function searchKnowledge(config: AppConfig, query: string, options: { topK?: number; filters?: SearchFilters; rerank?: boolean } = {}): Promise<SearchResult[]> {
  const db = openDatabase(config);
  const llm = new OpenAICompatibleClient(config);
  try {
    const rows = getDocumentForSearch(db, options.filters) as SearchRow[];
    let queryEmbedding: number[] | undefined;
    if (llm.canEmbed && rows.some((row) => row.embeddingJson)) {
      queryEmbedding = (await llm.embed([query]))[0];
    }
    let ranked = rows.map((row) => {
      const lexical = lexicalScore(query, row);
      let semantic = 0;
      if (queryEmbedding && row.embeddingJson) {
        try { semantic = cosine(queryEmbedding, JSON.parse(row.embeddingJson)); } catch { semantic = 0; }
      }
      const statusBoost = row.reviewStatus === "approved" ? 0.08 : 0;
      return toResult(row, (queryEmbedding ? semantic * 0.68 + lexical * 0.24 : lexical) + statusBoost);
    }).filter((result) => result.score > 0).sort((a, b) => b.score - a.score).slice(0, Math.max((options.topK ?? config.topK) * 4, 12));

    if (options.rerank !== false && llm.canChat && ranked.length > 1) {
      const order = await llm.rerank(query, ranked.map((result) => ({ id: result.chunkId, content: `${result.title}\n${result.content}` })));
      const position = new Map(order.map((id, index) => [id, index]));
      ranked = ranked.sort((a, b) => (position.get(a.chunkId) ?? 999) - (position.get(b.chunkId) ?? 999));
    }
    return ranked.slice(0, options.topK ?? config.topK);
  } finally {
    db.close();
  }
}

export async function indexKnowledge(config: AppConfig, batchSize = 32): Promise<{ indexed: number; skipped: number; mode: "hybrid" | "lexical-only" }> {
  const db = openDatabase(config);
  const llm = new OpenAICompatibleClient(config);
  const obsidianIndexActive = (db.prepare("SELECT value FROM settings WHERE key = 'obsidian_index_active'").get() as { value: string } | undefined)?.value === "1";
  const table = obsidianIndexActive ? "obsidian_note_chunks" : "chunks";
  if (!llm.canEmbed) {
    const chunks = Number((db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count);
    db.close();
    return { indexed: 0, skipped: chunks, mode: "lexical-only" };
  }
  try {
    const rows = (obsidianIndexActive
      ? db.prepare(`
          SELECT id, content, title, document_type AS documentType
          FROM obsidian_note_chunks
          WHERE embedding_json IS NULL AND review_status != 'rejected'
          ORDER BY note_path, id
        `).all()
      : db.prepare(`
          SELECT c.id, c.content, d.title, d.document_type AS documentType
          FROM chunks c JOIN documents d ON d.id = c.document_id
          WHERE c.embedding_json IS NULL AND d.review_status != 'rejected' AND d.processing_status != 'failed'
          ORDER BY d.created_at, c.page_from
        `).all()) as Array<{ id: string; content: string; title: string; documentType: string }>;
    let indexed = 0;
    const update = db.prepare(`UPDATE ${table} SET embedding_json = ?, indexed_at = ? WHERE id = ?`);
    for (let start = 0; start < rows.length; start += batchSize) {
      const batch = rows.slice(start, start + batchSize);
      const embeddings = await llm.embed(batch.map((row) => `${row.title}\n类型:${row.documentType}\n${row.content}`));
      if (embeddings.length !== batch.length) throw new Error(`Embedding count mismatch: expected ${batch.length}, got ${embeddings.length}`);
      const transaction = db.transaction(() => {
        for (let index = 0; index < batch.length; index += 1) {
          update.run(JSON.stringify(embeddings[index]), new Date().toISOString(), batch[index]!.id);
          indexed += 1;
        }
      });
      transaction();
    }
    return { indexed, skipped: Number((db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE embedding_json IS NOT NULL`).get() as { count: number }).count) - indexed, mode: "hybrid" };
  } finally {
    db.close();
  }
}
