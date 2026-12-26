"""Python 3.9+ 纯标准库。一个进程一个文件，按调用记录，绝不传入提示词或密钥。
示例: python capture_trace.py --demo demo.jsonl
接入: from capture_trace import Trace
      log = Trace("traffic.jsonl")
      with log.request(input_tokens=128, image_count=0) as row:
          # 在这里调用自己的推理服务，拿到实际用量后填写
          row["output_tokens"] = 30
"""
import argparse
import json
import os
import threading
import time
from contextlib import contextmanager
from uuid import uuid4

class Trace:
    def __init__(self, path):
        self.file = os.fdopen(os.open(path, os.O_WRONLY|os.O_CREAT|os.O_EXCL, 0o600), "w", encoding="utf8")
        self.lock = threading.Lock()
        self.groups = {}
        self.codes = {"domain": {}, "replica": {}}
        self.start = time.monotonic_ns()
        self.total = 0

    def close(self):
        with self.lock:
            self.file.close()

    def write(self, arrival_ms, *, input_tokens=None, output_tokens=None, image_count=None,
              prefix_group=None, prefix_evidence=None, status="completed"):
        if type(arrival_ms) is not int or arrival_ms < 0 or status not in ("completed","failed","timeout","rejected","cancelled"):
            raise ValueError("请提供非负整数毫秒和允许的请求状态")
        record = dict(request_id=uuid4().hex, arrival_ms=arrival_ms, status=status)
        for k,v in (("input_tokens",input_tokens),("output_tokens",output_tokens),("image_count",image_count)):
            if v is not None:
                if type(v) is not int or not 0<=v<=10**12:
                    raise ValueError("数量必须是非负整数")
                record[k]=v
        with self.lock:
            if prefix_group is not None:
                if not isinstance(prefix_group,str) or not 0<len(prefix_group)<=128:
                    raise ValueError("只接受短匿名共享标记")
                record["prefix_group"]=self.groups.setdefault(prefix_group,"g"+str(len(self.groups)+1))
            if prefix_evidence is not None:
                e = prefix_evidence
                fields = {"domain", "replica", "prefix_tokens", "unit_tokens"}
                if (prefix_group is None or not isinstance(e, dict)
                        or not fields <= set(e) <= fields | {"ready_ms", "until_ms", "hit_tokens"}
                        or not all(type(v) is int and 0 <= v < 2**53 for v in e.values())
                        or not 0 < e["prefix_tokens"] <= (input_tokens or 0)
                        or not 16 <= e["unit_tokens"] <= 65536 or e["unit_tokens"] % 16
                        or e.get("hit_tokens", 0) > input_tokens
                        or ("ready_ms" in e) != ("until_ms" in e)
                        or "ready_ms" in e and not arrival_ms <= e["ready_ms"] < e["until_ms"]):
                    raise ValueError("请核对匿名块、存续区间和用量字段")
                record["prefix_evidence"] = dict(e)
                for key, codes in self.codes.items():
                    record["prefix_evidence"][key] = codes.setdefault(e[key], len(codes))
            self.file.write(json.dumps(record,separators=(",",":"))+"\n")
            self.file.flush()
            self.total+=1

    @contextmanager
    def request(self, *, input_tokens=None, image_count=None, prefix_group=None):
        arrival=(time.monotonic_ns()-self.start)//1000000
        row=dict(input_tokens=input_tokens,image_count=image_count,prefix_group=prefix_group)
        try:
            yield row
        except BaseException as exc:
            row["status"]="timeout" if isinstance(exc,TimeoutError) else "failed" if isinstance(exc,Exception) else "cancelled"
            raise
        finally:
            self.write(arrival,**{k:v for k,v in row.items() if k in
                       ("input_tokens","output_tokens","image_count","prefix_group","prefix_evidence","status")})

if __name__=="__main__":
    cmd=argparse.ArgumentParser(description="生成合成示例，不读取任何服务或日志")
    cmd.add_argument("--demo",required=True,help="新建 JSONL 文件路径")
    trace=Trace(cmd.parse_args().demo)
    try:
        for minute in range(12):
            for i in range(20 if minute in (3,4,9) else 6):
                trace.write(minute*60000+i*2000,input_tokens=8192 if minute in (5,8) or i%5==0 else 512,
                            output_tokens=40+i,image_count=int(i%4==0),prefix_group="p"+str(i%5))
        print(trace.total,"synthetic rows")
    finally:
        trace.close()


class GatewayTrace:
    """Single-process event recorder. Call save after draining a short capture."""
    def __init__(self):
        self.start=time.monotonic_ns()
        self.events=[]
        self.lock=threading.Lock()
        self.epoch=uuid4().hex
        self.pending=set()
        self.attempts={}

    def begin(self, *, input_tokens=None, image_count=None, retry_of=None):
        with self.lock:
            if retry_of is None:
                key=uuid4().hex
            elif retry_of not in self.attempts or retry_of in self.pending:
                raise ValueError("重试只能引用已结束的匿名请求")
            else:
                key=retry_of
            self.attempts[key]=self.attempts.get(key,-1)+1
            self._emit(key,"arrival",input_tokens=input_tokens,image_count=image_count)
            self.pending.add(key)
            return key

    def mark(self,key,event,*,output_tokens=None):
        with self.lock:
            if key not in self.pending or event not in ("admitted","first_output","completed","failed","timeout","rejected","cancelled"):
                raise ValueError("请检查请求编号和事件")
            self._emit(key,event,output_tokens=output_tokens)
            if event not in ("admitted","first_output"):
                self.pending.remove(key)

    def _emit(self,key,event,**counts):
        if len(self.events)>=18000:
            raise ValueError("采集窗口过大，请停止并分段保存")
        row=dict(event=event,timestamp_ms=(time.monotonic_ns()-self.start)//1000000,
                 clock_domain="gateway",request_id=key,attempt=self.attempts[key],
                 process_id="gw",process_epoch=self.epoch,sequence=len(self.events),event_id=uuid4().hex)
        for name,value in counts.items():
            if value is not None:
                if type(value) is not int or not 0<=value<=10**12:
                    raise ValueError("数量必须为非负整数")
                row[name]=value
        self.events.append(row)

    def save(self,path,*,authorized,limit_ms,expected_attempts=None,sampling="unknown",goal="first_output"):
        if authorized is not True or type(limit_ms) is not int or not 1<=limit_ms<=86400000:
            raise ValueError("先核实授权与目标时限")
        if sampling not in ("sample","all","unknown") or goal not in ("first_output","completed"):
            raise ValueError("采样或目标无效")
        if expected_attempts is not None and (type(expected_attempts) is not int or expected_attempts<0):
            raise ValueError("独立计数须为非负整数")
        with self.lock:
            capture=dict(schema="gateway-cohort/1",start_ms=0,end_ms=(time.monotonic_ns()-self.start)//1000000+1,
                         clock_domain="gateway",resolution_ms=1,sampling=sampling,expected_attempts=expected_attempts,
                         goal=goal,limit_ms=limit_ms,authorized=True)
            with os.fdopen(os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600),"w",encoding="utf8") as f:
                json.dump(dict(capture=capture,events=self.events),f,separators=(",",":"))
