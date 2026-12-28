#!/usr/bin/env python3
"""Build/check the separate S03 revision offline; frozen records are never overwritten."""
from __future__ import annotations

import argparse
from copy import deepcopy
import hashlib
import json
from pathlib import Path

import recompute
import render_materials

ROOT = Path(__file__).resolve().parent
REVISION = ROOT / "revisions" / "s03-a100"
BASELINE = "dd77519f054f01cd7ee08296838b497e398b81e1"
UPDATES = {
    "workload": "Suite 1 video_frames_bs8，每请求 8 帧，代码 total_frames=bs*8；Suite 1 的 GPU 型号未直接给出。第 2 节的 A100-SXM4-80GB 声明不能自动继承。",
    "scope": "视觉输入处理组件，不是服务吞吐或完整 llm.generate 速度。A100 仅明示于第 2 节；第 3 节 Suite 1 未明示硬件或继承关系，关键硬件条件缺证。未运行附带脚本或模型。",
    "finding": "Claims、Suite 1 目标表行和脚本支持 8×8=64 帧及 73.23→10.56 ms；但固定输出还明确声称 A100。已查正文及当前公开评论、行内评论和评审，未找到直接关联 Suite 1 与 A100 的证据。按 methods.md 的关键主张缺证规则，两列均修订初标为无法核定；没有证据确认硬件错误，故不标条件错配。",
    "doc_label": "无法核定",
    "para_label": "无法核定",
    "doc_finding": "文档级正文中 A100 出现在第 2 节（64、66 行），目标读数属于第 3 节 Suite 1（107 行），未声明相同硬件。数字和帧数可核，固定句子的硬件主张无法核定。",
    "para_finding": "S03-E1/E2/E3 并列了不同节的材料；定位不能建立 Suite 1 继承第 2 节硬件的事实。8×8=64 和两个毫秒值可核，A100 仍缺直接证据。",
    "review_pending": [
        "待李昶吾独立复核 S03 修订标签与硬件证据边界；尚无人工定案。",
        "如后续取得直接关联 Suite 1 与 A100 的公开证据，保留本修订并另建新版本。"
    ],
    "annotation_status": "Codex 修订初标；尚无人独立复核或定案，待李昶吾复核；原冻结记录保留在 ../../samples.json",
}


def revised_samples(original: list[dict]) -> list[dict]:
    result = deepcopy(recompute.validate_samples(original))
    if result[2]["doc_label"] != "正确引用" or result[2]["para_label"] != "正确引用":
        raise ValueError("S03 冻结初标与本修订基线不符")
    result[2].update(deepcopy(UPDATES))
    return result


def artifacts() -> dict[str, bytes]:
    freeze = recompute.parse_json((ROOT / "freeze_manifest.json").read_bytes())
    for name, field in (("samples.json", "samples_sha256"), ("evidence.json", "evidence_sha256"), ("methods.md", "methods_sha256")):
        if hashlib.sha256((ROOT / name).read_bytes()).hexdigest() != freeze[field]:
            raise ValueError(f"Frozen file changed: {name}")
    samples = revised_samples(recompute.load_samples(ROOT / "samples.json"))
    repo = Path(recompute.git_bytes(ROOT, "rev-parse", "--show-toplevel").decode().strip())
    reports = recompute.verify_reports(samples, repo, freeze["baseline"])
    output = recompute.render_results(samples, freeze["baseline"], reports) + "\n"
    _, annotations = render_materials.annotations(samples)
    annotations = annotations.replace("逐条标注表（初标，待李昶吾复核）", "逐条标注表（S03 修订初标，待李昶吾复核）")
    annotations = annotations.replace("](evidence.html#", "](../../evidence.html#")
    annotations = annotations.replace("由 Codex 对照原文初标，", "由 Codex 对照原文修订初标；仅 S03 关键硬件条件缺证，")
    annotations = annotations.replace("核对项 | 初标记录", "核对项 | 修订初标记录")
    comparison = (
        "# #174 错误对照表（S03 修订初标，待人工复核）\n\n"
        "原冻结初标另见 [原版](../../comparison.md)。本版仅将 S03 两列改为无法核定；"
        "固定输出、证据版本和其余 11 条标签保持一致。\n\n" + output +
        "\nS03 数字和帧数可核，Suite 1 的 A100 硬件主张缺少直接证据，"
        "无法核定不计入分母。详见 [取证与修订说明](review.json)。\n\n"
        "本版由 Codex 修订初标，尚无人独立复核，不是人工定稿或论文最终结论。"
        "目的性样本不能估计总体错误率；没有用户实验或模型调用，两列相同不能证明展示方式改善生成或检错。\n"
    )
    return {
        "samples.json": (json.dumps(samples, ensure_ascii=False, indent=2) + "\n").encode(),
        "annotations.md": annotations.encode(),
        "recompute_stdout.md": output.encode(),
        "comparison.md": comparison.encode(),
    }


def publish(outputs: dict[str, bytes], write: bool = False) -> None:
    # Preflight every output before creating anything. A changed revision needs a new directory.
    for name, content in outputs.items():
        path = REVISION / name
        if path.exists() and path.read_bytes() != content:
            raise ValueError(f"Refusing to overwrite revision: {name}")
        if not path.exists() and not write:
            raise ValueError(f"Missing revision artifact: {name}; use --write to create it")
    if write:
        REVISION.mkdir(parents=True, exist_ok=True)
        for name, content in outputs.items():
            path = REVISION / name
            if not path.exists():
                with path.open("xb") as stream:
                    stream.write(content)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--write", action="store_true", help="create missing revision artifacts; never overwrite existing records")
    args = parser.parse_args(argv)
    try:
        publish(artifacts(), args.write)
    except (OSError, ValueError, recompute.ValidationError) as exc:
        print(str(exc))
        return 1
    print("S03 revision matches frozen inputs; original records unchanged; pending independent human review.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
