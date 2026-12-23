import ts from "typescript";

// Parse the hash-pinned distribution as syntax. Nothing in the upstream bundle
// runs on the build machine. Reject an unfamiliar public API or startup graph
// before publishing any renderer. Source locations come from the parser.
type Part = { names: string[]; source: string };
type Assets = Record<string, Record<string, unknown>>;
const incompatible = (): never => { throw Error("Unsupported workload distribution"); };

function exported(node: ts.Statement) {
  if (!ts.isExpressionStatement(node) || !ts.isBinaryExpression(node.expression)) return;
  const { left, operatorToken, right } = node.expression;
  if (operatorToken.kind !== ts.SyntaxKind.EqualsToken || !ts.isPropertyAccessExpression(left)) return;
  if (left.getText() === "window.Studio") return { name: "core", right };
  if (left.expression.getText() === "Studio") return { name: left.name.text, right };
}

function statements(node: ts.Statement) {
  if (!ts.isExpressionStatement(node) || !ts.isCallExpression(node.expression)) return incompatible();
  let fn: ts.Expression = node.expression.expression;
  while (ts.isParenthesizedExpression(fn)) fn = fn.expression;
  if (!ts.isArrowFunction(fn) || !ts.isBlock(fn.body) || fn.parameters.length) return incompatible();
  return fn.body.statements;
}

const header = [
  "const {location, history, studioSnapshot: data} = window;",
  "const controls = data.controls;",
].join("\n");

