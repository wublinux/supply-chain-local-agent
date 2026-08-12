import { createHash } from "node:crypto";
import type { AppConfig, ExtractedPage, SourceLocator } from "./types.js";

export interface ChunkDraft {
  id: string;
  pageFrom: number;
  pageTo: number;
  heading: string;
  content: string;
  quote: string;
  sourceLocator?: SourceLocator;
}

function compactWhitespace(text: string): string {
  return text.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

function chunkId(documentId: string, page: number, index: number, content: string): string {
  const digest = createHash("sha1").update(content).digest("hex").slice(0, 8);
  return `${documentId}:p${page}:c${index}:${digest}`;
}

export function buildChunks(documentId: string, pages: ExtractedPage[], config: AppConfig): ChunkDraft[] {
  const result: ChunkDraft[] = [];
  for (const page of pages) {
    const text = compactWhitespace([page.text, page.visualText].filter(Boolean).join("\n\n[VISUAL]\n"));
    if (!text) continue;
    let start = 0;
    let index = 0;
    while (start < text.length) {
      let end = Math.min(start + config.chunkSize, text.length);
      if (end < text.length) {
        const boundary = Math.max(text.lastIndexOf("\n", end), text.lastIndexOf("。", end), text.lastIndexOf("；", end));
        if (boundary > start + Math.floor(config.chunkSize * 0.6)) end = boundary + 1;
      }
      const content = text.slice(start, end).trim();
      if (content) {
        const heading = content.match(/^(?:#+\s*)?([^\n。]{2,80})/)?.[1]?.trim() ?? "";
        result.push({
          id: chunkId(documentId, page.pageNumber, index, content),
          pageFrom: page.pageNumber,
          pageTo: page.pageNumber,
          heading,
          content,
          quote: content.slice(0, 320),
          ...(page.locator ? { sourceLocator: page.locator } : {}),
        });
      }
      if (end >= text.length) break;
      start = Math.max(end - config.chunkOverlap, start + 1);
      index += 1;
    }
  }
  return result;
}
