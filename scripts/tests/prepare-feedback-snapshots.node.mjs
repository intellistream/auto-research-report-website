import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const workflow = readFileSync(new URL("../../.github/workflows/prepare-feedback-snapshots.yml", import.meta.url), "utf8");
const pages = readFileSync(new URL("../../.github/workflows/pages.yml", import.meta.url), "utf8");
const section = name => new RegExp(`^${name}:\\n([\\s\\S]*?)(?=^\\S|$(?![\\s\\S]))`, "m").exec(workflow)?.[1];
const steps = [...workflow.matchAll(/^      - name: (.+)\n([\s\S]*?)(?=^      - |$(?![\s\S]))/gm)];
function runBlock(name) {
  const step = steps.find(match => match[1] === name)?.[2];
  assert.ok(step, `missing step: ${name}`);
  const run = /^        run: \|\n([\s\S]*)/m.exec(step)?.[1];
  assert.ok(run, `missing multiline run block: ${name}`);
  return run.replace(/^ {10}/gm, "").trimEnd();
}
const packageCode = /^node --input-type=module <<'NODE'\n([\s\S]*)\nNODE$/.exec(runBlock("Package and verify the snapshot patch"))?.[1];
assert.ok(packageCode, "snapshot packaging must remain executable in isolation");
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), "snapshot-workflow-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("snapshot preparation only runs manually with read-only contents permission", () => {
  assert.deepEqual([...section("on").matchAll(/^  ([\w-]+):/gm)].map(match => match[1]), ["workflow_dispatch"]);
  assert.equal((workflow.match(/^\s*permissions:/gm) ?? []).length, 1);
  assert.equal(section("permissions").trim(), "contents: read");
  assert.doesNotMatch(workflow, /:\s*write\b/);
  assert.match(section("concurrency"), /cancel-in-progress: false/);
  assert.match(section("concurrency"), /inputs\.pr_number/);
  assert.match(section("concurrency"), /inputs\.ref/);
  assert.match(workflow, /runs-on: ubuntu-latest/);
  assert.match(runBlock("Require Linux x86_64"), /Linux x86_64/);
});

test("snapshot actions use the same full commit pins as Website", () => {
  const uses = [...workflow.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)].map(match => match[1]);
  assert.deepEqual(uses.map(use => use.split("@")[0]), ["actions/checkout", "actions/setup-node", "actions/upload-artifact"]);
  for (const use of uses) {
    assert.match(use, /^[\w/-]+@[0-9a-f]{40}$/);
    assert.ok(pages.includes(`uses: ${use}`), `${use} differs from Website`);
  }
  assert.match(workflow, /node-version: "22"/);
  assert.match(workflow, /persist-credentials: false/);
  assert.match(workflow, /retention-days: 7/);
});

