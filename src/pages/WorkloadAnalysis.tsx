import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ChevronDown, PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { Link, useLocation } from "react-router-dom";
import { useInteractive } from "../shell/useInteractive";
import { usesPaths } from "../features/reader/links";
import { activeSection, pools, sections, workspacePath as path } from "../features/workloads/navigation";
import { researchRoute, workspaceRoute } from "../features/workloads/route";
import { Directory } from "../features/workloads/Directory";
import { Overview, Scene } from "../features/workloads/Overview";
import { Recipe, Traffic, quickPlan } from "../features/workloads/Tools";
import { ResearchView, session } from "../features/workloads/ResearchView";
import "../features/workloads/workspace.css";

export default function WorkloadAnalysis() {
  const location = useLocation();
  const route = workspaceRoute(location.pathname, usesPaths());
  const [key, arg] = route.split("/");
  const carried = useMemo(() => key === "recipe" && route.endsWith("/mix") ? quickPlan(arg) : undefined,
    [key, arg, route]);
  const selected = activeSection(key);
  const current = sections.find(s => s.key === selected)!;
  const [preference, setFolded] = useState(() => {
    try { return sessionStorage.getItem("sage-workload-folded") === "1"; } catch { return false; }
  });
  const folded = useInteractive() && preference;
  const [opened, setOpened] = useState(false);
  const mobile = useRef<HTMLButtonElement>(null);
  const [load] = useState(session);
  useEffect(() => { setOpened(false); }, [location]);
  useEffect(() => {
    try { sessionStorage.setItem("sage-workload-folded", preference ? "1" : "0"); } catch { /* Session storage is optional. */ }
  }, [preference]);
  const directory = location.state?.directory;
  const back = typeof directory === "string" && /^\/workloads\/(instances|library|catalog|factors)(\?|$)/.test(directory)
    ? directory : path(key === "scene" ? "home" : selected);
  const backTitle = sections.find(s => path(s.key) === back.split("?")[0])?.title;
  function page() {
    if (key === "home") return <Overview />;
    if (key === "scene") return <Scene source={arg} />;
    if (key === "recipe" && pools.includes(arg) && !route.endsWith("/mix")) return <Recipe source={arg?.toUpperCase()} key={route} load={load} />;
    if (route === "report/peak") return <Traffic />;
    if (!arg && (key === "library" || key === "instances" || key === "catalog" || key === "factors"))
      return <Directory section={key} key={key} />;
    return <>
      {key === "growth" && arg !== "self" && <div className="wk-title"><h1>{current.title}</h1><Link className="wk-secondary" to={path("growth/self")}>用业务数据回测</Link></div>}
      {key === "profiles" && pools.includes(arg) && <Link className="wk-secondary wk-quick" to={path("recipe/" + arg)}>构造负载</Link>}
      <ResearchView route={researchRoute(route)} load={load} recipe={carried} />
    </>;
  }
  return <div className={"wk-workspace" + (folded ? " is-folded" : "")}>
    <div className="wk-navigation" onBlur={e => {
      if (opened && !e.currentTarget.contains(e.relatedTarget)) setOpened(false);
    }} onKeyDown={e => {
      if (e.key === "Escape" && opened) { setOpened(false); mobile.current?.focus(); }
    }}>
      <button className="wk-mobile" ref={mobile} onClick={() => setOpened(v => !v)} aria-expanded={opened} aria-controls="workload-navigation">
        <PanelLeftOpen size={17} />负载分析<ChevronDown size={15} /><span>{current.title}</span>
      </button>
      <aside className={opened ? "is-open" : ""} id="workload-navigation">
        <div className="wk-rail-title"><b>工作台</b>
          <button type="button" onClick={() => setFolded(v => !v)} title={folded ? "展开目录" : "收起目录"} aria-expanded={!folded}>
            {folded ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}
          </button>
        </div>
        <nav aria-label="负载分析目录">
          {sections.map(({ key: id, title, icon: Icon, group }) => <Fragment key={id}>
            {group && <div className="wk-group">{group}</div>}
            <Link to={path(id)} aria-current={selected === id ? "page" : undefined} title={folded ? title : undefined}
              aria-label={title} onClick={() => setOpened(false)}><Icon size={18} /><span>{title}</span></Link>
          </Fragment>)}
        </nav>
      </aside>
    </div>
    <div className={"wk-content" + (key === "home" ? " wk-home" : "")}>
      {((arg && !["recipe", "preview"].includes(key) && !route.startsWith("growth/topic/")) || key === "profiles") &&
        <Link className="wk-back" to={back} state={{ directoryKey: location.state?.directoryKey }}>
          <ArrowLeft size={15} />返回{backTitle}
        </Link>}
      {page()}
    </div>
  </div>;
}
