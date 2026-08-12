#!/usr/bin/env node
import { Command } from "commander";
import { access, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadConfig, dataPaths } from "./config.js";
import { ensureDataDirectories } from "./fs-utils.js";
import { buildInventory } from "./inventory.js";
import { ingestItems } from "./ingest.js";
import { indexKnowledge, searchKnowledge } from "./search.js";
import { answerQuestion } from "./answer.js";
import { pendingReviews, reviewDocument } from "./review.js";
import { KnowledgeBase } from "./knowledge.js";
import { applyOfflineStructure, finalizeOfflineBootstrap, offlineStructureStatus } from "./offline-structure.js";
import { exportObsidianVault, obsidianVaultStatus } from "./obsidian.js";
import { approveObsidianSyncReview, listObsidianSyncReviews, prepareObsidianSyncReviews, rebuildObsidianIndex, rejectObsidianSyncReview } from "./obsidian-sync.js";
import { diagnoseSystemIssue } from "./troubleshooting.js";
import { VesselTrackingService } from "./vessel.js";
import { AisStreamCollector, AisStreamStore } from "./aisstream.js";
import { importNgaWorldPortIndex, portCatalogStatus } from "./ports.js";
import { evaluateTroubleshooting } from "./evaluation.js";

const program = new Command();
program.name("kb").description("本地供应链知识库 CLI").version("0.4.0");

async function writeIfMissing(filePath: string, content: string): Promise<void> {
  try { await access(filePath); } catch { await writeFile(filePath, content, "utf8"); }
}

program.command("init").description("创建私有知识库目录和模板").action(async () => {
  const config = loadConfig();
  ensureDataDirectories(config);
  const paths = dataPaths(config);
  new KnowledgeBase(config);
  await writeIfMissing(path.join(paths.approved, "contacts.csv"), "name,department,role,email,phone,region,transport_mode,confirmed,notes\n");
  await writeIfMissing(path.join(paths.reports, "gold-questions.yaml"), "# 每个问题都应标注预期来源和关键答案要素\nquestions:\n  - question: \"示例：海运订舱需要哪些资料？\"\n    expected_sources: []\n    expected_elements: []\n    must_not_include: []\n");
  console.log(`知识库已初始化：${config.dataDir}`);
  console.log(`请将首批文件复制到：${paths.inbox}`);
});

program.command("inventory").description("盘点 inbox 文件并生成重复报告").option("--json", "以 JSON 输出").action(async (options) => {
  const config = loadConfig();
  const items = await buildInventory(config, true);
  if (options.json) console.log(JSON.stringify(items, null, 2));
  else {
    console.table(items.map((item) => ({ file: item.relativePath, type: item.extension, pages: item.pageCount ?? "?", size: item.sizeBytes, duplicateOf: item.duplicateOf ?? "" })));
    console.log(`共 ${items.length} 份，重复 ${items.filter((item) => item.duplicateOf).length} 份。`);
  }
});

program.command("ingest").description("解析文件、调用 LLM 并生成审核队列")
  .option("--limit <number>", "最多处理文件数", Number)
  .option("--file <pattern>", "只处理文件名包含指定文本的文件")
  .option("--retry-failed", "重试之前失败的文件")
  .option("--reprocess", "重新解析已导入的文件")
  .action(async (options) => {
  const config = loadConfig();
  const items = await buildInventory(config, false);
  const selected = options.file ? items.filter((item) => item.filename.includes(options.file)) : items;
  const results = await ingestItems(config, selected, options.limit, options.retryFailed, options.reprocess);
  console.table(results);
  const failed = results.filter((result) => result.status === "failed");
  if (failed.length) process.exitCode = 2;
  });

const review = program.command("review").description("管理人工审核队列");
review.command("list").description("列出待审核文档").action(() => console.table(pendingReviews(loadConfig())));
review.command("approve").argument("<document-id>").option("--note <text>").description("批准一个文档").action(async (documentId, options) => {
  await reviewDocument(loadConfig(), documentId, "approved", options.note);
  console.log(`已批准：${documentId}`);
});
review.command("reject").argument("<document-id>").option("--note <text>").description("驳回一个文档").action(async (documentId, options) => {
  await reviewDocument(loadConfig(), documentId, "rejected", options.note);
  console.log(`已驳回：${documentId}`);
});

