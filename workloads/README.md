# 负载分析

主站和 Pages 仍从顶栏进入 `workloads/index.html`。从数据集找负载，或从优化方向、MOD 反查配置。详情页给出机制依据、适用条件和服务器命令。推荐顺序表示建议试验的顺序，不能推断已经加速。

## 验证入口

- `#library` 搜索 FrontierScience 或 GSM8K，切换数据集并进入相关负载。
- `#instances/detail/catalog%2FE02%2Feviction` 查看推荐与仓库，展开「运行与比较」，选择实现后核对两组命令。
- `#recipe` 生成单来源构造命令，材料核验与构造在授权服务器完成。完整本地工作台提供多源构造与材料预览。
- `#report` 分析只有 arrival_ms 和 input_tokens 两列的匿名 JSONL。按从零开始的秒窗比较两个高峰。
- `#runs` 本地读取一到两份 studio-report.json，可以从不同目录分两次选取同名文件。数据不上传。不同实验条件的报告不能配对，未经核验的结果不会进入排名。

执行环境安装配套的工作台、固定读取器和 [benchmark](https://github.com/vLLM-HUST/llm-workloads-and-benchmarks/pull/831)。网页不启动模型、不切换 MOD、不连个人电脑。原件与受控资源保留在授权环境。

## 更新与回归

在负载研究仓 workload-preparation 目录执行 `python tools/export_report_site.py <审核过的工作台发行包> <本站源码根目录>`。它提取离线统计数据，按工作台入口清单拼接前端代码，生成 workloads 下的 index.html、assets.json 和 workloads/assets 下的三项资源。网站自有的 portal.js 和 portal.css 负责加载、返回研报以及浏览器内操作。仅提交审核后的派生资源。不得拷贝发行包、原件、私有服务配置或用户报告。

执行 `npm run test:unit -- workloads`，分别以根路径和 `VITE_BASE_PATH=/auto-research-report-website/` 构建。检查上述入口在宽屏与手机上的操作和返回链接。历史四批数据与原渲染回归保留，旧页面标记只用于测试。回退时一起还原入口、资产和校验清单。

### 重新导出时的验收

`assets/app.js` 是拼接后的工作台代码。本次修正涉及上游的 `workloads.js`、`atlas-library.js`、`instance-finder.js`、`mod-routes.js`、`workload-plots.js` 和 `experiment.js`。从旧版工作台重新导出会覆盖修正。升级时先核对这六个模块与 `assets.json`，运行 `npm run test:unit -- workloads`，再复查以下操作。

- 在「有通用脚本可回放请求」下搜索 `BEIR_NFCORPUS` 应无匹配，取消筛选可查看三份专用输入。可回放按配置 ID 对应的已预检文件统计，共用输入仍需另配服务策略。
- 在 `#instances/detail/catalog%2FA03%2Fmain%2Fquery-depth-1` 选择 PyramidKV，再切换输入文件。最长输入从 6,870 变为 2,097 token 时，推荐、图表、实验选项与命令应同步更新。对照组只保留基线。切回基线组可重新选用该 MOD。
- 用 2 条成功、1 条错误、1 条未发出的报告核对评分。两条成功均正确时按 2/4 计，申报 4/4 时拒绝导入和比较。摘要校验和逐条状态核对只能验证内部一致性，无法代替对原始答案和执行过程的核验。
