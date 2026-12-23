# 核心任务速查（仅题目与输入，不包含评分标准）

## decode

### decode-01 · 什么是投机解码 · concept
我刚开始学推理，投机解码为什么能加速？猜错了不就白算了吗？

### decode-02 · MTP与独立草稿 · concept
MTP和拿一个小模型当draft有什么区别？模型不支持MTP是不是就不能投机了？

### decode-03 · 接受率反例 · concept
普通解码每轮2ms出1个token；一个投机配置每轮6ms平均实际出2.5个。忽略其他差异，后者是不是更快？

### decode-04 · 拒绝与状态 · concept
一轮猜4个，第二个被拒绝，那后面的KV怎么办？补采的token真的已经算过了吗？

### decode-05 · 统计口径 · grounded_search
帮我查一下我们固定vLLM版本里，投机平均接受长度到底怎么计算，和用户实际收到的token数一样吗？
固定实验版本：CANN 9.2.1；vLLM 5df63a7203cdb9328d824a27b682e77c7b9928be；vLLM-Ascend 24487f4f48ee99cf45d86d1c504e645549b8c1ef。

### decode-06 · 两种动态方案 · grounded_search
我看到了vLLM动态投机，还有adaptive verification。它们到底是在改同一件事情吗？找代码确认。 我想知道相应实现的版本边界，不限我们固定版本。

### decode-07 · 精读随机投机 · paper_reading
帮我读这篇投机解码原始论文，重点是为什么随机采样时还能保持目标模型的分布。

### decode-08 · 定义实际收益不足 · problem_definition
我遇到高接受率但吞吐没提升的情况。结合这两份材料，帮我把问题定义清楚，别急着提新算法。

### decode-09 · 设计负收益对照 · method_design
两张910B2上 Qwen3.5-35B，想知道固定K变长为什么可能变慢。帮我设计一个最小实验。

### decode-10 · 审稿诊断：快但不快 · review_diagnosis
这段报告的结论靠谱么？帮我指出问题，不要重写全文。

### decode-11 · 深研：并行草稿与验证预算 · deep_research
帮我做一份研究报告：目前投机解码在高并发下为什么容易出现负收益，大家都怎么做，哪些问题值得在昇腾上继续测？

### decode-12 · 连续研究：从猜测到实验 · research_session
1. 什么是投机解码？从一个例子讲起。
2. 那同样接受率，为什么两个draft可能速度差很多？
3. 我刚上传了这篇原始论文。能帮我读懂随机验证吗？
4. 现在假设我们不是独立小模型，而是Qwen3.5的MTP，哪些结论还能用？
5. 我只能用两张910B2，帮我设计能区分验证成本和状态成本的实验。
6. 刚刚我说错了，先不追上线收益，只有固定并发的trace。现阶段我们能下什么结论，不能下什么？

## kv

### kv-01 · KV驱逐 · concept
什么是KV驱逐？先带我从0理解。

### kv-02 · 容量估算 · concept
一个模型32层，8个KV头，头维128，BF16，普通全注意力。8192 token的KV大概多大？

### kv-03 · 前缀与内容 · concept
RAG里两个请求都有同一篇文档，但前面问题不一样，为什么不一定能复用那篇文档KV？

### kv-04 · 远端命中 · concept
CPU里已经缓存了KV，为什么TTFT还可能比重新prefill更慢？

### kv-05 · 源码复用边界 · grounded_search
能不能查固定vLLM版本的prefix缓存设计？块哈希为什么不是只看块本身？
固定实验版本：CANN 9.2.1；vLLM 5df63a7203cdb9328d824a27b682e77c7b9928be；vLLM-Ascend 24487f4f48ee99cf45d86d1c504e645549b8c1ef。

### kv-06 · 混合状态截止时间 · grounded_search
Qwen3.5这类混合模型，查查vLLM有没有解决请求结束时的state复用，以及会话等待期间保留的问题。

### kv-07 · 精读分页KV · paper_reading
这篇PagedAttention论文我想读透，它到底解决了什么内存问题？

### kv-08 · 定义热点驱逐问题 · problem_definition
长上下文一次性请求突然多起来，热前缀短请求的p99 TTFT变差。帮我判断适不适合当研究问题。

