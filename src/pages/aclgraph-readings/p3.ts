import type { TopicOutline } from "./types";

export default {
  "question": "为什么两项单独有效的优化，叠加后反而变慢？",
  "title": "哪些算子同时占用同一份资源？",
  "background": [
    "同一前向可把投影、注意力和通信放在不同流上。",
    "通信参与者与次序已合法，瓶颈在本地资源及数据到达时刻。"
  ],
  "progress": [
    "拆批、融合和发射重排可缩短关键路径。",
    "限制并发资源能给延迟敏感内核留出执行空间。"
  ],
  "limits": [
    "单算子和合成组合的收益可能在服务中反转。",
    "工作区和 KV 容量变化也会改变可比性。"
  ],
  "objects": {
    "chain": {
      "title": "算子依赖",
      "detail": "投影、注意力与通信",
      "x": 1,
      "y": 1
    },
    "plan": {
      "title": "执行计划",
      "detail": "拆批、融合与发射顺序",
      "x": 3,
      "y": 1
    },
    "lanes": {
      "title": "并发资源",
      "detail": "计算单元、带宽与流",
      "x": 5,
      "y": 1
    },
    "service": {
      "title": "服务窗口",
      "detail": "完成请求、首词与吞吐",
      "x": 1,
      "y": 3
    },
    "consumer": {
      "title": "下游消费者",
      "detail": "何时拿到所需数据",
      "x": 3,
      "y": 3
    },
    "budget": {
      "title": "容量预算",
      "detail": "工作区与 KV 余量",
      "x": 5,
      "y": 3
    }
  },
  "relations": {
    "schedule": {
      "from": "chain",
      "to": "plan",
      "verb": "编排",
      "background": {
        "lead": "融合或拆批会改变可并行的区域。",
        "detail": "同一算子变快后，整条路径仍可能因并行机会减少而变慢。"
      },
      "future": "静态计划能否预测组合后的关键路径？",
      "experiment": "固定输入枚举串行、拆批与融合组合，记录消费者开始时刻。"
    },
    "share": {
      "from": "plan",
      "to": "lanes",
      "verb": "发射",
      "background": {
        "lead": "处于不同流的工作仍会争用硬件。",
        "detail": "先发射的线程块可能挡住下一项工作。"
      },
      "future": "按形状选资源配额比固定上限好吗？",
      "experiment": "保持通信协议不变，对照最佳静态配额和留出负载。"
    },
    "arrive": {
      "from": "plan",
      "to": "consumer",
      "verb": "交付",
      "background": {
        "lead": "提前发射只在消费者能更早开始时兑现。",
        "detail": "重叠可能隐藏通信，也可能拖慢投影。"
      },
      "future": "单项降时会不会被另一路延迟抵消？",
      "experiment": "分别记录投影、通信、消费者等待与步耗时。"
    },
    "capacity": {
      "from": "lanes",
      "to": "budget",
      "verb": "占用",
      "background": {
        "lead": "融合改变临时工作区的大小。",
        "detail": "自动 KV 定容可能把节省的显存转成更多并发。"
      },
      "future": "计算收益中混入了多少容量效应？",
      "experiment": "分别固定 KV 容量与总 HBM，保留相同精度和请求序列。"
    },
    "finish": {
      "from": "consumer",
      "to": "service",
      "verb": "完成",
      "background": {
        "lead": "一个步骤缩短未必增加达标请求数。",
        "detail": "排队、微批切换和无图回退也计入请求时延。"
      },
      "future": "动态组合能否超过有限图族的最佳静态方案？",
      "experiment": "留出一组负载，计入图驻留、切换及每次回退，比较尾延迟。"
    }
  },
  "research": [
    {
      "label": "怎样预判重叠会加速还是拖慢消费者？",
      "question": "怎样预判重叠会加速还是拖慢消费者？",
      "entry": "share",
      "source": "paper-kamath2025pod",
      "evidence": [
        "POD-Attention 在一个内核内分配预填充与解码工作。",
        "#19716 提前投影以重叠专家分发，投影本身也会受争用拖慢。"
      ],
      "inference": "在固定通信协议下，能否用形状和资源需求预测组合反转，并优于调好的静态计划？",
      "annotations": {
        "schedule": "可并行区域",
        "share": "资源争用",
        "arrive": "消费者等待"
      }
    },
    {
      "label": "局部节省能否变成净服务收益？",
      "question": "局部节省能否变成净服务收益？",
      "entry": "capacity",
      "source": "pr-vllm-66812",
      "evidence": [
        "#66812 的默认配置有更大的 KV 容量。",
        "#63483 在并发 32 时首词改善，但吞吐出现退化。"
      ],
      "inference": "固定精度、有效输入和总显存，再单独控制 KV 容量，才能分清计算改进与并发容量的贡献。",
      "annotations": {
        "capacity": "等容量对照",
        "finish": "达标完成数"
      }
    }
  ]
} satisfies TopicOutline;