test("shell blocks never interpolate inputs and all official publication gates run", () => {
  const lines = workflow.split("\n");
  const runs = [];
  for (let i = 0; i < lines.length; i++) {
    const match = /^(\s*)(?:- )?run:\s*(.*)/.exec(lines[i]);
    if (!match) continue;
    let run = match[2];
    while (i + 1 < lines.length && (lines[i + 1].trim() === "" || lines[i + 1].search(/\S/) > match[1].length))
      run += "\n" + lines[++i];
    runs.push(run);
  }
  for (const run of runs) assert.doesNotMatch(run, /\$\{\{\s*inputs\s*\./);
  for (const command of ["npm ci", "npx playwright-core install --with-deps --only-shell chromium",
    "npm run prepare:feedback:linux", "node scripts/check-public-pages.mjs",
    "npm run test:feedback-publication", "npx tsc -b", "npm run build"])
    assert.ok(runs.some(run => run.includes(command)), `missing gate: ${command}`);
});

test("input validation accepts one target and rejects shell syntax, unsafe refs and malformed SHAs", { skip: process.platform === "win32" }, t => {
  const dir = directory(t);
  const validate = values => spawnSync("bash", ["-e", "-o", "pipefail", "-c", runBlock("Validate target inputs")], {
    cwd: dir, encoding: "utf8", env: { ...process.env, PR_NUMBER: "", TARGET_REF: "", EXPECTED_HEAD_SHA: "",
      GITHUB_OUTPUT: join(dir, "outputs"), ...values },
  });
  for (const values of [{ PR_NUMBER: "293" }, { TARGET_REF: "snapshot-staging/pr-308" },
    { TARGET_REF: "a".repeat(40), EXPECTED_HEAD_SHA: "b".repeat(40) }])
    assert.equal(validate(values).status, 0, JSON.stringify(values));
  for (const values of [{}, { PR_NUMBER: "293", TARGET_REF: "main" }, { PR_NUMBER: "2; touch injected" },
    { PR_NUMBER: "$(touch injected)" }, { PR_NUMBER: "1\n2" }, { PR_NUMBER: "-1" },
    ...["-main", "../main", "branch..name", "a b", "a\nb", "a\tb", "a\u0001b", "a//b", "main.lock", "a/", "a@{b}",
      "$(touch injected)", "`touch injected`", "a;b", "refs/heads/.hidden"].map(TARGET_REF => ({ TARGET_REF })),
    ...["a".repeat(39), "A".repeat(40), "a".repeat(41), "g".repeat(40), "a".repeat(40) + "\n",
      "$(touch injected)"].map(EXPECTED_HEAD_SHA => ({ PR_NUMBER: "293", EXPECTED_HEAD_SHA }))])
    assert.notEqual(validate(values).status, 0, JSON.stringify(values));
  assert.equal(existsSync(join(dir, "injected")), false);
});

function repository(t) {
  const dir = directory(t);
  const write = (path, bytes) => {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), bytes);
  };
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  const commit = () => {
    git("add", ".");
    git("-c", "user.name=Changwu Li", "-c", "user.email=changwu_li@hust.edu.cn", "commit", "-m", "fixture");
    return git("rev-parse", "HEAD");
  };
  git("init", "--initial-branch=main");
  git("config", "core.autocrlf", "false");
  write("public/feedback-pages/documents/old.json", "historical text\n");
  write("public/feedback-pages/media/old.png", Buffer.from([0, 255, 128]));
  write("public/analysis-text/topic/old.json", "historical analysis\n");
  write("src/pages/analysis-text-versions.ts", "old versions\n");
  write("public/feedback-pages/index.json", '{"/":"old"}\n');
  const publication = () => write("public/feedback-pages/release.json", JSON.stringify({
    inputs: "a".repeat(64), index: digest(readFileSync(join(dir, "public/feedback-pages/index.json"))),
  }) + "\n");
  publication();
  // The fixture verifier makes a broken application fail, independently of the packager.
  write("scripts/check-public-pages.mjs", `import {readFileSync} from 'node:fs';
    import {createHash} from 'node:crypto';
    const index = readFileSync('public/feedback-pages/index.json');
    const release = JSON.parse(readFileSync('public/feedback-pages/release.json'));
    if (createHash('sha256').update(index).digest('hex') !== release.index) throw Error('bad receipt');
    for (const version of Object.values(JSON.parse(index))) readFileSync('public/feedback-pages/documents/' + version + '.json');\n`);
  const main = commit();
  mkdirSync(join(dir, "runner-temp"));
  const pack = (base = main, mainSha = main, values = {}) => spawnSync(process.execPath, ["--input-type=module", "-e", packageCode], {
    cwd: dir, encoding: "utf8", env: { ...process.env, BASE_HEAD: base, MAIN_SHA: mainSha,
      RUNNER_TEMP: join(dir, "runner-temp"), TARGET_KIND: "pr", PR_NUMBER: "293", TARGET_REF: "",
      GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "fixture/website", GITHUB_RUN_ID: "123",
      GITHUB_OUTPUT: join(dir, "outputs"), GITHUB_STEP_SUMMARY: join(dir, "summary"), ...values },
  });
  const manifest = () => JSON.parse(readFileSync(join(dir, "runner-temp/feedback-snapshots/manifest.json")));
  return { dir, write, git, commit, main, pack, publication, manifest };
}

test("checkout fetches a PR head and rejects a changed expected SHA before preparing dependencies", { skip: process.platform === "win32" }, t => {
  const repo = repository(t);
  const output = directory(t);
  const origin = join(output, "origin.git");
  repo.git("clone", "--bare", repo.dir, origin);
  repo.git("switch", "-c", "feature");
  repo.write("feature.txt", "pull request content\n");
  const head = repo.commit();
  repo.git("push", origin, "HEAD:refs/pull/293/head");
  repo.git("remote", "add", "origin", origin);
  const checkout = expected => spawnSync("bash", ["-e", "-o", "pipefail", "-c", runBlock("Check out the exact target")], {
    cwd: repo.dir, encoding: "utf8", env: { ...process.env, FETCH_REF: "refs/pull/293/head", EXPECTED_HEAD_SHA: expected,
      GITHUB_OUTPUT: join(output, "outputs"), GITHUB_ENV: join(output, "env") },
  });
  const mismatch = checkout(repo.main);
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stdout, /expected_head_sha 不符/);
  assert.equal(existsSync(join(output, "env")), false);
  const exact = checkout(head);
  assert.equal(exact.status, 0, exact.stderr);
  assert.equal(repo.git("rev-parse", "HEAD"), head);
  assert.equal(readFileSync(join(output, "env"), "utf8"), `BASE_HEAD=${head}\nMAIN_SHA=${repo.main}\n`);
});

