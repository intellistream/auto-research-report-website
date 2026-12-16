import type { WorkLayout } from "./types";

export default [
  {
    "id": "paper-kwon2023vllm",
    "name": "PagedAttention",
    "edge": "admit",
    "input": "增长中的序列",
    "dependency": "空闲物理块",
    "actor": "KV 块管理器",
    "observer": "请求调度器",
    "links": [
      "申请空间",
      "提供空块",
      "决定准入"
    ],
    "states": [
      "连续预留",
      "按块分配"
    ]
  },
  {
    "id": "paper-prabhu2025vattention",
    "name": "vAttention",
    "edge": "allocate",
    "input": "连续虚拟区间",
    "dependency": "物理页池",
    "actor": "页映射器",
    "observer": "注意力内核",
    "links": [
      "指定地址",
      "供应物理页",
      "建立映射"
    ],
    "states": [
      "大物理页",
      "小物理页"
    ]
  },
  {
    "id": "paper-she2026plaserve",
    "name": "PLA-Serve",
    "edge": "choose",
    "input": "预填充长度",
    "dependency": "图桶与等待期限",
    "actor": "预填充调度器",
    "observer": "请求队列",
    "links": [
      "分流",
      "限定等待",
      "交付批次"
    ],
    "states": [
      "直接组批",
      "限时匹配图桶"
    ]
  },
  {
    "id": "paper-liu2025xllm",
    "name": "xLLM",
    "edge": "resident",
    "input": "可参数化的子图",
    "dependency": "固定地址共享池",
    "actor": "图执行器",
    "observer": "解码请求",
    "links": [
      "选择子图",
      "提供缓冲",
      "重放"
    ],
    "states": [
      "逐算子执行",
      "共享池图执行"
    ]
  },
  {
    "id": "pr-vllm-ascend-18604",
    "name": "Ascend #18604",
    "edge": "resident",
    "input": "本轮所需专家",
    "dependency": "稳定设备槽位",
    "actor": "专家装载与映射",
    "observer": "解码图访问的槽位",
    "links": [
      "指定专家",
      "限制容量",
      "按映射读取"
    ],
    "states": [
      "完整驻留配置",
      "按需装载"
    ]
  },
  {
    "id": "pr-vllm-ascend-22485",
    "name": "Ascend #22485",
    "edge": "charge",
    "input": "DSpark 输入约定",
    "dependency": "自动显存预算",
    "actor": "隐藏态缓冲构造器",
    "observer": "KV 缓存",
    "links": [
      "判断消费",
      "计算余额",
      "供给缓存"
    ],
    "states": [
      "总是分配",
      "按消费分配"
    ]
  },
  {
    "id": "pr-vllm-66523",
    "name": "vLLM #66523",
    "edge": "charge",
    "input": "预热 KV 地址",
    "dependency": "设备物理页",
    "actor": "启动分配器",
    "observer": "编码器图与 KV 缓存",
    "links": [
      "保留地址",
      "归还物理页",
      "重新定容"
    ],
    "states": [
      "先定满 KV",
      "捕获后扩容"
    ]
  },
  {
    "id": "pr-vllm-68552",
    "name": "vLLM #68552",
    "edge": "choose",
    "input": "平台图能力",
    "dependency": "用户配置",
    "actor": "图桶策略接口",
    "observer": "捕获计划",
    "links": [
      "查询策略",
      "覆盖默认值",
      "生成图桶"
    ],
    "states": [
      "公共默认策略",
      "平台选择策略"
    ]
  },
  {
    "id": "paper-wisp2026",
    "name": "WiSP",
    "edge": "allocate",
    "input": "专家命中与请求负载",
    "dependency": "KV 准入下限",
    "actor": "显存分配策略",
    "observer": "服务容量",
    "links": [
      "估算收益",
      "限制让渡",
      "调整配额"
    ],
    "states": [
      "预算固定",
      "按边际收益分配"
    ]
  },
  {
    "id": "paper-freetoken2026",
    "name": "FreeToken",
    "edge": "resident",
    "input": "跨层专家请求",
    "dependency": "图绑定的槽位",
    "actor": "专家缓存",
    "observer": "图重放",
    "links": [
      "确定需求",
      "保留地址",
      "更新映射"
    ],
    "states": [
      "固定驻留",
      "按需换入"
    ]
  },
  {
    "id": "pr-vllm-ascend-22737",
    "name": "Ascend #22737",
    "edge": "resident",
    "input": "逐层专家权重",
    "dependency": "KV 定容时机",
    "actor": "全层缓冲池",
    "observer": "可用显存",
    "links": [
      "安排预取",
      "提前计入",
      "扣除预算"
    ],
    "states": [
      "当前层装载",
      "双池预取"
    ]
  },
  {
    "id": "pr-vllm-ascend-23481",
    "name": "Ascend #23481",
    "edge": "choose",
    "input": "本轮专家集合",
    "dependency": "驻留槽位上限",
    "actor": "执行计划选择",
    "observer": "专家执行",
    "links": [
      "统计需求",
      "判断溢出",
      "选择轮次"
    ],
    "states": [
      "固定执行轮次",
      "按路由选择"
    ]
  },
  {
    "id": "pr-vllm-ascend-23804",
    "name": "Ascend #23804",
    "edge": "resident",
    "input": "专家访问记录",
    "dependency": "驻留容量",
    "actor": "LRC 替换策略",
    "observer": "后续专家访问",
    "links": [
      "更新统计",
      "限定数量",
      "选择驻留"
    ],
    "states": [
      "当前路由",
      "历史加权"
    ]
  },
  {
    "id": "pr-vllm-63155",
    "name": "vLLM #63155",
    "edge": "charge",
    "input": "多次图捕获",
    "dependency": "流与内存池",
    "actor": "捕获流选择",
    "observer": "图池占用",
    "links": [
      "发起分配",
      "限制复用",
      "观察增量"
    ],
    "states": [
      "另开捕获流",
      "复用捕获流"
    ]
  }
] satisfies WorkLayout[];
