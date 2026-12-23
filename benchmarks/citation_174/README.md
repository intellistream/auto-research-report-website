# #174：12 条引用核验初标

本目录交付网站议题 #174 的首批论文评估材料。Codex 逐条对照公开原始 PR 初标，尚无人独立复核，待李昶吾确认标注口径后再用于主稿。

两种展示使用相同的 12 条固定日报输出、原段上下文和 PR 取证版本；段后定位是本轮事后整理，不是生产系统自动定位。评价的是来源能否支持输出，不包含真人查错率、耗时或模型生成实验。

| 展示方式 | 数字错引 | 条件错配 | 正确引用 | 无法核定 | 可核数 | 可核中错误率 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| 文档级链接 | 1 | 0 | 8 | 3 | 9 | 1/9（11.11%） |
| 段后定位 | 1 | 0 | 8 | 3 | 9 | 1/9（11.11%） |

无法核定均为 S08、S10、S12；两列无分歧。本批来自指定旧审计线索，不能估计总体错误率，也不能据此声称段后定位减少生成错误或提高用户检错率。

## 从这里复核

- [逐条标注表](annotations.md)：输出、数字、模型、负载、比较臂、实验范围、两列判据和待复核项。
- [错误对照表](comparison.md)与[代表性误引及待核边界](cases.md)。
- [评估口径](methods.md)、[固定输入](samples.json)、[原始短摘与版本](evidence.json)、[冻结清单](freeze_manifest.json)。
- 本地浏览器打开 [index.html](index.html)，查看文档级链接和段后定位两份展示；GitHub 源码页面不直接运行这些 HTML。
- [复算说明](REPRODUCE.md)、[原始标准输出](recompute_stdout.md)、[运行日志](recompute_run.json)、[材料验收](VALIDATION.md)。

在网站仓库的任意检出目录运行：

```bash
python3 -B -m unittest discover -s benchmarks/citation_174 -p test_recompute.py -v
python3 -B benchmarks/citation_174/recompute.py
python3 -B benchmarks/citation_174/validate_bundle.py
```

需要 Python 3.10+、Git 和本地可读取的报告基线对象 `617c4042c761599d6c7a297a069a949ae17f909f`。12 条均填写了 `report_commit`，当前工作树创建新提交不会改变引用来源或复算结果。离线脚本验证原始字节哈希与逐字摘句，再按填写标签计数，不做语义分类。31 个单元测试使用临时合成输入；它们不是论文结果。
