import type { TopicOutline } from "./types";

export default {
  "question": "每张卡的负载不同，哪些通信约定仍要一致？",
  "title": "本地图容量与跨卡通信怎样衔接？",
  "background": [
    "专家路由会让各卡有效行数不同。",
    "一张卡即便没有请求，也可能属于本轮通信组。"
  ],
  "progress": [
    "可在发送前屏蔽填充行，在接收端恢复本地布局。",
    "细粒度信号和微批流水可以减少整组等待。"
  ],
  "limits": [
    "屏蔽无效行无法修复缺席的参与方。",
    "跨卡协议合法以后，协调收益仍要扣除搬运与重排成本。"
  ],
  "objects": {
    "route": {
      "title": "词元路由",
      "detail": "真实行与专家归属",
      "x": 1,
      "y": 1
    },
    "send": {
      "title": "发送缓冲",
      "detail": "有效行、分片与顺序",
      "x": 3,
      "y": 1
    },
    "recv": {
      "title": "接收缓冲",
      "detail": "行布局与本地图桶",
      "x": 5,
      "y": 1
    },
    "group": {
      "title": "通信参与组",
      "detail": "真实与空闲 rank",
      "x": 1,
      "y": 3
    },
    "signal": {
      "title": "完成信号",
      "detail": "可见性与通信次序",
      "x": 3,
      "y": 3
    },
    "expert": {
      "title": "本地消费者",
      "detail": "专家或下游流水段",
      "x": 5,
      "y": 3
    }
  },
  "relations": {
    "mask": {
      "from": "route",
      "to": "send",
      "verb": "筛行",
      "background": {
        "lead": "填充行可占图槽位，却没有真实的专家任务。",
        "detail": "若把填充行也按真实行路由，少量热专家会收到额外负载。"
      },
      "future": "各卡怎样一致区分真实行和本地填充？",
      "experiment": "固定路由轨迹，改变偏斜与填充比例，核对专家编号和字节数。"
    },
    "wire": {
      "from": "send",
      "to": "recv",
      "verb": "传输",
      "background": {
        "lead": "发送方与接收方必须约定线上有效行。",
        "detail": "本地捕获容量可不同，直接交换整桶可能失配。"
      },
      "future": "把本地容量与传输行数解耦后，是否仍有协调损失？",
      "experiment": "比较真实行传输与统一大桶，核对分片、输出和复制耗时。"
    },
    "join": {
      "from": "group",
      "to": "signal",
      "verb": "参与",
      "background": {
        "lead": "集合操作要求组内成员按约定参与。",
        "detail": "空闲 rank 过早返回会让有负载的同伴等不到匹配操作。"
      },
      "future": "再次激活的空闲 rank 能否始终跟上组内次序？",
      "experiment": "交替空批与真实批，核对每个参与者的操作序列。"
    },
    "publish": {
      "from": "send",
      "to": "signal",
      "verb": "通知",
      "background": {
        "lead": "远端缓冲被写入后还要发布完成信号。",
        "detail": "分组过大增加等待，过小则增加协议和重排成本。"
      },
      "future": "怎样选择分组而不改变数据对应关系？",
      "experiment": "扫描分组粒度，核对可逆重排，并分别记录带宽与等待。"
    },
    "launch": {
      "from": "signal",
      "to": "expert",
      "verb": "放行",
      "background": {
        "lead": "消费者只能处理已到达的真实数据。",
        "detail": "慢卡、热专家和迟到微批都会延长等待。"
      },
      "future": "细粒度放行在负载倾斜时还能带来服务收益吗？",
      "experiment": "从两卡倾斜轨迹开始，对照固定流水、最慢卡等待和端到端吞吐。"
    },
    "layout": {
      "from": "recv",
      "to": "expert",
      "verb": "装配",
      "background": {
        "lead": "本地执行可以有自己的对齐要求。",
        "detail": "接收的有效行须放入正确的本地槽位。"
      },
      "future": "额外搬运会不会抵消本地选桶收益？",
      "experiment": "改变上下游图模式，对照输出、传输量和补齐时间。"
    }
  },
  "research": [
    {
      "label": "允许各卡选不同的图时，哪些字段必须对齐？",
      "question": "允许各卡选不同的图时，哪些字段必须对齐？",
      "entry": "wire",
      "source": "pr-vllm-66465",
      "evidence": [
        "#66465 在流水边界只传真实行。",
        "#22200 要求空闲成员也执行必需的集合通信。"
      ],
      "inference": "前者放宽本地容量约束，后者保住通信契约。可否在合法的参与者、行布局与顺序内独立选桶？",
      "annotations": {
        "wire": "线上有效行",
        "join": "参与者",
        "layout": "本地容量"
      }
    },
    {
      "label": "倾斜负载下，细粒度放行还能缩短多少等待？",
      "question": "倾斜负载下，细粒度放行还能缩短多少等待？",
      "entry": "publish",
      "source": "paper-hong2026flashoverlap",
      "evidence": [
        "FlashOverlap 用就绪信号与重排衔接计算和通信。",
        "FlashMoE 只传真实词元，在本地补齐。"
      ],
      "inference": "若现有屏蔽、暂存与流水已消除等待，继续协调可能只增加开销。应在修复后轨迹上核对最慢卡等待与净收益。",
      "annotations": {
        "mask": "真实工作量",
        "publish": "发布粒度",
        "launch": "慢卡等待"
      }
    }
  ]
} satisfies TopicOutline;
