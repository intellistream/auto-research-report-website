import assert from "node:assert/strict";
import { cp, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { assertPublicText, checkPublicReaderNotes } from "../check-public-reader-notes.mjs";
import { isInternalReview } from "../../src/pages/public-reader-note-policy.mjs";
import { readerInputs, sha256, verifyReaderRelease } from "../public-feedback-release.mjs";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const contract = JSON.parse(await readFile(new URL("../../docs/contracts/public-reader-notes/cases.json", import.meta.url), "utf8"));

test("each runtime research JSON invalidates an otherwise valid reader receipt", async () => {
  const base = await mkdtemp(join(tmpdir(), "research-reader-inputs-"));
  const runtime = ["research-atlas.v1.json", "research-audit.v3.json", "research-comparisons.v1.json"];
  try {
    for (const path of ["src", "public/feedback-pages", "schemas", "topics", "data/group-research"])
      await mkdir(join(base, path), { recursive: true });
    // Only the public fixtures are mutated. Read the real compiler and its
    // dependencies instead of maintaining a second release input manifest.
    for (const path of ["scripts", "server", "workloads"])
      await symlink(join(repository, path), join(base, path), "junction");
    for (const path of ["index.html", "vite.config.ts", "package-lock.json", "data/group-research/inference-stage-mapping.v1.json",
      ...runtime.map(name => "data/group-research/" + name)])
      await cp(join(repository, path), join(base, path));
    const index = Buffer.from("{}\n");
    const inputs = await readerInputs(base);
    await writeFile(join(base, "public/feedback-pages/release.json"), JSON.stringify({ inputs, index: sha256(index) }));
    await verifyReaderRelease(index, base);
    for (const [i, name] of runtime.entries()) {
      const path = join(base, "data/group-research", name);
      const original = await readFile(path);
      const document = JSON.parse(original);
      if (i === 0) document.mods[0].summary.result += " 指纹回归探针";
      else if (i === 1) document.items[0].reason += " 指纹回归探针";
      else document[0].question += " 指纹回归探针";
      await writeFile(path, JSON.stringify(document));
      assert.notEqual(await readerInputs(base), inputs, name);
      await assert.rejects(verifyReaderRelease(index, base), /prepare:feedback/, name);
      await writeFile(path, original);
      await verifyReaderRelease(index, base);
    }
    await writeFile(join(base, "data/group-research/mod-pr-screening.v1.json"), "candidate-only\n");
    assert.equal(await readerInputs(base), inputs, "non-runtime screening candidates do not affect the reader");
  } finally { await rm(base, { recursive: true, force: true }); }
});

test("CI uses the browser predicate for the entire cross-language contract", () => {
  for (const row of contract.cases) {
    assert.equal(isInternalReview(row.text), row.internal, row.id);
    if (row.internal) assert.throws(() => assertPublicText(row.text, row.id), /Internal review queue/, row.id);
    else assert.doesNotThrow(() => assertPublicText(row.text, row.id), row.id);
  }
});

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