### kv-09 · 设计低比特KV实验 · method_design
给定一张卡，我想知道4bit KV到底能不能改善服务。设计一个可执行的小实验。

### kv-10 · 审稿诊断：命中率和p99 · review_diagnosis
看一下附件里的这段实验分析，结论有没有问题？

### kv-11 · 深研：可复用的上下文 · deep_research
帮我梳理多轮Agent请求下如何让KV在跨轮时更好复用，包含实际代码、最新方案和适合小规模实验的空间。

### kv-12 · 连续研究：变快还是省容量 · research_session
1. KV cache是怎么计算显存占用的？
2. 前缀复用跟压缩会互相影响吗？
3. 读一下我上传的KIVI，告诉我为什么K和V用不同量化方向。
4. 如果我的模型每个请求是长代码，生成很多token，论文的结果能直接迁移吗？
5. 帮我设计先测同batch再测固定显存最大并发的实验。
6. 补充一下，设备现在没有低比特attention kernel，只能先还原BF16。你会怎么改实验、怎么判断有没有价值？

## runtime

### runtime-01 · 连续批处理 · concept
continuous batching和普通动态batch有什么不同，为什么能解决生成长短不一的问题？

### runtime-02 · token budget · concept
调大max_num_batched_tokens为什么吞吐可能更高但聊天更卡？

### runtime-03 · 拥塞的热副本 · concept
两个副本，一个前缀全命中、排队100ms且不用额外prefill；另一个没命中、无排队、prefill 60ms。假设别的开销相同，该去哪个？

### runtime-04 · 抢占是什么 · concept
服务快满了，暂停一条正在生成的请求让短请求先跑，具体要付出什么代价？

### runtime-05 · 固定源码追调度 · grounded_search
看固定vLLM commit，帮我走一遍调度器是怎么计算本轮token预算、从等待队列接入请求的。
固定实验版本：CANN 9.2.1；vLLM 5df63a7203cdb9328d824a27b682e77c7b9928be；vLLM-Ascend 24487f4f48ee99cf45d86d1c504e645549b8c1ef。

### runtime-06 · 路由还是迁移 · grounded_search
Preble跟Llumnix是两个同类的调度工作吗？具体做什么，对同一个热点副本会怎么处理？

### runtime-07 · 精读Sarathi · paper_reading
读读Sarathi-Serve，结合它的消融实验带我理解chunked prefill真正解决的是什么。

### runtime-08 · 定义调度根因 · problem_definition
客户端上两次ITL尖峰差不多，一次怀疑prefill插队，一次怀疑慢rank。能当成同个问题吗？

### runtime-09 · 设计token budget实验 · method_design
想对比不同token budget的设置，如何避免仅靠峰值吞吐误导？

### runtime-10 · 审稿诊断：迁移收益 · review_diagnosis
请审一下附上的结论，哪些数据其实支持不了它？

### runtime-11 · 深研：Agent原生调度 · deep_research
想跟进Agent原生调度：普通请求调度和多轮工具调用工作负载相比，有哪些额外问题，目前有哪些靠谱方案？

### runtime-12 · 连续研究：上下文与SLO · research_session
1. chunked prefill为什么会影响其他人的输出？
2. 我只有短聊天和长代码混合到达，怎么选择token budget？
3. 上传的Sarathi是历史方案，帮我精读一下实际的消融。
4. 如果现在vLLM已经支持chunked prefill，我还能拿什么作为更强baseline？
5. 我想针对短请求提出一个问题，别只盯均值。
6. 更正：线上要求长请求也不能饿死。请修改方案和验收条件。

## kernel

### kernel-01 · FlashAttention · concept
为什么FlashAttention能让注意力更快？是不是把注意力变成近似计算了？

### kernel-02 · 小M为什么慢 · concept
batch=1解码时GEMM为什么容易被内存带宽而不是峰值算力限制？

### kernel-03 · Amdahl反例 · concept
假设每步10ms，attention本来2ms，现在变成1ms，其他不变，TPOT能变成多少？

### kernel-04 · 图回放与融合 · concept
ACLGraph和算子融合不是都把好多算子合在一起了吗？有什么区别？

