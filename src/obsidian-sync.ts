import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { dataPaths } from "./config.js";
import { openDatabase } from "./database.js";
import { readObsidianManifest, type ObsidianManifest, type ObsidianManifestDocument } from "./obsidian.js";
import type { AppConfig, DocumentType, ReviewStatus, RiskLevel, SourceKind, SourceLocator } from "./types.js";

type NoteKind = "knowledge" | "source";

interface NoteMetadata {
  id: string;
  title: string;
  documentType: DocumentType;
  reviewStatus: ReviewStatus;
  riskLevel: RiskLevel;
  region: string | null;
  transportMode: string | null;
}

interface SyncReviewRow {
  id: string;
  documentId: string;
  notePath: string;
  noteKind: NoteKind;
  editedSha256: string;
  editedContent: string;
  status: "pending" | "approved" | "rejected";
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function parseScalar(value: string): unknown {
  const trimmed = value.trim();
  if (trimmed === "null" || trimmed === "~") return null;
  try { return JSON.parse(trimmed); } catch { return trimmed.replace(/^['"]|['"]$/g, ""); }
}

function parseFrontmatter(markdown: string): Record<string, unknown> {
  if (!markdown.startsWith("---\n")) return {};
  const end = markdown.indexOf("\n---\n", 4);
  if (end < 0) return {};
  const result: Record<string, unknown> = {};
  for (const line of markdown.slice(4, end).split("\n")) {
    const separator = line.indexOf(":");
    if (separator <= 0) continue;
    result[line.slice(0, separator).trim()] = parseScalar(line.slice(separator + 1));
  }
  return result;
}

function bodyWithoutFrontmatter(markdown: string): string {
  if (!markdown.startsWith("---\n")) return markdown;
  const end = markdown.indexOf("\n---\n", 4);
  return end < 0 ? markdown : markdown.slice(end + 5);
}

function documentType(value: unknown, fallback: DocumentType = "notes"): DocumentType {
  return ["company_policy", "framework_agreement", "sop", "flow_diagram", "handwritten_sop", "notes", "other"].includes(String(value))
    ? String(value) as DocumentType
    : fallback;
}

function reviewStatus(value: unknown): ReviewStatus {
  return ["approved", "draft", "rejected"].includes(String(value)) ? String(value) as ReviewStatus : "draft";
}

function riskLevel(value: unknown): RiskLevel {
  return ["high", "medium", "low"].includes(String(value)) ? String(value) as RiskLevel : "low";
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function metadataFromMarkdown(markdown: string, fallback?: Partial<NoteMetadata>): NoteMetadata {
  const frontmatter = parseFrontmatter(markdown);
  const h1 = bodyWithoutFrontmatter(markdown).match(/^#\s+(.+)$/m)?.[1]?.trim();
  return {
    id: String(frontmatter.id ?? fallback?.id ?? "obsidian-note"),
    title: String(frontmatter.title ?? h1 ?? fallback?.title ?? "Obsidian 笔记"),
    documentType: documentType(frontmatter.type, fallback?.documentType),
    reviewStatus: reviewStatus(frontmatter.status ?? fallback?.reviewStatus),
    riskLevel: riskLevel(frontmatter.risk_level ?? fallback?.riskLevel),
    region: stringOrNull(frontmatter.region ?? fallback?.region),
    transportMode: stringOrNull(frontmatter.transport_mode ?? fallback?.transportMode),
  };
}

function simpleDiff(before: string, after: string): string {
  const left = before.split("\n");
  const right = after.split("\n");
  let prefix = 0;
  while (prefix < left.length && prefix < right.length && left[prefix] === right[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < left.length - prefix
    && suffix < right.length - prefix
    && left[left.length - 1 - suffix] === right[right.length - 1 - suffix]
  ) suffix += 1;
  const removed = left.slice(prefix, left.length - suffix);
  const added = right.slice(prefix, right.length - suffix);
  const contextBefore = left.slice(Math.max(0, prefix - 3), prefix).map((line) => ` ${line}`);
  const contextAfter = left.slice(left.length - suffix, Math.min(left.length, left.length - suffix + 3)).map((line) => ` ${line}`);
  return [
    `@@ line ${prefix + 1} @@`,
    ...contextBefore,
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
    ...contextAfter,
  ].join("\n");
}

function noteEntries(document: ObsidianManifestDocument): Array<{ kind: NoteKind; notePath: string; generatedSha256?: string; acceptedSha256?: string }> {
  return [
    { kind: "knowledge", notePath: document.knowledgeNote, generatedSha256: document.knowledgeSha256, acceptedSha256: document.knowledgeAcceptedSha256 },
    { kind: "source", notePath: document.sourceNote, generatedSha256: document.sourceSha256, acceptedSha256: document.sourceAcceptedSha256 },
  ];
}

function baselinePath(config: AppConfig, documentId: string, kind: NoteKind): string {
  return path.join(dataPaths(config).derived, "obsidian-baselines", `${documentId}.${kind}.md`);
}

async function writeReviewArtifact(config: AppConfig, row: {
  id: string; documentId: string; notePath: string; noteKind: NoteKind; diff: string; riskLevel: string; previousReviewStatus: string;
}): Promise<string> {
  const directory = path.join(dataPaths(config).review, "obsidian-sync");
  await mkdir(directory, { recursive: true });
  const artifact = path.join(directory, `${row.id}.md`);
  await writeFile(artifact, `# Obsidian 修改审核\n\n- 审核 ID：\`${row.id}\`\n- 文档 ID：\`${row.documentId}\`\n- 笔记：\`${row.notePath}\`\n- 类型：${row.noteKind}\n- 风险：${row.riskLevel}\n- 原审核状态：${row.previousReviewStatus}\n\n## 差异\n\n\`\`\`diff\n${row.diff}\n\`\`\`\n`, "utf8");
  return artifact;
}

export async function prepareObsidianSyncReviews(config: AppConfig): Promise<{ created: number; unchanged: number; reviews: Array<{ id: string; documentId: string; notePath: string; artifact: string }> }> {
  const manifest = await readObsidianManifest(config.obsidianVaultPath);
  if (!manifest) throw new Error("Obsidian manifest not found; run `kb obsidian export` first");
  const db = openDatabase(config);
  const reviews: Array<{ id: string; documentId: string; notePath: string; artifact: string }> = [];
  let unchanged = 0;
  try {
    for (const document of manifest.documents) {
      const documentRow = db.prepare("SELECT risk_level AS riskLevel, review_status AS reviewStatus FROM documents WHERE id = ?").get(document.documentId) as { riskLevel: string; reviewStatus: string } | undefined;
      for (const entry of noteEntries(document)) {
        const current = await readFile(path.join(config.obsidianVaultPath, entry.notePath), "utf8");
        const editedSha256 = sha256(current);
        if (editedSha256 === entry.generatedSha256 || editedSha256 === entry.acceptedSha256) { unchanged += 1; continue; }
        const base = await readFile(baselinePath(config, document.documentId, entry.kind), "utf8");
        const baseSha256 = sha256(base);
        const existing = db.prepare("SELECT id FROM obsidian_sync_reviews WHERE note_path = ? AND edited_sha256 = ? AND status = 'pending'").get(entry.notePath, editedSha256) as { id: string } | undefined;
        if (existing) { unchanged += 1; continue; }
        const id = `obsrev-${randomUUID()}`;
        const diff = simpleDiff(base, current);
        const metadata = metadataFromMarkdown(current);
        const risk = documentRow?.riskLevel ?? metadata.riskLevel;
        const previous = documentRow?.reviewStatus ?? metadata.reviewStatus;
        db.prepare(`
          INSERT INTO obsidian_sync_reviews(
            id, document_id, note_path, note_kind, base_sha256, edited_sha256,
            base_content, edited_content, diff_text, risk_level,
            previous_review_status, status, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
        `).run(id, document.documentId, entry.notePath, entry.kind, baseSha256, editedSha256, base, current, diff, risk, previous, new Date().toISOString());
        const artifact = await writeReviewArtifact(config, { id, documentId: document.documentId, notePath: entry.notePath, noteKind: entry.kind, diff, riskLevel: risk, previousReviewStatus: previous });
        reviews.push({ id, documentId: document.documentId, notePath: entry.notePath, artifact });
      }
    }
    return { created: reviews.length, unchanged, reviews };
  } finally { db.close(); }
}

export function listObsidianSyncReviews(config: AppConfig, status = "pending") {
  const db = openDatabase(config);
  try {
    return db.prepare(`
      SELECT id, document_id AS documentId, note_path AS notePath, note_kind AS noteKind,
             risk_level AS riskLevel, previous_review_status AS previousReviewStatus,
             status, created_at AS createdAt, reviewed_at AS reviewedAt, reviewer_note AS reviewerNote
      FROM obsidian_sync_reviews WHERE status = ? ORDER BY created_at
    `).all(status);
  } finally { db.close(); }
}

function splitSections(markdown: string): Array<{ heading: string; content: string; quote: string }> {
  const body = bodyWithoutFrontmatter(markdown).trim();
  const matches = [...body.matchAll(/^##\s+(.+)$/gm)];
  const sections: Array<{ heading: string; content: string; quote: string }> = [];
  const introEnd = matches[0]?.index ?? body.length;
  const intro = body.slice(0, introEnd).trim();
  if (intro) sections.push({ heading: "概览", content: intro, quote: intro.slice(0, 2000) });
  for (let index = 0; index < matches.length; index += 1) {
    const start = (matches[index]!.index ?? 0) + matches[index]![0].length;
    const end = matches[index + 1]?.index ?? body.length;
    const content = body.slice(start, end).trim();
    if (!content) continue;
    const quoteLines = content.match(/###\s+逐字摘录\s*\n+((?:>.*(?:\n|$))+)/)?.[1]
      ?.split("\n").filter((line) => line.startsWith("> ")).map((line) => line.slice(2)).join("\n").trim();
    sections.push({ heading: matches[index]![1]!.trim(), content, quote: (quoteLines || content).slice(0, 2000) });
  }
  return sections;
}

function isTrustedCurrent(document: ObsidianManifestDocument, kind: NoteKind, currentSha256: string): boolean {
  return kind === "knowledge"
    ? currentSha256 === document.knowledgeSha256 || currentSha256 === document.knowledgeAcceptedSha256
    : currentSha256 === document.sourceSha256 || currentSha256 === document.sourceAcceptedSha256;
}

function sourceKindFromAttachment(attachment: string): SourceKind {
  const extension = path.extname(attachment).slice(1).toLowerCase();
  if (["pdf", "docx", "pptx", "xlsx"].includes(extension)) return extension as SourceKind;
  if (["png", "jpg", "jpeg", "webp", "tif", "tiff", "bmp", "heic"].includes(extension)) return "image";
  return "text";
}

export function sourceLocatorFor(document: ObsidianManifestDocument, kind: NoteKind, heading: string): SourceLocator {
  const noteLabel = `Obsidian ${kind === "knowledge" ? document.knowledgeNote : document.sourceNote}#${heading}`;
  if (kind === "knowledge") return { kind: "text", label: noteLabel };

  const sourceKind = sourceKindFromAttachment(document.attachment);
  const page = heading.match(/^第(\d+)页/);
  if (page) return { kind: sourceKind, page: Number(page[1]), label: `${page[0]}｜${noteLabel}` };

  const slide = heading.match(/^幻灯片(\d+)(（隐藏）)?/);
  if (slide) return {
    kind: "pptx",
    slide: Number(slide[1]),
    ...(slide[2] ? { hidden: true } : {}),
    label: `${slide[0]}｜${noteLabel}`,
  };

  const image = heading.match(/^图片(\d+)/);
  if (image) return { kind: "image", page: Number(image[1]), label: `${image[0]}｜${noteLabel}` };

  const sheet = heading.match(/^(.+)!([A-Z]+\d+(?::[A-Z]+\d+)?)(?:｜|$)/);
  if (sheet) return { kind: "xlsx", sheet: sheet[1], range: sheet[2], label: `${sheet[1]}!${sheet[2]}｜${noteLabel}` };

  return { kind: sourceKind, label: noteLabel };
}

export async function rebuildObsidianIndex(config: AppConfig): Promise<{ notes: number; chunks: number; unreviewedModifiedNotes: number }> {
  const manifest = await readObsidianManifest(config.obsidianVaultPath);
  if (!manifest) throw new Error("Obsidian manifest not found; run `kb obsidian export` first");
  const db = openDatabase(config);
  let notes = 0;
  let chunks = 0;
  let unreviewedModifiedNotes = 0;
  try {
    const insert = db.prepare(`
      INSERT INTO obsidian_note_chunks(
        id, document_id, note_path, note_kind, heading, content, quote, filename,
        title, document_type, risk_level, review_status, region, transport_mode,
        locator_json, content_hash, indexed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const transaction = db.transaction((rows: Array<Parameters<typeof insert.run>>) => {
      db.prepare("DELETE FROM obsidian_note_chunks").run();
      for (const args of rows) insert.run(...args);
      db.prepare("INSERT INTO settings(key, value) VALUES ('obsidian_index_active', '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run();
    });
    const rows: Array<Parameters<typeof insert.run>> = [];
    for (const document of manifest.documents) {
      const knowledgeMarkdown = await readFile(path.join(config.obsidianVaultPath, document.knowledgeNote), "utf8");
      const knowledgeMetadata = metadataFromMarkdown(knowledgeMarkdown, { id: document.documentId });
      for (const entry of noteEntries(document)) {
        const markdown = entry.kind === "knowledge" ? knowledgeMarkdown : await readFile(path.join(config.obsidianVaultPath, entry.notePath), "utf8");
        const currentSha256 = sha256(markdown);
        const trusted = isTrustedCurrent(document, entry.kind, currentSha256);
        if (!trusted) unreviewedModifiedNotes += 1;
        const metadata = metadataFromMarkdown(markdown, knowledgeMetadata);
        const effectiveStatus: ReviewStatus = trusted ? metadata.reviewStatus : "draft";
        for (const [index, section] of splitSections(markdown).entries()) {
          const locator = sourceLocatorFor(document, entry.kind, section.heading);
          const id = `obsidian:${sha256(`${entry.notePath}\0${index}\0${section.heading}`).slice(0, 24)}`;
          rows.push([
            id, document.documentId, entry.notePath, entry.kind, section.heading,
            section.content, section.quote, path.basename(document.attachment), metadata.title,
            metadata.documentType, metadata.riskLevel, effectiveStatus,
            metadata.region, metadata.transportMode, JSON.stringify(locator),
            currentSha256, new Date().toISOString(),
          ] as Parameters<typeof insert.run>);
          chunks += 1;
        }
        notes += 1;
      }
    }
    transaction(rows);
    return { notes, chunks, unreviewedModifiedNotes };
  } finally { db.close(); }
}

async function updateAcceptedHash(config: AppConfig, review: SyncReviewRow): Promise<void> {
  const manifest = await readObsidianManifest(config.obsidianVaultPath);
  if (!manifest) throw new Error("Obsidian manifest not found");
  const document = manifest.documents.find((item) => item.documentId === review.documentId);
  if (!document) throw new Error(`Manifest document not found: ${review.documentId}`);
  if (review.noteKind === "knowledge") document.knowledgeAcceptedSha256 = review.editedSha256;
  else document.sourceAcceptedSha256 = review.editedSha256;
  await writeFile(path.join(config.obsidianVaultPath, ".kb-manifest.json"), JSON.stringify(manifest satisfies ObsidianManifest, null, 2), "utf8");
}

export async function approveObsidianSyncReview(config: AppConfig, id: string, note?: string): Promise<{ id: string; status: "approved"; index: Awaited<ReturnType<typeof rebuildObsidianIndex>> }> {
  const db = openDatabase(config);
  let review: SyncReviewRow;
  try {
    review = db.prepare(`SELECT id, document_id AS documentId, note_path AS notePath, note_kind AS noteKind,
      edited_sha256 AS editedSha256, edited_content AS editedContent, status
      FROM obsidian_sync_reviews WHERE id = ?`).get(id) as SyncReviewRow;
    if (!review) throw new Error(`Obsidian review not found: ${id}`);
    if (review.status !== "pending") throw new Error(`Obsidian review is already ${review.status}: ${id}`);
    const current = await readFile(path.join(config.obsidianVaultPath, review.notePath), "utf8");
    if (sha256(current) !== review.editedSha256) throw new Error("Obsidian note changed after review preparation; prepare a new review before approval");
    await updateAcceptedHash(config, review);
    db.prepare("UPDATE obsidian_sync_reviews SET status = 'approved', reviewed_at = ?, reviewer_note = ? WHERE id = ?")
      .run(new Date().toISOString(), note ?? null, id);
  } finally { db.close(); }
  const index = await rebuildObsidianIndex(config);
  return { id, status: "approved", index };
}

export function rejectObsidianSyncReview(config: AppConfig, id: string, note?: string): void {
  const db = openDatabase(config);
  try {
    const result = db.prepare("UPDATE obsidian_sync_reviews SET status = 'rejected', reviewed_at = ?, reviewer_note = ? WHERE id = ? AND status = 'pending'")
      .run(new Date().toISOString(), note ?? null, id);
    if (result.changes === 0) throw new Error(`Pending Obsidian review not found: ${id}`);
  } finally { db.close(); }
}