test("an unchanged publication produces an empty patch, checksums and has_changes false", t => {
  const repo = repository(t);
  const result = repo.pack();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(repo.manifest().has_changes, false);
  assert.equal(repo.manifest().added_files_count, 0);
  assert.equal(repo.manifest().changed_routes_count, 0);
  assert.equal(readFileSync(join(repo.dir, "runner-temp/feedback-snapshots/feedback-snapshots.patch")).length, 0);
  assert.doesNotMatch(readFileSync(join(repo.dir, "summary"), "utf8"), /git apply/);
});

test("a ref target ahead of main records its own identity without a PR number", t => {
  const repo = repository(t);
  repo.write("branch-content.txt", "a branch-only input\n");
  const base = repo.commit();
  const result = repo.pack(base, repo.main, { TARGET_KIND: "ref", PR_NUMBER: "", TARGET_REF: "snapshot-staging/pr-308" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(repo.manifest().target_kind, "ref");
  assert.equal(repo.manifest().pr_number, null);
  assert.equal(repo.manifest().ref, "snapshot-staging/pr-308");
  assert.equal(repo.manifest().base_head_sha, base);
});

test("binary snapshot additions form a patch that applies to the exact base and has a verifiable manifest", t => {
  const repo = repository(t);
  repo.write("public/feedback-pages/documents/new.json", "new text\n");
  repo.write("public/feedback-pages/media/new.png", Buffer.from([0, 255, 128, 42]));
  repo.write("public/feedback-pages/index.json", '{"/":"new"}\n');
  repo.publication();
  const result = repo.pack();
  assert.equal(result.status, 0, result.stderr);
  const manifest = repo.manifest();
  assert.equal(manifest.base_head_sha, repo.main);
  assert.equal(manifest.main_sha, repo.main);
  assert.equal(manifest.has_changes, true);
  assert.equal(manifest.target_kind, "pr");
  assert.equal(manifest.pr_number, "293");
  assert.equal(manifest.ref, null);
  assert.equal(manifest.added_files_count, 2);
  assert.deepEqual(manifest.modified_files, ["public/feedback-pages/index.json", "public/feedback-pages/release.json"]);
  assert.equal(manifest.changed_routes_count, 1);
  assert.equal(manifest.workflow_run_url, "https://github.com/fixture/website/actions/runs/123");
  const output = join(repo.dir, "runner-temp/feedback-snapshots");
  const patch = readFileSync(join(output, "feedback-snapshots.patch"));
  assert.match(patch.toString(), /GIT binary patch/);
  assert.equal(manifest.patch_sha256, digest(patch));
  assert.equal(manifest.release_inputs_sha, "a".repeat(64));
  assert.equal(manifest.release_index_sha, digest(readFileSync(join(repo.dir, "public/feedback-pages/index.json"))));
  for (const line of readFileSync(join(output, "SHA256SUMS.txt"), "utf8").trim().split("\n")) {
    const [hash, file] = line.split("  ");
    assert.equal(hash, digest(readFileSync(join(output, file))));
  }
  assert.equal(repo.git("worktree", "list", "--porcelain").split("worktree ").length, 2);
});

for (const mode of ["modify", "delete", "rename", "type"]) {
  test(`packaging rejects ${mode} of historical archives`, { skip: mode === "type" && process.platform === "win32" }, t => {
    const repo = repository(t);
    const path = "public/feedback-pages/documents/old.json";
    if (mode === "modify") repo.write(path, "changed\n");
    if (mode === "delete") rmSync(join(repo.dir, path));
    if (mode === "rename") repo.git("mv", path, "public/feedback-pages/documents/moved.json");
    if (mode === "type") {
      rmSync(join(repo.dir, path));
      symlinkSync("another.json", join(repo.dir, path));
    }
    const result = repo.pack();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /历史归档不得/);
  });
}

test("packaging protects main's committed history as well as new history on the target", t => {
  const repo = repository(t);
  repo.write("public/analysis-text/topic/old.json", "branch overwrote old history\n");
  const base = repo.commit();
  const result = repo.pack(base);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /历史归档不得/);
});

test("a target behind main uses its own archive baseline", t => {
  const repo = repository(t);
  repo.write("public/analysis-text/topic/main-only.json", "new main history\n");
  const advancedMain = repo.commit();
  repo.git("checkout", "--detach", repo.main);
  const result = repo.pack(repo.main, advancedMain);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(repo.manifest().main_sha, advancedMain);
});

test("unexpected source edits and untracked garbage fail before any patch is exported", t => {
  for (const path of ["src/unrelated.ts", "garbage.txt"]) {
    const repo = repository(t);
    repo.write(path, "unexpected\n");
    const result = repo.pack();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /非快照文件/);
    assert.equal(existsSync(join(repo.dir, "runner-temp/feedback-snapshots/feedback-snapshots.patch")), false);
  }
});