const structure = program.command("structure").description("导入并检查 Codex 离线结构草稿");
structure.command("apply").argument("<json-file>").description("校验逐字引用和来源定位后导入结构 JSON").action(async (jsonFile) => {
  console.log(await applyOfflineStructure(loadConfig(), path.resolve(jsonFile)));
});
structure.command("status").description("显示离线结构处理状态和审计信息").action(() => console.table(offlineStructureStatus(loadConfig())));
structure.command("finalize").description("核对完成数并将加密容器标记为等待授权解密").action(() => console.log(finalizeOfflineBootstrap(loadConfig())));

program.command("index").description("为未索引片段生成 Embedding").option("--batch-size <number>", "批大小", Number, 32).action(async (options) => {
  console.log(await indexKnowledge(loadConfig(), options.batchSize));
});

program.command("search").argument("<query>").description("混合检索知识片段").option("--top-k <number>", "结果数量", Number).option("--no-rerank", "不调用 LLM 重排").action(async (query, options) => {
  const results = await searchKnowledge(loadConfig(), query, { topK: options.topK, rerank: options.rerank });
  console.log(JSON.stringify(results, null, 2));
});

program.command("ask").argument("<question>").description("基于可靠来源回答问题").action(async (question) => {
  const result = await answerQuestion(loadConfig(), question);
  console.log(result.answer);
  if (result.sources.length) console.log("\n检索来源：\n" + result.sources.map((source) => `- ${source.filename} ${source.sourceLocator?.label ?? `第${source.pageFrom}页`} (${source.reviewStatus})`).join("\n"));
});

program.command("troubleshoot")
  .argument("<system>")
  .argument("<symptom>")
  .option("--module <module>")
  .option("--transaction <transactionOrPage>")
  .option("--error-code <errorCode>")
  .option("--stage <processStage>")
  .description("从已审核知识中排查 SAP/CRM/OA 等系统故障")
  .action(async (system, symptom, options) => {
    console.log(JSON.stringify(await diagnoseSystemIssue(loadConfig(), {
      system, symptom, module: options.module, transactionOrPage: options.transaction,
      errorCode: options.errorCode, processStage: options.stage,
    }), null, 2));
  });

const vessel = program.command("vessel").description("查询船舶 AIS 和近期到离港动态");
vessel.command("lookup").argument("<mmsi>").option("--force-refresh", "跳过缓存（可能产生 API 费用）")
  .action(async (mmsi, options) => console.log(JSON.stringify(await new VesselTrackingService(loadConfig()).lookup(mmsi, { forceRefresh: options.forceRefresh }), null, 2)));
const watch = vessel.command("watch").description("管理 AISStream 免费实时采集");
watch.command("add").argument("<mmsi>").option("--label <label>").action((mmsi, options) => {
  new AisStreamStore(loadConfig()).addWatch(mmsi, options.label);
  console.log(`已加入船舶监控：${mmsi}`);
});
watch.command("remove").argument("<mmsi>").action((mmsi) => {
  new AisStreamStore(loadConfig()).removeWatch(mmsi);
  console.log(`已停止船舶监控：${mmsi}`);
});
watch.command("list").action(() => console.table(new AisStreamStore(loadConfig()).listWatch()));
watch.command("run").description("前台运行 AISStream 采集器，Ctrl+C 停止").action(async () => {
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  process.once("SIGTERM", () => controller.abort());
  await new AisStreamCollector(loadConfig()).run(controller.signal);
});
const ports = vessel.command("ports").description("管理用于免费到离港推断的港口坐标目录");
ports.command("import").argument("<csv-path>").description("导入 NGA World Port Index CSV（事务性替换）").action(async (csvPath) => {
  console.log(JSON.stringify(await importNgaWorldPortIndex(loadConfig(), path.resolve(csvPath)), null, 2));
});
ports.command("status").description("检查本地港口目录").action(() => {
  console.log(JSON.stringify(portCatalogStatus(loadConfig()), null, 2));
});

