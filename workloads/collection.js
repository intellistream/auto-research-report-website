import source from "./collector.py?raw";
import {download,esc,copyButton} from "./shared.js";
import {siteClient} from "./client.js";

const layers=[
  ["请求","调用模型的程序","图片数、相同前缀分组",'with trace.request() as row:\n    response = call_model(question)\n    row["input_tokens"] = response.usage.prompt_tokens\n    row["output_tokens"] = response.usage.completion_tokens\n    # 可选：row.update(image_count=1, prefix=group_id)'],
  ["网关","接收请求、转发响应的服务","等待接入时间、首字延迟、处理总时长、重试次数",
   'with trace.request(input_tokens=n, attempt=retry_count) as row:\n    admit()\n    row["admitted_ms"] = trace.elapsed(row["start"])\n    for part in stream_response():\n        send(part)\n        if has_text(part):\n            row.setdefault("first_ms", trace.elapsed(row["start"]))\n    row["output_tokens"] = generated_tokens'],
  ["会话与工具","多轮助手或 Agent 程序","匿名会话编号、轮次、工具耗时",
   'with trace.request(session=session_id, turn=turn_number) as row:\n    answer = call_agent(question)\n    row.update(input_tokens=answer.usage.prompt_tokens,\n               output_tokens=answer.usage.completion_tokens,\n               tool_ms=tool_time_ms)'],
  ["推理引擎","能读取调度信息的推理程序","缓存命中 token 数、批大小、排队时长",
   'with trace.request(input_tokens=input_count) as row:\n    result = run_inference()\n    row.update(output_tokens=result.output_tokens,\n               cached_tokens=result.cached_tokens,\n               batch_size=result.batch_size, queue_ms=result.queue_ms)']
];
export function collect(root,load){
  root.innerHTML='<h2>1　选择你能采集的指标</h2><p>每层都可以记录请求到达时间、输入和输出 token 数、完成状态（成功、失败、超时、拒绝或取消）。</p>'+
    '<div class="capture-layers">'+layers.map(([title,where,fields],i)=>'<button type="button" class="minor" aria-pressed="false" data-layer="'+i+'"><strong>'+title+'</strong><span>'+where+'</span><span>'+fields+'</span></button>').join("")+'</div>'+
    '<h2>2　接入采集代码</h2><p class="how"></p><div class="site-line"><button class="save"></button><button class="minor copy">复制接入示例</button></div><pre></pre>'+
    '<p>仅记录上面列出的数值。时间从启动算起，分组改成顺序编号，不记录提问、回答、账号或密钥。未测的指标请省略。</p>'+
    '<h2>3　导入并查看结果</h2><p>采集完成后，点「生成导入码」，将它粘到采集终端，网页会自动接收并分析。导入码 10 分钟内有效，仅可使用一次。直接回车只保存文件。</p>'+
    '<div class="site-line"><button class="pair">生成导入码</button><button class="minor cancel" hidden>取消接收</button></div><div role="status" class="pair-status"></div>';
  const $=s=>root.querySelector(s);
  function choose(i){
    root.querySelectorAll("[data-layer]").forEach(b=>b.setAttribute("aria-pressed",String(i===+b.dataset.layer)));
    const filename=["requests_log","gateway_log","session_log","engine_log"][i];
    $(".how").textContent="把 "+filename+".py 放到"+layers[i][1]+"旁。用 Python 3.9 或以上版本，把示例中的调用和字段换成你的程序实际使用的名称。每批最多 128 条。";
    $(".save").textContent="下载"+layers[i][0]+"采集器";
    $(".save").onclick=()=>download(filename+".py",source.replace("LAYER = 0  #","LAYER = "+i+"  #"),"text/plain");
    $("pre").textContent="import "+filename+" as trace\n\n# 每次请求都用下面的代码包住实际调用\n"+layers[i][3]+"\n\n# 这批请求全部结束后调用一次\ntrace.finish()";
    $(".copy").textContent="复制接入示例";copyButton($(".copy"),$("pre"));
  }
  choose(0);
  root.querySelectorAll("[data-layer]").forEach(b=>b.onclick=()=>choose(+b.dataset.layer));
  const button=$(".pair"),cancel=$(".cancel"),status=$(".pair-status");
  let stop=()=>{};
  button.onclick=async()=>{
    button.disabled=true;status.textContent="正在生成导入码…";
    let active=true,post,slot;
    stop=()=>{active=false;if(post&&slot)post("traffic/read",{slot,cancel:true}).catch(()=>{});status.replaceChildren();cancel.hidden=true;button.disabled=false;};
    cancel.onclick=stop;
    try{
      post=await siteClient();
      if(!active||!root.isConnected)return;
      const result=await post("traffic/start",{});slot=result.slot;
      if(!active||!root.isConnected){stop();return}
      cancel.hidden=false;
      status.innerHTML='<p>请勿分享此码。保持本页打开，脱敏指标仅临时中转，接收后从服务器移除。</p><code>'+esc(result.proof)+'</code> <button class="minor">复制导入码</button>';
      copyButton(status.querySelector("button"),status.querySelector("code"));
      while(active&&root.isConnected){
        await new Promise(resolve=>setTimeout(resolve,2500));
        if(!active||!root.isConnected)break;
        const r=await post("traffic/read",{slot});
        if(!active||!root.isConnected)return;
        if(r.capture){slot=null;status.textContent="已接收脱敏指标。";load(JSON.stringify(r.capture));return;}
      }
    }catch(e){if(active)status.textContent=(e.name==="Error"?e.message:"暂时无法连接。")+" 也可以直接选择脱敏文件。"}
    finally{if(active){if(post&&slot)post("traffic/read",{slot,cancel:true}).catch(()=>{});cancel.hidden=true;button.disabled=false;}}
  };
  return ()=>stop();
}