### kernel-05 · DeepGEMM源码 · grounded_search
看DeepGEMM-Ascend这份版本，BF16 GEMM选tile时能看出哪些硬件因素？我想用910B2学起来。

### kernel-06 · 同shape不同工作 · grounded_search
两个GEMM M,N,K相同但一个还融合了bias，怎么从DeepGEMM的代码判断算的是否一样？

### kernel-07 · 精读FA · paper_reading
我想真正读懂FlashAttention这篇文章，尤其是它到底节约了哪部分IO，实验怎么证明的。

### kernel-08 · 定义小M瓶颈 · problem_definition
我们native BF16小M GEMM比现有算子快了一点，但上服务没效果。该怎么把问题范围定得更准确？

### kernel-09 · 设计融合对照 · method_design
QKV projection后立刻做另一个消费算子，想试融合。如何确认是省了搬运而不是精度/计算量变了？

### kernel-10 · 审稿诊断：异构外推 · review_diagnosis
这是组里一段GEMM摘要，你觉得说得过头了吗？

### kernel-11 · 深研：算子和图 · deep_research
深研一下Ascend原生推理算子优化：从attention/GEMM到算通融合和graph，哪些是有真实实现的技术，哪些适合单/双卡做？

### kernel-12 · 连续研究：快kernel · research_session
1. attention算子更快，为什么TPOT可能不动？
2. 我拿到一条profile，attention占device时间25%，能用Amdahl估算吗？
3. 帮我精读上传的FlashAttention，看它为什么减少IO。
4. 假设当前瓶颈不是HBM，而是低并行度和launch，该转向什么办法？
5. 帮我设计event和wall都测、且能回放真实shape的对照。
6. 新发现两个kernel的epilogue不同，先修正结论，不要再说我们已经加速了。

## moe

### moe-01 · MoE从零 · concept
MoE为什么只激活少数专家，但模型总参数还是很大？推理有什么不同？

### moe-02 · 专家均衡 · concept
专家看起来很均衡，为什么decode还是会忽然慢？

### moe-03 · 有效行和对齐行 · concept
32个token，top2，四个专家分别16/16/16/16或者31/31/1/1；每专家向上补到16的倍数，执行行数各是多少？

### moe-04 · EPLB还是改router · concept
专家负载均衡是改模型的router吗？增加几个专家副本就能解决吗？

### moe-05 · 查EPLB · grounded_search
看vLLM和Ascend的EPLB实现，它们统计的到底是哪个层面的负载？

### moe-06 · 查DeepEP计数 · grounded_search
DeepEP-Ascend与DeepGEMM-Ascend的MegaMoE报告都有GB/s，能拿来直接对比吗？去代码找分子和分母。

### moe-07 · 精读Tutel · paper_reading
帮我读这篇Tutel，主要想懂它的并行和通信设计，以及这些实验对现在LLM serving有什么参考性。

### moe-08 · 定义MoE尾部问题 · problem_definition
同一个decode batch，专家GEMM快但整体MoE层尾部很长。我们先定义问题，不要默认就是all-to-all慢。

### moe-09 · 设计专家偏斜对照 · method_design
我想在双卡上合成一组均衡和偏斜路由，怎么比较才能找到真实限制？

### moe-10 · 审稿诊断：统计误读 · review_diagnosis
附件是一段专家负载均衡的结论，导师让我看看可信吗。

### moe-11 · 深研：MoE端到端 · deep_research
调查现代MoE推理如何从router到dispatch、grouped GEMM、combine优化，尤其对比DeepSeek和开源引擎，有哪些昇腾侧仍值得验证的瓶颈？

### moe-12 · 连续研究：慢rank · research_session
1. MoE为什么要把token发给其他卡？
2. 为什么逻辑专家数量一样也会有慢rank？
3. 上传的Tutel帮我精读它的系统设计。
4. 今天的DeepEP-Ascend和Tutel是同一种优化吗？帮我查实现。
5. 我只有两卡，想测它到底是padding、GEMM还是通信尾部。设计实验。
6. 更正，拿到的计数包含padding。哪些结论必须撤回，接下来怎么测？

## dist

