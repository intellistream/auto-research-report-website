// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useScopedLocalFiles } from "./workbench/useScopedLocalFiles";
import { renderHook, act } from "@testing-library/react";
import WorkbenchAgentMessage from "./WorkbenchAgentMessage";
import WorkbenchTurnEvidence from "./WorkbenchTurnEvidence";
import type { WorkbenchLocalFilesApi } from "./workbench-local-files-api";
afterEach(cleanup);
it("uses freshly configured limits, rejects an oversized TXT, then uploads a legal file", async () => {
 const quota={limits:{singleFileBytes:{txt:2097152,pdf:20971520,md:2097152,html:2097152}},usage:{bytes:0,files:0},remaining:{bytes:209715200,files:100}};
 const upload=vi.fn().mockResolvedValue({ file:{fileId:"f1"} });
 const api={quota:vi.fn().mockResolvedValue(quota),upload} as unknown as WorkbenchLocalFilesApi;
 const { result }=renderHook(()=>useScopedLocalFiles(api,"p",null,"owner",true,()=>true,()=>true));
 const send=(files:File[])=>result.current.upload(files,{studyId:"p"},"batch",()=>true);
 await act(()=>send([new File([new Uint8Array(2097153)],"over.TXT")]));
 expect(result.current.transfers[0].error).toContain("TXT 文件超过当前单文件上限 2.0 MiB");expect(upload).not.toHaveBeenCalled();
 quota.limits.singleFileBytes.txt=1048576;
 const legal=new File(["legal"],"legal.txt");
 await act(()=>send([new File([new Uint8Array(1048577)],"changed.txt"),legal]));
 expect(result.current.transfers[1].error).toContain("1.0 MiB");
 expect(upload).toHaveBeenCalledOnce();expect(upload.mock.calls[0][0]).toBe(legal);
});
it("opens the same persisted location from an answer and from historical evidence",async()=>{
 const anchor={fileId:"f1",parseVersion:"v1",locationId:"loc1",location:{kind:"pdf" as const,page:8,bbox:[40,322,555,542] as [number,number,number,number]}},open=vi.fn();
 render(<WorkbenchAgentMessage message={{messageId:"m1",turnId:"t1",sessionId:"s1",role:"assistant",sourceRefs:[],body:"该表读数待复核",createdAt:"2026-12-09",citations:[anchor]}} onOpenLocalFile={open}/>);
 fireEvent.click(screen.getByRole("button",{name:"来源 1"}));expect(open).toHaveBeenLastCalledWith(anchor);
 render(<WorkbenchTurnEvidence turnId="t1" load={vi.fn().mockResolvedValue({status:"ready",hits:[{...anchor,resourceId:"r1",text:"[待复核]",title:"原表",sourceType:"local_file"}]})} onOpenLocalFile={open}/>);
 fireEvent.click(screen.getByText("查看本次依据"));fireEvent.click(await screen.findByRole("button",{name:"查看文件原文"}));expect(open).toHaveBeenLastCalledWith(expect.objectContaining(anchor));
});
it("shows an explicit old-position notice while retaining a readable legacy answer",()=>{
 render(<WorkbenchAgentMessage message={{messageId:"m1",turnId:"t1",sessionId:"s1",role:"assistant",sourceRefs:[],body:"可读的旧回答",createdAt:"2026-12-09",citationNotice:"原位置不可用"}}/>);
 expect(screen.getByText("可读的旧回答")).toBeTruthy();expect(screen.getByText("原位置不可用")).toBeTruthy();
});
