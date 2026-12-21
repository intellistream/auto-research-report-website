export async function siteClient(){
  if(location.origin!=="https://workbench.sage.org.ai")throw Error("请登录研报网站使用这项功能。预览中可直接使用示例或手动设置。");
  const session=await fetch("/api/session",{cache:"no-store",credentials:"same-origin",redirect:"error",signal:AbortSignal.timeout(8000)});
  if(!session.ok)throw Error("请先登录研报网站。");
  const {member,csrf_token}=await session.json();
  if(!member?.user_id||!csrf_token)throw Error("请先登录研报网站。");
  return async (key,data)=>{
    const res=await fetch("/api/workloads/v1/"+key,{method:"POST",headers:{"Content-Type":"application/json","X-CSRF-Token":csrf_token},
      credentials:"same-origin",cache:"no-store",redirect:"error",body:JSON.stringify(data),signal:AbortSignal.timeout(30000)});
    if(!res.ok)throw Error(({400:"请只写实验需求，去掉链接、身份信息和密钥。",401:"请重新登录。",403:"没有使用权限或登录已过期。",404:"导入码已过期或服务尚未更新。",429:"本次额度已用完或操作太快，请稍后再试。",502:"AI 没有返回可用建议，可改用手动设置。",503:"站点尚未启用此功能。"})[res.status]||"服务暂时不可用。");
    return res.json();
  };
}
