import type { WorkLayout } from "./types";

export default [
  {
    "id": "pr-vllm-ascend-20427",
    "name": "Ascend #20427",
    "edge": "restore",
    "input": "已捕获的图",
    "dependency": "CaMem 内存池",
    "actor": "映射管理器",
    "observer": "唤醒后的实例",
    "links": [
      "保留绑定",
      "检查资格",
      "恢复数据"
    ],
    "states": [
      "进入休眠",
      "原址唤醒"
    ]
  }
] satisfies WorkLayout[];
