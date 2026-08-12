import { copyFile, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AppConfig, ReviewStatus } from "./types.js";
import { dataPaths } from "./config.js";
import { listReviewItems, openDatabase, setReviewStatus } from "./database.js";

export function pendingReviews(config: AppConfig) {
  const db = openDatabase(config);
  try { return listReviewItems(db); } finally { db.close(); }
}

export async function reviewDocument(config: AppConfig, documentId: string, status: ReviewStatus, note?: string): Promise<void> {
  const db = openDatabase(config);
  try {
    const document = db.prepare("SELECT id, filename FROM documents WHERE id = ?").get(documentId) as { id: string; filename: string } | undefined;
    if (!document) throw new Error(`Document not found: ${documentId}`);
    setReviewStatus(db, documentId, status, note);
  } finally {
    db.close();
  }
  const paths = dataPaths(config);
  const reviewPath = path.join(paths.review, `${documentId}.json`);
  if (status === "approved") {
    await copyFile(reviewPath, path.join(paths.approved, `${documentId}.json`));
  } else if (status === "rejected") {
    const payload = JSON.parse(await readFile(reviewPath, "utf8"));
    payload.rejectedAt = new Date().toISOString();
    payload.reviewerNote = note ?? null;
    await writeFile(reviewPath, JSON.stringify(payload, null, 2), "utf8");
  }
}
