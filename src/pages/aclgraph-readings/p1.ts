import type { TopicOutline } from "./types";

export default {
  "question": "多留一张图，会少服务多少请求？",
  "title": "图池和 KV 如何分配同一份显存？",
  "background": [
    "输入形状变化时，请求可能命中图桶、填充或回退。",
    "图池、工作区、权重和增长中的 KV 共用有限的 HBM。"
  ],
  "progress": [
    "KV 可按需分页，共享前缀可共用块。",
    "有限图桶和固定槽位让部分形状可重放。"
  ],
  "limits": [
    "图池保留量与实际可归还量可能不同。",
    "提高图命中率后，还需核算并发、填充和重建代价。"
  ],
  "objects": {
    "shape": {
      "title": "请求形状",
      "detail": "输入长度与图桶",
      "x": 1,
      "y": 1
    },
    "bucket": {
      "title": "图集合",
      "detail": "捕获、命中或回退",
      "x": 3,
      "y": 1
    },
    "pool": {
      "title": "图与工作区",
      "detail": "驻留缓冲、专家槽位",
      "x": 5,
      "y": 1
    },
    "queue": {
      "title": "请求队列",
      "detail": "准入、抢占与等待",
      "x": 1,
      "y": 3
    },
    "kv": {
      "title": "KV 块池",
      "detail": "物理页与前缀共享",
      "x": 3,
      "y": 3
    },
    "budget": {
      "title": "可用 HBM",
      "detail": "权重和图驻留后的余量",
      "x": 5,
      "y": 3
    }
  },
  "relations": {
    "choose": {
      "from": "shape",
      "to": "bucket",
      "verb": "选桶",
      "background": {
        "lead": "请求通常落在离散捕获尺寸之间。",
        "detail": "等待邻近请求、填充或回退会产生不同开销。"
      },
      "future": "扩大桶集合能否改善达标吞吐？",
      "experiment": "固定轨迹，比较有限图桶、更多图桶和即时执行，记录填充与等待。"
    },
    "resident": {
      "from": "bucket",
      "to": "pool",
      "verb": "驻留",
      "background": {
        "lead": "捕获的图需要稳定缓冲。",
        "detail": "专家换入也要写入图已绑定的槽位。"
      },
      "future": "同一组形状下哪些驻留对象真正共享？",
      "experiment": "逐个增加图与专家槽位，用分配快照核对新增物理占用。"
    },
    "charge": {
      "from": "pool",
      "to": "budget",
      "verb": "占用",
      "background": {
        "lead": "图与临时缓冲会改变留给 KV 的空间。",
        "detail": "自动定容可把释放量转成更多 KV，而总占用变化很小。"
      },
      "future": "一次归还究竟增加了多少可用 KV？",
      "experiment": "比较捕获前后保留块、活跃块、KV 容量与峰值。"
    },
    "allocate": {
      "from": "budget",
      "to": "kv",
      "verb": "分配",
      "background": {
        "lead": "请求长度未知，连续预留会浪费容量。",
        "detail": "块表或虚拟映射让逻辑地址与实际物理页分开。"
      },
      "future": "释放或重映射的页何时能供图池使用？",
      "experiment": "固定总显存，分别测物理页归还与重新映射的时间。"
    },
    "admit": {
      "from": "kv",
      "to": "queue",
      "verb": "准入",
      "background": {
        "lead": "每条活跃序列都需要可用 KV。",
        "detail": "一张图加速一次重放，也可能挤掉另一个请求。"
      },
      "future": "按图命中率选配置会错过更高的达标吞吐吗？",
      "experiment": "固定请求到达轨迹，对照最佳静态联合预算，计入抢占与排队。"
    }
  },
  "research": [
    {
      "label": "多留一个图桶，何时才划算？",
      "question": "多留一个图桶，何时才划算？",
      "entry": "choose",
      "source": "paper-she2026plaserve",
      "evidence": [
        "PLA-Serve 用有限图桶承接短预填充。",
        "PagedAttention 表明更高的 KV 利用率可容纳更多请求。"
      ],
      "inference": "二者的收益口径不同。固定总 HBM 后，应比较多一次命中的节省与少一份 KV 带来的等待。",
      "annotations": {
        "choose": "命中与填充",
        "resident": "新增驻留",
        "admit": "请求容量"
      }
    },
    {
      "label": "释放的显存能否转成有效容量？",
      "question": "释放的显存能否转成有效容量？",
      "entry": "charge",
      "source": "pr-vllm-66523",
      "evidence": [
        "#66523 在捕获前归还预热 KV 物理块。",
        "#22485 移除 DSpark 不消费的隐藏态缓冲。"
      ],
      "inference": "启动成功或少一次分配都不能直接推出运行期调配值得。负载切换后，容量收益能覆盖归还、重绑定和重建成本吗？",
      "annotations": {
        "charge": "真实归还量",
        "allocate": "物理页预算",
        "admit": "达标吞吐"
      }
    }
  ]
} satisfies TopicOutline;
