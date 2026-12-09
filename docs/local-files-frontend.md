# 本地文献前端（#174）

消息区的“上传文献”和“本地文献”使用真实会话；空白对话先建立会话再接收文件。项目资料页默认关联项目。“文件管理”列出本人全部原件，包括零关联文件，并分别提供对话、项目、全局关联和删除操作。

## 本地开发

在网站前端工作树使用 Node.js 22。先按后端交接说明启动仅监听本机的服务，例如后端工作树的 `server/scripts/local-files-dev.py --origin http://127.0.0.1:5173 --port 8769`，再启动前端：

```bash
npm ci
VITE_WORKBENCH_MODE=enabled RESEARCH_API_PROXY=http://127.0.0.1:8769 npm run dev
```

浏览器使用 `http://127.0.0.1:5173/#/research`。Vite 保留 Host 和 Origin，同源代理 Cookie、CSRF、Agent、Notes 和管理员文件限额接口。不要将 localhost 和 127.0.0.1 混用；服务端的 origin 必须与浏览器入口相同。

## 客户端约定

- 上传使用原始 File 体；XMLHttpRequest 提供实际传输进度。手动重试保留原文件和原 Idempotency-Key，写请求不会自动重发。所有私有请求使用已有登录身份和 CSRF。
- 服务端返回 processing、ready、failed、deleted。初始 coverage 可以为空。上传接收完成不等于入库；部分位置缺失、未配置视觉服务和原文无法识别分别展示。
- 没有已发布内容的文件仍在处理时，发送前要求用户显式“本轮略过”。excludedFileIds 随该轮和重试保存。显式文件引用保留服务端解析版本，与报告、章节和笔记引用并列传输。
- 补充解析仅由“重试未完成的解析”主动触发。补充处理中已有内容仍可使用，旧引用继续指向原解析版本。阅读、做笔记和增加关联不请求解析接口。
- 关联及读取资格由服务端决定。回答和历史依据必须提供 fileId、parseVersion、locationId；客户端不从文件名、resourceId 或 sourceId 拼凑位置。打开位置时再次向原会话核权，并逐项核对返回的文件、版本和位置。
- 原文阅读按页取解析片段；已知位置直接读取 location。PDF.js 按 HTTP Range 取原件，优先渲染目标物理页，并映射服务端提供的左上原点 PDF point 区域及旋转。HTML 仅显示服务端离线提取的文字。
- 文件笔记复用 WorkbenchNoteEditor，分开保存摘录与自写批注。选区使用 Unicode code point。AI 图像说明可关联自写批注，不作为逐字原文摘录。笔记列表只读取当前页；文件视图保留授权列表游标并匹配当前 fileId，不遍历全量或下载 PDF。
- 删除后以服务端 sourceNotices / sourceState 展示“来源已删除”，隐藏摘录并保留服务端允许读取的自写批注。范围不可用、原位置不可用与来源已删除分别显示。页面重新取得焦点时重新核对文件及笔记读取结果。

## 验证

```bash
npx vitest run src/pages/workbench-local-files-sdk.test.ts src/pages/workbench-local-files.test.tsx
# 既有真实 HTTP/SSE 套件需要能导入服务依赖的 Python。
RESEARCH_WORKBENCH_PYTHON=/absolute/backend/.venv/bin/python npm test -- --maxWorkers=2
VITE_WORKBENCH_MODE=enabled npm run build
```

测试夹具为无敏感内容。真实浏览器验收覆盖上传、入库、范围关联、撤销、删除及 PDF/笔记回跳；真实模型与视觉服务是否配置应单独记录，不能把受控响应或协议夹具当作模型质量验收。此次工作只在本地实现和验证，不包含发布。