### dist-01 · 为何P/D分离 · concept
为什么有的服务要把读完提示词和一个个往外生成放不同机器？放一起不是少搬东西吗？

### dist-02 · TP比PP · concept
TP、PP和CP到底分别切什么？为什么TP增加后单次decode反而慢？

### dist-03 · 传输时间 · concept
假设每次KV需搬1GiB，实际有效带宽10GiB/s，没有重叠，最少花多久？如果原来省掉的prefill只有40ms呢？

### dist-04 · 目标什么时候就绪 · concept
P端提示传输成功，是不是D端已经开始decode了？

### dist-05 · Ascend代码追踪 · grounded_search
看我们固定的vLLM-vLLM Ascend pair，沿一次Mooncake KV handoff跟我说P/D分别什么时候分配、收发和放行。
固定实验版本：CANN 9.2.1；vLLM 5df63a7203cdb9328d824a27b682e77c7b9928be；vLLM-Ascend 24487f4f48ee99cf45d86d1c504e645549b8c1ef。

### dist-06 · 对比工业路径 · grounded_search
Ascend Mooncake的P-first/D pull和D-first layerwise push有什么差别？找真实设计，不要只讲名词。

### dist-07 · 精读DistServe · paper_reading
我想靠DistServe理解P/D解耦，你带我读论文，特别是goodput和怎么决定P/D资源比例。

### dist-08 · 定义分离负收益 · problem_definition
线上分离后TPOT更稳，但TTFT升高，帮我定义真正的问题，区分容量与网络。

### dist-09 · 设计双卡实验 · method_design
只有两张910B2，怎么验证P/D解耦值不值得继续而不是盲目拆分？

### dist-10 · 审稿诊断：局部网速 · review_diagnosis
这份分布式实验的结论有说服力吗？

### dist-11 · 深研：状态交接和资源比例 · deep_research
想系统研究P/D解耦和弹性配比，目前工业实现/主流引擎和论文分别解决到什么程度？小规模Ascend上有什么能验证的？

### dist-12 · 连续研究：一台机器要不要拆 · research_session
1. P/D解耦基本怎么做？
2. 如果长输入和短聊天混在一起，拆分对谁有利？
3. 上传的DistServe帮我弄懂图里goodput是怎么定义的。
4. 再看看Ascend固定版本的KV handoff，D实际什么时候就绪？
固定实验版本：CANN 9.2.1；vLLM 5df63a7203cdb9328d824a27b682e77c7b9928be；vLLM-Ascend 24487f4f48ee99cf45d86d1c504e645549b8c1ef。
5. 我只有两张910B2，帮我决定先做什么对照实验。
6. 补充：现在模型必须TP2才装得下，单卡放不下任一阶段。请调整你前面的实验，不要硬拆。

## quant

### quant-01 · 量化为什么能快 · concept
量化是怎么加速推理的？4bit和16bit相差四倍是不是速度也差四倍？

### quant-02 · W4A16与W8A8 · concept
W4A16和W8A8有啥区别，KV又是在哪一步被量化的？

### quant-03 · 内存计算 · concept
一个有10GiB BF16权重的模型，假如全转INT4并忽略scale和其他内存，权重payload多大？实际服务显存会降这么多吗？

### quant-04 · 为何负收益 · concept
启用低比特KV后能进更多请求，但同一个长对话生成慢了，正常吗？

### quant-05 · Ascend路径 · grounded_search
看固定Ascend版本W8A8_DYNAMIC和W8A8FP8_DYNAMIC的源码，为什么都叫npu_quant_matmul？我怎么知道真正用哪种精度？
固定实验版本：CANN 9.2.1；vLLM 5df63a7203cdb9328d824a27b682e77c7b9928be；vLLM-Ascend 24487f4f48ee99cf45d86d1c504e645549b8c1ef。

### quant-06 · 权重量化对比 · grounded_search
SmoothQuant、GPTQ、QServe是不是全是压权重？分别想解决哪个瓶颈，帮我查原始论文。

### quant-07 · 精读SmoothQuant · paper_reading
帮我读SmoothQuant，为什么把activation的麻烦移到weights反而能更容易量化？

