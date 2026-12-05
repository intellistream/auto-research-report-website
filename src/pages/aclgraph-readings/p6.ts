import type { TopicOutline } from "./types";

export default {
  "question": "一个子图变快，整条请求为什么未必变快？",
  "title": "主机分支、设备子图和提交点怎样衔接？",
  "background": [
    "音频、视觉输入和草稿树都可能改变工作量。",
    "设备完成计算后，主机仍需验证分支或接收外部返回。"
  ],
  "progress": [
    "可捕获重复的编码层，在预算外回退。",
    "结构化调度能复用前缀，树验证能一次检验多个候选。"
  ],
  "limits": [
    "切换后端、草稿长度或接受率会混入图执行收益。",
    "迟到结果、重试和工具副作用需要明确的提交语义。"
  ],
  "objects": {
    "branch": {
      "title": "请求分支",
      "detail": "输入、条件与身份",
      "x": 1,
      "y": 1
    },
    "batch": {
      "title": "调度与组批",
      "detail": "共享前缀、预算和分桶",
      "x": 3,
      "y": 1
    },
    "subgraph": {
      "title": "设备子图",
      "detail": "编码、草稿或验证",
      "x": 5,
      "y": 1
    },
    "external": {
      "title": "外部执行",
      "detail": "主机条件与工具返回",
      "x": 1,
      "y": 3
    },
    "commit": {
      "title": "请求提交点",
      "detail": "接受、取消或重试",
      "x": 3,
      "y": 3
    },
    "result": {
      "title": "候选结果",
      "detail": "词元树与设备完成事件",
      "x": 5,
      "y": 3
    }
  },
  "relations": {
    "group": {
      "from": "branch",
      "to": "batch",
      "verb": "组批",
      "background": {
        "lead": "同一程序可派生多个共享前缀的分支。",
        "detail": "实际控制路径和请求到达时刻决定哪些任务可以组批。"
      },
      "future": "编译期计划对未见分支仍有价值吗？",
      "experiment": "固定分支轨迹，对照已有运行时与最佳静态组批。"
    },
    "capture": {
      "from": "batch",
      "to": "subgraph",
      "verb": "选图",
      "background": {
        "lead": "输入长度、编码器和后端决定可捕获区域。",
        "detail": "预算外回退及主机准备时间都要计入。"
      },
      "future": "局部图加速能否改善整条请求的尾延迟？",
      "experiment": "同后端固定输入与草稿长度，分别开关图，再放开调度反馈。"
    },
    "verify": {
      "from": "subgraph",
      "to": "result",
      "verb": "验证",
      "background": {
        "lead": "验证器可以并行处理多个草稿候选。",
        "detail": "额外计算和缓存要靠被接受的词元摊回。"
      },
      "future": "何时应缩短推测长度？",
      "experiment": "固定模型与验证轨迹，按成功提交词元计入草稿和验证成本。"
    },
    "accept": {
      "from": "result",
      "to": "commit",
      "verb": "提交",
      "background": {
        "lead": "设备完成的候选可能属于已取消分支。",
        "detail": "验证完成与结果对外生效是不同事件。"
      },
      "future": "怎样识别迟到返回并避免重复提交？",
      "experiment": "重放同一请求的取消与重试，对照提交序列、输出与资源回收。"
    },
    "tool": {
      "from": "external",
      "to": "commit",
      "verb": "返回",
      "background": {
        "lead": "工具可能具有外部副作用。",
        "detail": "重试能否安全执行取决于分支身份、幂等或补偿契约。"
      },
      "future": "跨工具重试能否与设备结果使用一致的提交判断？",
      "experiment": "用可控工具响应注入迟到与重试，区分可重放和不可撤销操作。"
    }
  },
  "research": [
    {
      "label": "怎样归因子图的端到端收益？",
      "question": "怎样归因子图的端到端收益？",
      "entry": "capture",
      "source": "pr-vllm-68831",
      "evidence": [
        "#68831 给出同后端的音频子图对照。",
        "#22172 的生产配置同时改变草稿方法与长度。"
      ],
      "inference": "先固定输入、接受轨迹与后端，分别测外围准备和设备执行，再放开组批反馈，比较达标请求与成功词元成本。",
      "annotations": {
        "group": "调度反馈",
        "capture": "同后端对照",
        "verify": "接受成本"
      }
    },
    {
      "label": "分支取消后，哪些结果还可以提交？",
      "question": "分支取消后，哪些结果还可以提交？",
      "entry": "accept",
      "source": "paper-miao2024specinfer",
      "evidence": [
        "SpecInfer 区分候选树与被接受的词元。",
        "Taskflow 组织主机条件与设备任务依赖。"
      ],
      "inference": "这些材料没有验证带外部副作用的统一取消协议。可先对照迟到的设备结果与工具返回，检查分支身份、重复提交及资源归还。",
      "annotations": {
        "verify": "设备完成",
        "accept": "分支提交",
        "tool": "外部副作用"
      }
    }
  ]
} satisfies TopicOutline;
