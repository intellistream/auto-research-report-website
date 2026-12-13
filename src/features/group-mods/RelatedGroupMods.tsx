import { Link } from "react-router-dom";
import { useModSearchIndex } from "./search";
import "./related.css";

export default function RelatedGroupMods({topicId}:{topicId:string}) {
 const {data}=useModSearchIndex(true);
 if(!data)return null;
 const mods=data.modSearchIndex.filter(m=>m.topicIds?.includes(topicId));
 const previews=(data.previewTopics||[]).filter(m=>m.topicIds?.includes(topicId));
 if(!mods.length&&!previews.length)return null;
 const directory="/group-mods?topic="+encodeURIComponent(topicId);
 return <aside className="group-related" aria-label="相关组内 MOD">
  <strong>相关组内 MOD</strong>
  <span>已实现 {mods.length}{previews.length>0&&" · 其他项目 "+previews.length}</span>
  {mods.slice(0,4).map(m=><Link key={m.componentId} to={"/group-mods/"+m.componentId+"?view=overview&topic="+topicId}>{m.displayName}</Link>)}
  <Link to={directory}>查看本专题全部 MOD</Link>
 </aside>;
}