export function parseProgram(source: string) {
  const tree = ts.createSourceFile("app.js", source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
  const sections = tree.statements.filter(s => !ts.isEmptyStatement(s));
  const startup = statements(sections.pop()!).find(ts.isFunctionDeclaration);
  if (startup?.name?.text !== "start" || !startup.body) return incompatible();
  const steps = [...startup.body.statements];
  if (steps.pop()?.getText() !== "router.mount();") return incompatible();
  const prime = steps.findIndex(step => ts.isVariableStatement(step) &&
    step.declarationList.declarations.some(d => d.name.getText() === "words"));
  const mounted = steps.findIndex(step => ts.isExpressionStatement(step) &&
    ts.isCallExpression(step.expression) && step.expression.expression.getText() === "Studio.research.mount");
  if (prime < 0 || mounted < prime) return incompatible();
  const initialization = source.slice(steps[prime].getStart(), steps[mounted].end);
  const assets: Assets = Object.create(null);
  const modules: Part[] = [];
  for (const section of sections) {
    const literal = exported(section);
    if (literal) {
      assets[literal.name] = JSON.parse(literal.right.getText());
      continue;
    }
    const body = statements(section);
    const exports = body.map(exported).filter(item => !!item);
    if (!exports.length) return incompatible();
    let code = section.getText();
    for (const {name, right} of exports) {
      if (name === "experiment") {
        // The pinned renderer returns early for an on/off pair, before the
        // environment guard shared by other multi-report comparisons.
        const compare = body.find(s => ts.isFunctionDeclaration(s) && s.name?.text === "compare");
        if (!compare || !ts.isFunctionDeclaration(compare) || !compare.body) return incompatible();
        const checks = compare.body.statements.filter(ts.isIfStatement);
        const pair = checks.find(s => s.expression.getText() === 'kind==="optimization"');
        const guard = checks.find(s => s.expression.getText().includes("r.environment!==a.environment"));
        if (!pair || !guard || guard.getStart() < pair.end) return incompatible();
        code = source.slice(section.getStart(), pair.getStart()) + guard.getText() + "\n   " +
          source.slice(pair.getStart(), guard.getStart()) + source.slice(guard.end, section.end);
      }
      if (name === "factorExplorer") {
        // Keep public series indices stable when only selected histograms
        // have been loaded. Validity was computed from all original counts.
        const series = body.find(s => ts.isFunctionDeclaration(s) && s.name?.text === "series");
        if (!series || !ts.isFunctionDeclaration(series) || !series.body) return incompatible();
        const assignment = series.body.statements.find(s => ts.isExpressionStatement(s)
          && ts.isBinaryExpression(s.expression) && s.expression.left.getText() === "registry");
        if (!assignment || !ts.isExpressionStatement(assignment) || !ts.isBinaryExpression(assignment.expression))
          return incompatible();
        const selector = assignment.expression.right;
        if (!ts.isCallExpression(selector) || selector.expression.getText() !== "Studio.research.all().filter"
          || selector.arguments[0].getText() !== "s=>stats(s)") return incompatible();
        code = source.slice(section.getStart(), selector.arguments[0].getStart()) +
          "(s) => s.measured ?? stats(s)" + source.slice(selector.arguments[0].end, section.end);
      }
      if (name !== "router") continue;
      if (!ts.isObjectLiteralExpression(right) || !body.some(s => ts.isFunctionDeclaration(s) && s.name?.text === "render")) return incompatible();
      // Expose the pure route transition. Mounting upstream global event
      // handlers would create a second router outside React's lifecycle.
      code = source.slice(section.getStart(), right.getStart()) + "{ go, render, remember, datasetRoute }" + source.slice(right.end, section.end);
    }
    modules.push({ names: exports.map(e => e.name), source: code });
  }
  for (const key of ["workloadData", "planRelations", "datasetData", "experimentIndex", "dialogueEvidence", "pyramidCounts"]) {
    if (!Object.hasOwn(assets, key)) return incompatible();
  }
  if (Object.keys(assets).length !== 6 || modules[0].names[0] !== "core") return incompatible();
  const blocks = new Map<string, string>();
  for (const [i, part] of modules.entries()) {
    if (blocks.has(part.names[0])) return incompatible();
    blocks.set(part.names[0], [
      "export default function install(window, document, Studio) {",
      "const {location,history} = window;",
      part.source, ";", i ? "" : "return window.Studio;", "}",
    ].join("\n"));
  }

  function renderer(name: string) {
    const essential = ["core", "ui", "guideText", "research", "router", "navAtlas"];
    const tools = ["experiment", "recipe", "workloadPlots", "workloads", "workloadMethod", "instanceFinder"];
    const growth = ["topicHistory", "frontierLimits", "frontier", "evolution", "engine",
      "workloads", "workloadMethod", "instanceFinder"];
    // Atlas panels route to the legacy lab through links. Do not install the
    // full lab, its document listeners or its importers in these readers.
    const atlas = [...tools, "engine", "workloads", "instanceFinder", "expertPairs",
      "hybridPairs", "focusRestoredPair", "factorGuide", "factorViews", "directionIndex",
      "figures", "datasetCharts", "directPackage", "factorExplorer", "factorObservations",
      "pyramidScreen", "kvStudy", "lengthPair", "modEffects", "modRoutes", "atlasLibrary", "publicLimits",
      "screen", "serviceStudies", "sessionObs", "topicHistory", "topics"];
    const include = new Set([...essential, ...(name === "growth" ? growth : name === "atlas" ? atlas : tools)]);
    const selected = name === "legacy" ? modules : modules.filter(item => item.names.some(key => include.has(key)));
    if (name !== "legacy") {
      const available = new Set(selected.flatMap(part => part.names));
      if ([...include].some(key => !available.has(key))) return incompatible();
    }
    const imports = selected.map((part, i) => 'import install' + i + ' from "virtual:workload-part/' + part.names[0] + '";');
    const install = selected.slice(1).map((_, i) => 'install' + (i + 1) + '(window, document, Studio);');
    const start = name === "legacy" ? steps.map(step => step.getText()).join("\n") :
      [header, initialization, {
        growth: `
          Studio.instanceFinder.entries = data.configurations.map(entry => ({
            ...entry, output: Studio.instanceFinder.output(entry),
          }));
          Studio.evolution.mount(data.evolution);
          Studio.frontier.ready();`,
        tools: `
          Studio.instanceFinder.entries = data.configurations.map(entry => ({
            ...entry, output: Studio.instanceFinder.output(entry),
          }));`,
        atlas: `
          Object.assign(Studio.core.state, {
            directions: data.directions, sources: data.sources, factors: data.factors,
            sourceById: new Map(data.sources.map(source => [String(source.id), source]))
          });
          Studio.expertPairs.mount(data.expert_pair);
          Studio.hybridPairs.mount(data.hybrid_pair);
          Studio.factorGuide.mount(measured, data.factor_index);
          Studio.factorViews.mount(data.factor_index, data.public_trace_sources);
          Studio.instanceFinder.mount(data.use_coverage, data.source_screen, data.recipe_reuse);`,
      }[name]].join("\n");
    return [...imports,
      "export default async function createStudio(window, document, assets) {",
      "const Studio = Object.assign(install0(window, document), assets);",
      ...install, start, "return Studio;", "}",
    ].join("\n");
  }
  return { blocks, assets, renderer };
}
