"""Check the rendered field contract, independent of the scientific decision."""

import pytest
from test_route_gate import PLAN, card

from research_workbench.agent_skills.route_gate import limitations


@pytest.mark.parametrize(
    "label", ["**研究决定**", "研*究*决定", "研究&#x51b3;定", "研究\u200b决定", "研究决定"]
)
@pytest.mark.parametrize("value", ["撤回", "继续"])
def test_duplicate_visible_decisions(label, value):
    assert limitations(card(PLAN + f"- {label}：{value}"))


@pytest.mark.parametrize(
    "value",
    [
        "&nbsp;",
        "&#32;",
        "<!-- TODO -->",
        "\u200b",
        "&#8203;",
        "基线",
        "**基线**：",
        "[ ](https://example.org)",
        "&#x3164;",
    ],
)
def test_empty_visible_field(value):
    notes = limitations(card(PLAN.replace("同预算独立调优在线搬运", value)))
    assert "基线" in "".join(notes)


@pytest.mark.parametrize(
    "value", ["\u200b", "&#x200d;", "撤回假设条件", "<!-- hidden -->", "&nbsp;"]
)
def test_empty_section(value):
    before, after = card().split("## 撤回假设条件")
    tail = after[after.index("## 适用范围与待核实") :]
    notes = limitations(f"{before}## 撤回假设条件\n{value}\n\n{tail}")
    assert "撤回假设条件" in "".join(notes)


@pytest.mark.parametrize(
    "plan",
    [
        PLAN.replace("：", ": "),
        PLAN.replace("基线：", "**基线**："),
        PLAN.replace("研究决定：继续", "**研究决定：** **继续**"),
        PLAN.replace("指标：", "指标&#58;").replace("p95", "`p95`"),
        PLAN.replace("只切换传输重叠并重复回放", "已有充分证据，无需新增实验"),
    ],
)
def test_visible_control(plan):
    assert not limitations(card(plan))


def test_formatted_withdrawal():
    notes = limitations(card(PLAN.replace("研究决定：继续", "**研究决定**：**撤回**")))
    assert "撤回" in "".join(notes)


@pytest.mark.parametrize("extra", ["- **研究决定**：撤回", "- 研究决\u034f定：撤回"])
def test_conflicting_decision_in_another_section(extra):
    assert limitations(card().replace("## 核心结论", "## 核心结论\n" + extra + "\n"))


def test_repeated_formatted_label():
    assert limitations(card(PLAN.replace("同预算独立调优在线搬运", "**基线**。")))


@pytest.mark.parametrize(
    "position",
    ["  **研究决定**：", "研究决定: ", "### **研究决定**：", "正文\n研究决定：", "研究决定：\n"],
)
@pytest.mark.parametrize("decision", ["继续", "撤回"])
def test_decision_requires_one_flat_field(position, decision):
    extra = "\n" + position + decision + "\n"
    assert limitations(card(PLAN + extra))
    assert limitations(card(PLAN.replace("- 研究决定：继续", "") + extra))


@pytest.mark.parametrize(
    "example",
    [
        "正文讨论研究决定：撤回是否合适。",
        "例如，研究决定：撤回。",
        "> **研究决定**：撤回",
        "> - 研究决定：撤回",
        "```markdown\n- 研究决定：撤回\n```",
        "`研究决定：撤回`",
    ],
)
def test_example_neither_overrides_nor_supplies_a_decision(example):
    assert not limitations(card(PLAN + "\n" + example))
    missing = PLAN.replace("- 研究决定：继续", "")
    assert limitations(card(missing + "\n" + example.replace("撤回", "继续")))


def test_discipline_independent_decision():
    plan = PLAN.replace("p95 等待，固定吞吐和显存", "单位面积物种数")
    assert not limitations(card(plan.replace("研究决定：继续", "**研究决定**: 继续")))


def test_inline_styling_does_not_hide_a_separate_field():
    assert limitations(card(PLAN + "\n`研究决定`：撤回"))
    assert limitations(card(PLAN + "\n研`究决`定：撤回"))