### quant-08 · 定义低位执行问题 · problem_definition
最近我们想试量化，但只知道checkpoint标称4bit。到底应该如何定义一个可研究的执行瓶颈？

### quant-09 · 设计精度和速度实验 · method_design
怎么设计INT8和BF16对照，分辨decode究竟是读权重省了还是动态quant开销抵消了？

### quant-10 · 审稿诊断：显存与延迟 · review_diagnosis
请看看这段量化实验，结论有哪些不严谨。

### quant-11 · 深研：从格式到执行 · deep_research
调查现在低比特推理技术从权重量化、激活、KV到混合精度，工业界和开源代码到底走到了哪一步？Ascend 910B2有哪些实际限制？

### quant-12 · 连续研究：选择量化路径 · research_session
1. 我刚开始学量化，4bit到底是什么意思？
2. 为什么异常值会影响activation量化？
3. 帮我读上传的SmoothQuant，我要弄明白它的数学想法。
4. 我们换成910B2上的W8A8，固定vLLM-Ascend源码里有哪些步骤？
固定实验版本：CANN 9.2.1；vLLM 5df63a7203cdb9328d824a27b682e77c7b9928be；vLLM-Ascend 24487f4f48ee99cf45d86d1c504e645549b8c1ef。
5. 帮我想一个能隔离动态量化成本的实验，保持模型和任务一致。
6. 实验需求改了，我们主要想增加并发容量而非降低单请求延迟，怎么调整基线和指标？

## bench

### bench-01 · TTFT/TPOT · concept
TTFT和TPOT到底衡量什么？两个人的平均TPOT一样，为什么聊天体验依然不同？

### bench-02 · RPS与到达 · concept
两个压测RPS和长度分布都一样，结果为什么会差很多？

### bench-03 · 算逐token时延 · concept
下面是一条逐token返回的记录：发请求0ms，token分别在80/100/120/170ms收到。TTFT、平均TPOT和最大ITL各多少？

### bench-04 · goodput · concept
总共100请求，成功90，其中成功请求里TTFT达标80、TPOT达标85，能直接说联合达标75吗？

### bench-05 · 查vLLM计时 · grounded_search
看我们的固定vLLM benchmark源码，TTFT/goodput到底从什么时候开始算，客户端排队有没有算进去？
固定实验版本：CANN 9.2.1；vLLM 5df63a7203cdb9328d824a27b682e77c7b9928be；vLLM-Ascend 24487f4f48ee99cf45d86d1c504e645549b8c1ef。

### bench-06 · 真实Agent负载 · grounded_search
AgentX、SWE Prefix Reuse这类工具跟单请求压测相比真正多了什么？帮我看项目，而不是背术语。

### bench-07 · 精读ServeGen · paper_reading
读一下ServeGen，为什么简单合成负载会导致P/D资源配置选错？用论文实验具体讲。

### bench-08 · 定义归因问题 · problem_definition
有两组profile，客户端TTFT和ITL很像，但一组有长prefill，一组怀疑通信慢rank。怎样定义能区分原因的诊断问题？ 我也附上了固定版本的benchmark代码供参考。

### bench-09 · 设计真实负载对照 · method_design
想验证一个KV/Scheduling MOD在真实多轮代码负载上的价值，怎么设计benchmark，避免把多输出token当成速度提升？

### bench-10 · 审稿诊断：分位数和分母 · review_diagnosis
这段性能对比你会怎么审稿？

### bench-11 · 深研：Agent workload measurement · deep_research
帮我系统调研真实Agent推理负载如何建立、如何从client到engine/device定位瓶颈。我要能理解常见benchmark做不到什么。

### bench-12 · 连续研究：性能结果归因 · research_session
1. TTFT、TPOT和goodput怎么理解，对我们做实验有什么用？
2. 我看到吞吐提高20%，但两个实验输出长度不一样，这能不能说明优化有效？
3. 上传的ServeGen帮我读懂它生成负载的逻辑。
4. 找一个开源Agent workload，用它时应检查哪些真实流量特征？
5. 我需要设计针对固定Ascend的对照，既看短请求又看完整工作流。
6. 修正一下，新实验有10%请求超时，之前只统计成功的。请重新说明该报告能得出的结论。
