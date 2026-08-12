import { readFile } from "node:fs/promises";
import type { AppConfig } from "./types.js";
import { diagnoseSystemIssue, type SystemIssueInput } from "./troubleshooting.js";

interface TroubleshootingGoldCase extends SystemIssueInput {
  id: string;
  expectedConclusion?: "evidence_found" | "insufficient_evidence";
  expectedSource?: string;
  expectedElements?: string[];
}

export async function evaluateTroubleshooting(config: AppConfig, filePath: string) {
  const payload = JSON.parse(await readFile(filePath, "utf8")) as { cases?: TroubleshootingGoldCase[] };
  if (!Array.isArray(payload.cases) || payload.cases.length === 0) throw new Error("Troubleshooting gold file must contain a non-empty cases array");
  const results = [];
  for (const item of payload.cases) {
    const diagnosis = await diagnoseSystemIssue(config, item);
    const expectedConclusion = item.expectedConclusion ?? "evidence_found";
    const conclusionHit = diagnosis.conclusion === expectedConclusion;
    const sourceHit = item.expectedSource
      ? diagnosis.evidence.slice(0, 5).some((evidence) => evidence.filename.includes(item.expectedSource!))
      : true;
    const corpus = diagnosis.evidence.map((evidence) => `${evidence.content}\n${evidence.quote}`).join("\n");
    const missingElements = (item.expectedElements ?? []).filter((element) => !corpus.includes(element));
    results.push({ id: item.id, conclusionHit, sourceHit, missingElements, pass: conclusionHit && sourceHit && missingElements.length === 0, evidenceCount: diagnosis.evidence.length });
  }
  const passed = results.filter((item) => item.pass).length;
  return { total: results.length, passed, passRate: passed / results.length, results };
}
