import type { RelationId } from "./aclgraph-system";

type EvidenceNote = { finding: string; limit: string };
type Placement = { kind: "实现" | "观测" | "pr"; primary: RelationId; notes: Partial<Record<RelationId, EvidenceNote>> };

export const systemEvidence: Record<string, Placement> = {
  "pr-vllm-67279": { kind: "实现", primary: "cleanup", notes: {
    cleanup: {
      finding: "引擎关闭时清理 ATen 的 cuBLAS 工作区。在作者的 GB200 测试中，图池残留从 32 MiB 降到零。",
      limit: "复测先关旧引擎，再启新引擎。另一引擎仍在运行时，哪些工作区可释放尚未验证。",
    },
    release: {
      finding: "分配器快照显示，辅助流工作区归还了最后一个 32 MiB 活跃块，下一次捕获成功。",
      limit: "这次复测没有跟踪长期启停后的残留趋势。还需逐轮检查活跃块是否回到相同基线。",
    },
  } },
  "paper-zeng2025medusa": { kind: "实现", primary: "reuse", notes: {
    reuse: {
      finding: "Medusa 把重复准备移到离线，新进程从归档恢复图和运行资源。",
      limit: "在线计时排除了生成归档的成本。单看加载加速，仍算不出实例要复用多少次才能回本。",
    },
    bind: {
      finding: "在线恢复按可复现的分配顺序建立地址，并在当前进程重建内核资源。",
      limit: "该方法依赖分配顺序和直接指针。跨 GPU 恢复或地址无法按原布局建立时，这组结果不再足以判断能否重放。",
    },
  } },
  "paper-liu2026foundry": { kind: "实现", primary: "bind", notes: {
    bind: {
      finding: "Foundry 重载内核、重建地址映射，让归档模板中的节点绑定当前进程的资源。",
      limit: "恢复要求拓扑和地址布局兼容。部分绑定失败后能否撤销已有分配，论文没有给出联合验证。",
    },
    reuse: {
      finding: "归档同时保存图模板、节点参数以及重建运行环境所需的记录。",
      limit: "跨 rank 共享模板要求执行流等价。模型或拓扑变化后，哪些部分可独立复用仍需核验。",
    },
    capture: {
      finding: "从模板构图后，Qwen3-14B 的引擎初始化由 36–48 秒降至 1.7–1.8 秒。",
      limit: "这组初始化计时排除了权重加载与离线归档生成。缺少这两笔成本，还算不出完整冷启动的净收益。",
    },
  } },
  "pr-vllm-ascend-21921": { kind: "实现", primary: "dispatch", notes: {
    capture: {
      finding: "启动时为实际输入尺寸编译静态分段。作者报告无共享缓存时单节点准备约需 25 分钟。",
      limit: "这段准备能否回本，取决于后续请求是否命中这些尺寸。已有实验没有给出不同实例寿命下的摊销临界点。",
    },
    dispatch: {
      finding: "命中特化分段后，作者测得 1024 词元输入的首词延迟中位数由 155 毫秒降至 140 毫秒。",
      limit: "每个测试请求只生成一个词元。该结果不足以估计长输出负载的吞吐，也不能单独说明启动投入是否划算。",
    },
  } },
  "paper-zeng2026gcr": { kind: "实现", primary: "restore", notes: {
    restore: {
      finding: "GCR 分开保存控制状态和设备数据。自身第二次检查点相比第一次，平均少保存 86.6% 的数据。",
      limit: "增量保存量不能说明多个 rank 故障后能否恢复到同一轮请求。这里缺少对各 rank 通信进度和恢复后输出的联合验证。",
    },
  } },
  "pr-vllm-67583": { kind: "pr", primary: "cleanup", notes: {
    cleanup: {
      finding: "RFC 草案让执行器先同步设备，再调用模型回调清理持久状态。",
      limit: "GPU 验证对应较早提交。异常关闭过程中每项资源能否回收、其他模型接入后能否遵守同一顺序，仍需验证。",
    },
    serve: {
      finding: "草案把模型执行内存计入 KV 容量预算，并用树外语音插件做了功能验证。",
      limit: "接口没有实现跨进程序列化恢复。重启后权重、KV 和模型私有状态能否一起支撑首请求，缺少直接证据。",
    },
  } },
  "paper-kabakibo2026breakingice": { kind: "观测", primary: "capture", notes: {
    capture: {
      finding: "在 Llama2-7B 示例中，预定捕获尺寸由 3 个增至 60 个，捕获耗时由 0.33 秒增至 1.80 秒。",
      limit: "分段计时定位了等待发生在哪里。哪些尺寸值得提前捕获，还取决于之后的请求分布和实例寿命。",
    },
    reuse: {
      finding: "对照冷暖缓存并分段计时，可以区分编译、保存和加载各自造成的等待。",
      limit: "测量止于引擎初始化。它没有验证跨进程恢复或缓存失配时，旧产物是否还能安全使用。",
    },
  } },
  "pr-vllm-ascend-22754": { kind: "pr", primary: "reuse", notes: {
    reuse: {
      finding: "提案在装载前核对版本、设备和配置，失配则重新编译。旧版布局验证过再次安装已有内核包。",
      limit: "最终分目录布局缺少实机复测，冷编译与暖重启也缺少可比计时。旧版测试只能说明复用路径走通。",
    },
  } },
};
