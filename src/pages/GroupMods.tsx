import { Navigate, useLocation, useSearchParams } from "react-router-dom";
import { lazyReader } from "./lazy-reader";
import { isResearchAtlasRoute, researchDirectoryQuery, researchHref, researchStage } from "../features/group-mods/research-directory";
import ResearchAtlas from "../features/group-mods/ResearchAtlas";
export { preloadMod } from "../features/group-mods/ResearchAtlas";
import researchAtlas from "virtual:mod-catalog";
import "../features/group-mods/group-mods.css";

const SnapshotGroupMods = lazyReader(() => import("./SnapshotGroupMods"));
const ResearchCompanion = lazyReader(() => import("../features/group-mods/ResearchCompanion"));
const relations = new Map(researchAtlas.relations);

export default function GroupMods() {
 const location=useLocation();const [query]=useSearchParams();
 if (query.has("snapshot")) return <SnapshotGroupMods/>;
 if (isResearchAtlasRoute(location.pathname,query)) return <ResearchAtlas/>;
 const segment=location.pathname.replace(/^\/group-mods\/?/,"").replace(/\/$/,"");
 const view=query.get("view");
 if (segment==="questions" || !segment && (query.has("question") || view==="questions")) return <ResearchCompanion page="questions"/>;
 if (["changes","sources"].includes(segment) || !segment && view==="history") return <ResearchCompanion page="sources"/>;
 if (!segment && query.has("relation")) {
   const modId=relations.get(query.get("relation")!);
   if(modId)return <Navigate replace to={researchHref(query.has("directory") ? researchDirectoryQuery(query) : new URLSearchParams(),{researchMod:modId,section:"compare",relation:query.get("relation")})}/>;
 }
 if (segment && researchAtlas.mods.some(mod=>mod.id===segment)) {
   if (view==="questions" || query.has("question")) {
     const companionQuery = new URLSearchParams(query);
     companionQuery.delete("view");
     companionQuery.set("mod", segment);
     return <Navigate replace to={"/group-mods/questions?" + companionQuery}/>;
   }
   return <Navigate replace to={researchHref(query.has("directory") ? researchDirectoryQuery(query) : new URLSearchParams(), {
     researchMod: segment,
     section: view==="compare" || query.has("relation") ? "compare" : null,
     relation: query.get("relation"),
   })}/>;
 }
 const oldStatus=query.get("relationStatus");
 if (!segment) return <Navigate replace to={researchHref(query,{
   view:"research-community", search:query.get("search")??query.get("q"), q:null,
   comparison:query.get("comparison")??(oldStatus==="supported"?"direct":oldStatus==="rejected"?"no":null), relationStatus:null,
   stage:researchStage(query),kind:null,snapshot:null,mod:null,status:null,review:null,relation:null,
 })}/>;
 return <ResearchAtlas/>;
}
