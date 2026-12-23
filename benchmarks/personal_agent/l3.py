"""L3 browser layer: reuse existing frontend browser/fullstack tests.

This round does not build a separate browser benchmark platform.  The module
only inspects which existing test entry points and browser dependencies are
present so the coverage report stays truthful.
"""

from __future__ import annotations

import json
import shutil
from pathlib import Path
from typing import Any

from .version import REPO_ROOT

BROWSER_TEST_CANDIDATES = [
    {
        "path": "src/pages/WorkbenchSkillRunPanel.browser.test.ts",
        "runner": "vitest + playwright-core Chromium via scripts/tests/reader-fixture.mjs",
        "enable": "WORKBENCH_CSP_BROWSER=1 (requires sealed build and Chromium)",
        "covers": "技能产物面板布局/引用/CSP；API 响应为路由 mock，不是真实 PA 后端",
    },
    {
        "path": "src/pages/workbench-csp-browser.test.ts",
        "runner": "vitest + playwright-core Chromium",
        "enable": "WORKBENCH_CSP_BROWSER=1",
        "covers": "浏览器 CSP / sealed workbench gate",
    },
    {
        "path": "src/pages/workbench-ime-browser.test.ts",
        "runner": "vitest + playwright-core Chromium",
        "enable": "WORKBENCH_IME_BROWSER=1",
        "covers": "中文输入法交互（assistant IME / sealed workbench）",
    },
    {
        "path": "src/pages/workbench-phase2c-fullstack-e2e.test.tsx",
        "runner": "vitest jsdom + 真实 loopback HTTP (scripts/tests/phase2c-live-server.mjs)",
        "enable": "npm run test:workbench-fullstack",
        "covers": "选择/反馈/认证等全栈交互；不是 Chromium 渲染，也不是 PA 真实模型流式",
    },
]

INTERACTION_GAPS = [
    {
        "interaction": "文件上传（拖拽/选择文件、多文件、失败重试）",
        "status": "not_covered_by_l3",
        "note": "L1/L2 已通过 HTTP 覆盖 upload→preview→confirm；浏览器端文件选择器与 UI 状态未在 Chromium 中验证",
    },
    {
        "interaction": "编辑/重提交、任务取消与恢复（刷新后恢复流）",
        "status": "not_covered_by_l3",
        "note": "phase2c 覆盖部分选择/反馈；PA 会话流的刷新恢复、SSE Last-Event-ID 与浏览器端取消未覆盖",
    },
    {
        "interaction": "流式结果渲染（逐步 delta、工具卡片、确认卡）",
        "status": "partial_via_skill_panel",
        "note": "WorkbenchSkillRunPanel.browser.test.ts 使用 mock 路由验证技能面板；未接真实 Turn SSE",
    },
    {
        "interaction": "真实部署与 C 端人工体验（登录、CSP、网络抖动、移动端）",
        "status": "not_covered",
        "note": "本轮不访问线上站点；L3 结论不能等同于真实部署或人工 C 端验收",
    },
]


def inspect_l3_environment(repo_root: Path = REPO_ROOT) -> dict[str, Any]:
    node_modules = (repo_root / "node_modules").exists()
    playwright_pkg = repo_root / "node_modules" / "playwright-core"
    tests = []
    for item in BROWSER_TEST_CANDIDATES:
        path = repo_root / item["path"]
        tests.append({**item, "exists": path.is_file(), "bytes": path.stat().st_size if path.is_file() else 0})
    chrome_candidates = [
        shutil.which("chromium"),
        shutil.which("chromium-browser"),
        shutil.which("google-chrome"),
        shutil.which("chrome"),
        shutil.which("msedge"),
    ]
    chromium_hint = next((path for path in chrome_candidates if path), None)
    return {
        "layer": "L3",
        "executed": False,
        "status": "reuse_only_not_executed",
        "nodeModulesPresent": node_modules,
        "playwrightCoreInstalled": playwright_pkg.is_dir(),
        "chromiumOnPath": chromium_hint,
        "reusableTests": tests,
        "interactionCoverage": INTERACTION_GAPS,
        "howToRunWhenDependenciesExist": [
            "npm ci",
            "# 准备封存构建（WORKBENCH_OUT）后：",
            "WORKBENCH_CSP_BROWSER=1 npx vitest run src/pages/WorkbenchSkillRunPanel.browser.test.ts src/pages/workbench-csp-browser.test.ts",
            "WORKBENCH_IME_BROWSER=1 npx vitest run src/pages/workbench-ime-browser.test.ts",
            "npm run test:workbench-fullstack",
        ],
        "limitations": [
            "本轮未安装 node_modules/Chromium，未实际执行 L3。",
            "现有浏览器测试使用 mock API 或前端本地 fixture，不能替代 L2 真实模型能力分。",
            "L3 测的是浏览器交互与渲染，不是线上部署或真实 C 端人工体验的等价物。",
        ],
    }


def main() -> int:
    print(json.dumps(inspect_l3_environment(), ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
