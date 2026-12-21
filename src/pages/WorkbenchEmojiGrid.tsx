import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { Apple, CarFront, Flag, Hand, Hash, Lightbulb, PawPrint, Smile, Trophy } from "lucide-react";

const categories = [
  ["smileys", "笑脸与情感", Smile], ["people", "人物与手势", Hand], ["nature", "动物与自然", PawPrint],
  ["food", "食物与饮品", Apple], ["travel", "旅行与地点", CarFront], ["activities", "活动与运动", Trophy],
  ["objects", "物品", Lightbulb], ["symbols", "符号", Hash], ["flags", "旗帜", Flag],
] as const;
const quick = [
  ["👍", "赞同"], ["✅", "收到"], ["👀", "关注"], ["🙏", "感谢"], ["🎉", "庆祝"], ["🤔", "思考"],
];
const columns = 6;
const pageRows = 10;
type Groups = typeof import("../../server/src/research_workbench/comment_emoji.json").groups;
type Props = {
  keyboard: boolean; initialCategory: number; onJump: (category: number) => void;
  choose: (emoji: string) => void;
};

export function EmojiGrid({ keyboard, initialCategory, onJump, choose }: Props) {
  const [groups, setGroups] = useState<Groups>();
  const [failed, setFailed] = useState(false);
  const [position, setPosition] = useState({ category: initialCategory, page: 0 });
  const { category, page } = position;
  const shortcuts = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const jumpRequest = useRef<{ column?: number } | null>({});

  function load() {
    setFailed(false);
    void import("../../server/src/research_workbench/comment_emoji.json")
      .then(data => setGroups(data.default.groups), () => setFailed(true));
  }
  useEffect(load, []);
  // Wait until the destination's buttons are mounted before moving keyboard focus.
  useLayoutEffect(() => {
    if (!groups || !list.current || !jumpRequest.current) return;
    const section = list.current.children[position.category] as HTMLElement;
    list.current.scrollTop = section.offsetTop;
    const { column } = jumpRequest.current;
    if (column !== undefined) section.querySelectorAll("button")[column]?.focus({ preventScroll: true });
    jumpRequest.current = null;
  }, [groups, position]);
  useLayoutEffect(() => {
    if (groups && keyboard) shortcuts.current?.querySelector("button")?.focus({ preventScroll: true });
  }, [groups, keyboard]);

  if (failed) return <button type="button" onClick={load}>表情加载失败，重试</button>;
  if (!groups) return <span role="status">正在加载表情…</span>;

  function jump(next: number, column?: number) {
    jumpRequest.current = { column };
    setPosition({ category: next, page: 0 });
    onJump(next);
  }
  function scroll() {
    const grid = list.current!;
    const cell = shortcuts.current?.firstElementChild?.getBoundingClientRect().height;
    if (!cell) return;
    const sections = Array.from(grid.children) as HTMLElement[];
    let next = 0;
    while (next + 1 < sections.length && sections[next + 1].offsetTop <= grid.scrollTop + 1) next++;
    const row = Math.max(0, grid.scrollTop - sections[next].offsetTop) / cell;
    const nextPage = Math.floor(row / pageRows);
    if (next !== category || nextPage !== page) setPosition({ category: next, page: nextPage });
  }
  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement;
    if (event.key === "PageDown" || event.key === "PageUp") {
      event.preventDefault();
      const next = category + (event.key === "PageDown" ? 1 : -1);
      jump(Math.max(0, Math.min(categories.length - 1, next)), 0);
      return;
    }
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowUp: -columns, ArrowDown: columns }[event.key];
    if (!step || !target.hasAttribute("data-emoji")) return;
    event.preventDefault();
    const choices = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-emoji]"));
    const index = choices.indexOf(target as HTMLButtonElement);
    if (index < columns && step > 0 && index + step >= columns) {
      jump(category, index + step - columns);
      return;
    }
    choices[Math.max(0, Math.min(choices.length - 1, index + step))]?.focus();
  }
  function option([emoji, name]: string[], tabIndex = -1) {
    return <button key={emoji} type="button" data-emoji aria-label={name} title={name}
      tabIndex={tabIndex} onClick={() => choose(emoji)}>{emoji}</button>;
  }
  return <div onKeyDown={navigate}>
    <div className="reaction-label">常用表情</div>
    <div ref={shortcuts} className="reaction-quick" role="group" aria-label="常用表情">
      {quick.map((item, n) => option(item, n === 0 ? 0 : -1))}
    </div>
    <div className="reaction-grid" ref={list} onScroll={scroll}>
      {categories.map(([key, label], n) => {
        // Reserve full section heights so any category can be reached immediately.
        // Only mount nearby rows, even in the 2,430-entry people section.
        const items = groups[key];
        const rows = Math.ceil(items.length / columns);
        const firstRow = n === category ? page * pageRows : n < category ? rows : 0;
        const start = Math.max(0, firstRow - pageRows);
        const end = firstRow + (n === category ? 2 : 1) * pageRows;
        return <div key={key} role="group" aria-label={label} className="reaction-section"
          style={{ height: `calc(var(--heading) + ${rows} * var(--cell))` }}>
          <div className="reaction-label reaction-heading">{label}</div>
          {Math.abs(category - n) <= 1 && <div className="reaction-cells" style={{ paddingTop: `calc(${start} * var(--cell))` }}>
            {items.slice(start * columns, end * columns).map(item => option(item))}
          </div>}
        </div>;
      })}
    </div>
    <div className="reaction-categories" role="group" aria-label="表情分类">
      {categories.map(([key, label, Icon], n) => <button key={key} type="button" title={label}
        aria-label={label} aria-current={n === category ? "location" : undefined} tabIndex={n === category ? 0 : -1}
        onClick={event => jump(n, event.detail === 0 ? 0 : undefined)} onKeyDown={event => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          const next = (n + (event.key === "ArrowRight" ? 1 : -1) + categories.length) % categories.length;
          (event.currentTarget.parentElement!.children[next] as HTMLButtonElement).focus({ preventScroll: true });
          jump(next);
        }}><Icon size={18} strokeWidth={n === category ? 2.2 : 1.8} aria-hidden /></button>)}
    </div>
  </div>;
}
