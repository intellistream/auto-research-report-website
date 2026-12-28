# #174：12 条引用核验材料（S03 修订初标）

当前待审修订将 S03 两列改为“无法核定”：vLLM #60643 第 2 节明示 A100，但第 3 节 Suite 1 未直接声明同一硬件。数值和帧数可核，关键硬件条件仍缺证。标签由 Codex 修订，尚无人独立复核或定案，不能作为论文最终结果。

| 展示方式 | 数字错引 | 条件错配 | 正确引用 | 无法核定 | 可核数 | 可核中错误率 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| 文档级链接 | 1 | 0 | 7 | 4 | 8 | 1/8（12.50%） |
| 段后定位 | 1 | 0 | 7 | 4 | 8 | 1/8（12.50%） |

无法核定均为 S03、S08、S10、S12；两列无分歧。12 条固定输出、报告版本、证据与其余 11 条标签没有改变。

- 当前修订：[逐条标注](revisions/s03-a100/annotations.md)、[错误对照表](revisions/s03-a100/comparison.md)、[样本](revisions/s03-a100/samples.json)、[真实复算输出](revisions/s03-a100/recompute_stdout.md)。
- 修订依据：[公开证据复查与版本边界](revisions/s03-a100/review.json)，包括 PR 头、指定评论及同题在途 PR 核对；[原始记录保留清单](revisions/s03-a100/initial_records.json)。
- 冻结初标：[原标注](annotations.md)、[原统计](comparison.md)、[原样本](samples.json)、[评估口径](methods.md)、[原证据](evidence.json)、[冻结清单](freeze_manifest.json)。原版仍为 1/9（11.11%），仅作历史初标记录。
- [index.html](index.html) 及其链接的 HTML 均保留为冻结初版展示；当前修订请以上述 Markdown/JSON 为准。
- [复现说明](REPRODUCE.md)、[本轮执行回执](revisions/s03-a100/run_receipt.json)、[本轮单测日志](revisions/s03-a100/unit_tests.log)、[交付哈希清单](delivery_manifest.json)。

在仓库根目录离线运行（Python 3.10+、Git、标准库）：

```bash
python3 -B benchmarks/citation_174/recompute.py benchmarks/citation_174/revisions/s03-a100/samples.json
python3 -B benchmarks/citation_174/revise_s03.py
python3 -B -m unittest discover -s benchmarks/citation_174 -p 'test_*.py' -v
python3 -B benchmarks/citation_174/validate_bundle.py
```

固定报告 Git 基线为 `617c4042c761599d6c7a297a069a949ae17f909f`，本地须已具备该提交及三份报告对象；缺失时离线校验失败，不自动联网。默认复算命令未传样本时仍核对原冻结初标。

这是目的性样本，只评估来源能否支持固定输出。段后定位由 Codex 事后整理；未进行真人检错率、耗时、模型生成或硬件实验，不能据此声称减少生成错误、提高检错率或具有总体代表性。论文未修改，所有初标仍待李昶吾独立复核。