const evaluate = program.command("eval").description("运行垂类 Agent 验收集");
evaluate.command("troubleshoot").option("--file <path>", "故障黄金集 JSON 路径").action(async (options) => {
  const config = loadConfig();
  const file = path.resolve(options.file ?? path.join(dataPaths(config).reports, "system-troubleshooting-gold.json"));
  console.log(JSON.stringify(await evaluateTroubleshooting(config, file), null, 2));
});

program.command("get").argument("<chunk-id>").description("读取知识片段及原始来源").action((chunkId) => {
  const result = new KnowledgeBase().get(chunkId);
  if (!result) throw new Error(`Chunk not found: ${chunkId}`);
  console.log(JSON.stringify(result, null, 2));
});

const handoff = program.command("handoff").description("准备、保存和批准本地工作交接");
handoff.command("prepare").argument("<subject>").option("-q, --query <query>", "增加一个检索问题", (value, previous: string[]) => [...previous, value], []).option("--top-k <number>", "每个问题的结果数", Number, 5).action(async (subject, options) => {
  console.log(JSON.stringify(await new KnowledgeBase().prepareHandoff(subject, options.query, options.topK), null, 2));
});
handoff.command("create").argument("<json-file>").description("从结构化 JSON 创建待审核交接").action(async (jsonFile) => {
  const input = JSON.parse(await readFile(path.resolve(jsonFile), "utf8"));
  console.log(JSON.stringify(await new KnowledgeBase().createHandoffDraft(input), null, 2));
});
handoff.command("list").description("列出交接草稿和批准状态").action(async () => console.table(await new KnowledgeBase().listHandoffs()));
handoff.command("get").argument("<id>").description("读取一份交接").action(async (id) => {
  const result = await new KnowledgeBase().getHandoff(id);
  if (!result) throw new Error(`Handoff not found: ${id}`);
  console.log(JSON.stringify(result, null, 2));
});
handoff.command("approve").argument("<id>").option("--note <text>").description("人工批准交接并生成 approved 快照").action(async (id, options) => {
  const result = await new KnowledgeBase().approveHandoff(id, options.note);
  console.log(`已批准：${result.record.id}\n${result.markdownPath}`);
});

const obsidian = program.command("obsidian").description("生成和检查本地 Obsidian Vault");
obsidian.command("export").description("将知识、来源附件和交接迁移到 Obsidian Vault").action(async () => {
  console.log(JSON.stringify(await exportObsidianVault(loadConfig()), null, 2));
});
obsidian.command("status").alias("check").description("检查 Obsidian Vault 及人工修改冲突").action(async () => {
  console.log(JSON.stringify(await obsidianVaultStatus(loadConfig()), null, 2));
});
obsidian.command("rebuild").description("从 Obsidian 重建可删除的 SQLite 检索缓存（不改写原始证据表）").action(async () => {
  console.log(JSON.stringify(await rebuildObsidianIndex(loadConfig()), null, 2));
});
const obsidianSync = obsidian.command("sync").description("审核 Obsidian 人工修改并同步到检索缓存");
obsidianSync.command("prepare").description("为未审核的人工修改生成差异审核单").action(async () => {
  console.log(JSON.stringify(await prepareObsidianSyncReviews(loadConfig()), null, 2));
});
obsidianSync.command("list").option("--status <status>", "pending/approved/rejected", "pending").description("列出 Obsidian 差异审核单").action((options) => {
  console.table(listObsidianSyncReviews(loadConfig(), options.status));
});
obsidianSync.command("approve").argument("<review-id>").option("--note <text>").description("批准一项 Obsidian 修改并重建检索缓存").action(async (reviewId, options) => {
  console.log(JSON.stringify(await approveObsidianSyncReview(loadConfig(), reviewId, options.note), null, 2));
});
obsidianSync.command("reject").argument("<review-id>").option("--note <text>").description("驳回一项 Obsidian 修改（不删除用户笔记）").action((reviewId, options) => {
  rejectObsidianSyncReview(loadConfig(), reviewId, options.note);
  console.log(`已驳回：${reviewId}；笔记仍保留在 Vault 中。`);
});

program.command("status").description("显示知识库处理和索引状态").action(() => console.log(JSON.stringify(new KnowledgeBase().status(), null, 2)));

program.parseAsync(process.argv).catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
