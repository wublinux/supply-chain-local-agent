import type { AppConfig, SearchResult } from "./types.js";
import { OpenAICompatibleClient } from "./llm.js";
import { searchKnowledge } from "./search.js";

export function selectAnswerSources(results: SearchResult[]): SearchResult[] {
  return results.filter((result) => {
    if (result.reviewStatus === "rejected") return false;
    if (result.riskLevel === "high" && result.reviewStatus !== "approved") return false;
    return true;
  });
}

export async function answerQuestion(config: AppConfig, question: string): Promise<{ answer: string; sources: SearchResult[] }> {
  const results = await searchKnowledge(config, question, { topK: Math.max(config.topK, 8), rerank: true });
  const bestScore = results[0]?.score ?? 0;
  const minimumScore = Math.max(0.35, bestScore * 0.7);
  const sources = selectAnswerSources(results).filter((result) => result.score >= minimumScore).slice(0, config.topK);
  if (sources.length === 0) return { answer: "知识库暂无可靠依据。当前没有已审核的相关资料，或检索结果不足。", sources: [] };
  const llm = new OpenAICompatibleClient(config);
  if (!llm.canChat) {
    const evidence = sources.map((source) => `- ${source.quote} [来源: ${source.filename}, ${source.sourceLocator?.label ?? `第${source.pageFrom}页`}]${source.reviewStatus === "draft" ? "（未审核）" : ""}`).join("\n");
    return { answer: `尚未配置文本模型，以下是检索到的原文：\n${evidence}`, sources };
  }
  const answer = await llm.answer(question, sources.map((source) => ({
    id: source.chunkId,
    filename: source.filename,
    location: source.sourceLocator?.label ?? `第${source.pageFrom}页`,
    quote: source.quote,
    content: source.content,
    draft: source.reviewStatus !== "approved",
  })));
  return { answer, sources };
}
