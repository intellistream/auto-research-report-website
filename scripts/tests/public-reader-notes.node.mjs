import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { assertPublicText, checkPublicReaderNotes } from "../check-public-reader-notes.mjs";

test("public artifact gate rejects queue codes, including wrapped labels", () => {
  for (const text of ["待人工审稿签字", "待人工审稿：id", "待人工审稿: id", "待人工\n审稿 \n：id",
    "upstream_alert_unresolved", "claim_not_supported", "reader_receipt_missing"])
    assert.throws(() => assertPublicText(text, "fixture"), /Internal review queue/);
  assert.doesNotThrow(() => assertPublicText("系统标记待核对 https://arxiv.org/abs/2612.11762 https://github.com/vllm-project/vllm/pull/123", "body"));
});

test("public artifact gate checks current intros, warnings and indexed frozen blocks", async () => {
  const root = await mkdtemp(join(tmpdir(), "public-notes-gate-"));
  const base = pathToFileURL(root + "/");
  const json = async (path, value) => {
    await writeFile(join(root, path), JSON.stringify(value));
  };
  try {
    await mkdir(join(root, "word-reports/day/version"), { recursive: true });
    await mkdir(join(root, "feedback-pages/documents"), { recursive: true });
    await json("word-reports/catalog.json", { days: { day: { current: "version", versions: [{ sha256: "version", path: "day/version/report.json" }] } } });
    await json("feedback-pages/index.json", { "/reports/day": "snapshot" });
    const report = { intro: [[{ text: "本期共 1 条更新。" }]], warnings: [] };
    const doc = { route: "/reports/day", blocks: [{ text: "正文", context: "标题" }] };
    const save = async () => {
      await json("word-reports/day/version/report.json", report);
      await json("feedback-pages/documents/snapshot.json", doc);
    };
    await save();
    assert.deepEqual(await checkPublicReaderNotes(base), { reports: 1, documents: 1 });
    report.intro[0][0].text = "待人工审稿：private-id";
    await save();
    await assert.rejects(checkPublicReaderNotes(base), /intro\/0/);
    report.intro[0][0].text = "干净说明";
    report.warnings.push("claim_not_supported:private-id");
    await save();
    await assert.rejects(checkPublicReaderNotes(base), /warnings\/0/);
    report.warnings = [];
    doc.blocks[0].text = "reader_receipt_missing:private-id";
    await save();
    await assert.rejects(checkPublicReaderNotes(base), /blocks\/0/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("checked-in current daily reports and every indexed public snapshot are clean", async () => {
  await checkPublicReaderNotes();
});
