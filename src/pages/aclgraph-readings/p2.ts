import type { TopicOutline } from "./types";

export default {
  "question": "地址没变，为什么重放还能读错？",
  "title": "本轮输入怎样到达正确的消费者？",
  "background": [
    "重放沿用捕获时的地址，请求集合每轮都可能改变。",
    "旧槽位里的值、有效行和完成标记不会自动失效。"
  ],
  "progress": [
    "稳定参数槽可刷新指针，计划缓冲可发布有效范围。",
    "消费前的就绪信号能约束生产与读取次序。"
  ],
  "limits": [
    "地址核验覆盖不了同址旧值。",
    "不可观测的内核状态仍须标为未知。"
  ],
  "objects": {
    "request": {
      "title": "本轮请求",
      "detail": "身份、批量与顺序",
      "x": 1,
      "y": 1
    },
    "writer": {
      "title": "元数据生产者",
      "detail": "参数、长度与块表",
      "x": 3,
      "y": 1
    },
    "buffer": {
      "title": "持久缓冲",
      "detail": "槽位、地址与值",
      "x": 5,
      "y": 1
    },
    "signal": {
      "title": "完成事件",
      "detail": "本轮通知与屏障",
      "x": 1,
      "y": 3
    },
    "reader": {
      "title": "消费内核",
      "detail": "读取输入与有效行",
      "x": 3,
      "y": 3
    },
    "binding": {
      "title": "设备地址映射",
      "detail": "捕获快照与物理页",
      "x": 5,
      "y": 3
    }
  },
  "relations": {
    "range": {
      "from": "request",
      "to": "writer",
      "verb": "定范围",
      "background": {
        "lead": "缩批后，存储容量可能大于有效行数。",
        "detail": "查询边界、KV 长度和块表必须描述同一批请求。"
      },
      "future": "换请求但批量相同时，怎样发现身份错配？",
      "experiment": "交替输入不同请求，逐行对照逐步执行的消费结果。"
    },
    "value": {
      "from": "writer",
      "to": "buffer",
      "verb": "刷新",
      "background": {
        "lead": "绑定同一槽位不保证内容已更新。",
        "detail": "生产者需在消费者读取前发布本轮值。"
      },
      "future": "哪些可观测字段能自动识别漏刷新？",
      "experiment": "留出一类历史错误，比较消费点检查与逐步执行差分。"
    },
    "binding": {
      "from": "buffer",
      "to": "binding",
      "verb": "绑定",
      "background": {
        "lead": "虚拟地址复用还依赖底层映射。",
        "detail": "检查指针只能辨认一部分绑定变化。"
      },
      "future": "地址相同时怎样判断仍映射正确数据？",
      "experiment": "分别改变指针、物理页和内容，对照地址守卫与输出。"
    },
    "consume": {
      "from": "binding",
      "to": "reader",
      "verb": "读取",
      "background": {
        "lead": "捕获的内核沿绑定地址读取。",
        "detail": "有效范围、页面映射和代际必须共同匹配。"
      },
      "future": "只改变批次尾部时，是否会误读旧行？",
      "experiment": "交替缩批与回长，保留尾部旧值并核对消费行。"
    },
    "ready": {
      "from": "signal",
      "to": "reader",
      "verb": "放行",
      "background": {
        "lead": "上一轮的就绪信号可能残留。",
        "detail": "新数据发布前放行会使合并端读到上一轮结果。"
      },
      "future": "怎样在不强制全局同步时定位提前读取？",
      "experiment": "错开生产与通知顺序，对照无强制同步的历史修复。"
    }
  },
  "research": [
    {
      "label": "如何在消费点区分旧值与无效行？",
      "question": "如何在消费点区分旧值与无效行？",
      "entry": "range",
      "source": "pr-vllm-ascend-22156",
      "evidence": [
        "#22156 对齐查询边界、KV 长度和块表。",
        "PolyGraph 用设备计划表达活跃工作范围。"
      ],
      "inference": "两种方法都知道要维护哪个字段。能否从生产、消费位置推导检查范围，并在未参与设计的错误上发现新增问题？",
      "annotations": {
        "range": "本轮身份",
        "value": "发布时间",
        "consume": "有效读取"
      }
    },
    {
      "label": "地址正确时，完成事件还可能属于上一轮吗？",
      "question": "地址正确时，完成事件还可能属于上一轮吗？",
      "entry": "ready",
      "source": "pr-vllm-67181",
      "evidence": [
        "#52440 提议核对捕获地址。",
        "#67181 在已有屏障前清除上一轮的就绪标记。"
      ],
      "inference": "检查器能否在不加入强同步的条件下定位错误通知？需要同时报告漏报、误报和时序扰动。",
      "annotations": {
        "binding": "地址身份",
        "ready": "完成代际"
      }
    }
  ]
} satisfies TopicOutline;
