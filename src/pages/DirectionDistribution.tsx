import { useId, useState } from "react";
import { useSearchParams } from "react-router-dom";
import type { DirectionKey } from "../optimization";
import { donutArc } from "../donut";
import { PRList } from "./InferenceMap";
import { useFlowEvidence, type FlowObservation } from "./flow-summary";
import {
  communitySources,
  directionDistribution,
  prDirection,
  type Distribution,
} from "./direction-distribution";
import "./direction-distribution.css";

const percent = (value: number | null) =>
  value === null ? "—" : value.toFixed(1) + "%";

function Ring({ stats, label, selected }: {
  stats: Distribution;
  label: string;
  selected: DirectionKey | null;
}) {
  const focus = stats.directions.find((direction) => direction.key === selected);
  let offset = 0;
  const slices = stats.directions
    .filter((d) => d.count > 0)
    .map((d) => {
      const length = (d.count / stats.total) * 100;
      const slice = { ...d, length, offset };
      offset += length;
      return slice;
    });
  return (
    <figure className="distribution-community">
      <figcaption>{label}</figcaption>
      <div className="distribution-ring">
        <svg
          viewBox="0 0 160 160"
          role="img"
          focusable="false"
          aria-label={`${label}：${stats.total} 个 PR。${slices.map((d) => `${d.label} ${d.count} 个，占 ${percent(d.share)}`).join("；")}`}
        >
          <circle
            cx="80"
            cy="80"
            r="58"
            fill="none"
            stroke="var(--bg-muted)"
            strokeWidth="19"
          />
          {slices.map((d) => (
            <path
              key={d.key}
              d={donutArc(80, 80, 58, d.offset, d.length)}
              fill="none"
              stroke={d.color}
              strokeWidth={selected === d.key ? 23 : 19}
              className="distribution-slice"
              opacity={selected && selected !== d.key ? 0.25 : 1}
              data-direction={d.key}
            >
              <title>
                {`${label} · ${d.label}：${d.count} 个（${percent(d.share)}）`}
              </title>
            </path>
          ))}
        </svg>
        <div className="distribution-ring-label" role="status">
          <strong>{focus ? percent(focus.share) : stats.total}</strong>
          <span>{focus ? `${focus.count} / ${stats.total} 个 PR` : "累计 PR"}</span>
        </div>
      </div>
      {!stats.total && (
        <p className="distribution-empty">当前范围无可统计 PR</p>
      )}
    </figure>
  );
}

export default function DirectionDistribution({
  entries,
}: {
  entries: FlowObservation[];
}) {
  const [query, setQuery] = useSearchParams();
  const [selectedDirection, setSelectedDirection] = useState<DirectionKey | null>(null);
  const evidenceId = useId();
  const source = query.get("source") ?? "";
  const compare = query.get("distribution") === "compare" && !source;
  const stats = directionDistribution(entries);
  const communities = communitySources.map((community) => ({
    ...community,
    stats: directionDistribution(
      entries.filter((entry) => entry.workId.split("#")[0] === community.key),
    ),
  }));
  const groups = compare
    ? communities
    : [
        {
          key: "overall",
          label:
            communitySources.find((community) => community.key === source)
              ?.label ?? "全部来源",
          stats,
        },
      ];
  const selected = stats.directions.find((direction) => direction.key === selectedDirection);
  const directions = stats.directions.filter((d) => d.count > 0 || d.key === selectedDirection);
  const detail = useFlowEvidence(selected && entries.filter((entry) => prDirection(entry) === selectedDirection));

  function toggleDirection(direction: DirectionKey) {
    setSelectedDirection((current) => current === direction ? null : direction);
  }

  function changeMode(comparing: boolean) {
    const next = new URLSearchParams(query);
    if (comparing) {
      next.set("distribution", "compare");
      next.delete("source");
    } else next.delete("distribution");
    setQuery(next, { replace: true });
  }
  return (
    <section
      className="direction-distribution"
      aria-labelledby="direction-distribution-title"
    >
      <div className="distribution-heading">
        <div>
          <h2 id="direction-distribution-title">累计 PR 方向占比</h2>
          <p>
            {compare
              ? "两个社区分别计算占比，共用分类与颜色。"
              : "按当前来源与日期范围查看占比。"}
            点击右侧图例，查看该方向的 PR。
          </p>
        </div>
        <div
          className="distribution-toggle"
          role="group"
          aria-label="分布显示方式"
        >
          <button
            type="button"
            aria-pressed={!compare}
            onClick={() => changeMode(false)}
          >
            整体
          </button>
          <button
            type="button"
            aria-pressed={compare}
            onClick={() => changeMode(true)}
          >
            社区对比
          </button>
        </div>
      </div>
      <div className={"distribution-layout" + (compare ? " comparing" : "")}>
        <div className="distribution-rings">
          {groups.map((group) => (
            <Ring key={group.key} stats={group.stats} label={group.label}
              selected={selectedDirection} />
          ))}
        </div>
        {directions.length ? (
          <table className="distribution-table">
            <caption className="distribution-sr-only">
              各一级方向的累计 PR 数量与占比
            </caption>
            <thead>
              <tr>
                <th scope="col">一级方向</th>
                {groups.map((group) => (
                  <th key={group.key} scope="col">
                    {group.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {directions.map((direction) => (
                <tr key={direction.key} className={selectedDirection === direction.key ? "is-selected" : undefined}>
                  <th scope="row">
                    <button type="button" className="distribution-direction"
                      aria-pressed={selectedDirection === direction.key}
                      aria-controls={evidenceId}
                      onClick={() => toggleDirection(direction.key)}>
                      <i style={{ background: direction.color }} aria-hidden />
                      {direction.label}
                    </button>
                  </th>
                  {groups.map((group) => {
                    const row = group.stats.directions.find(
                      (d) => d.key === direction.key,
                    )!;
                    return (
                      <td key={group.key}>
                        <b>{percent(row.share)}</b>
                        <small>{row.count} 个 PR</small>
                        <span className="distribution-inline-bar" aria-hidden="true">
                          <i
                            style={{
                              width: `${Math.min(100, Math.max(0, row.share ?? 0))}%`,
                              background: direction.color,
                            }}
                          />
                        </span>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="distribution-empty" role="status">
            所选范围没有可统计的方向数据。
          </p>
        )}
      </div>
      <p className="distribution-note">
        {compare
          ? "两个图使用相同日期范围，各以本社区的 PR 总数为分母。"
          : "与每日趋势和推理流程共用筛选，同一 PR 按仓库与编号去重。"}
      </p>
      <div id={evidenceId} hidden={!selected}>
        {selected && (
          <section className="distribution-evidence" aria-labelledby={evidenceId + "-title"}>
            <h3 id={evidenceId + "-title"}>{selected.label} · {selected.count} 个 PR</h3>
            {detail.error ? <p role="alert">无法读取 PR 明细。请刷新日报页面。</p>
              : detail.pending ? <p role="status">正在读取 PR 明细…</p> : <PRList
              key={JSON.stringify([selectedDirection, source, query.get("from"), query.get("to")])}
              items={detail.items}
              searchLabel="搜索所选方向 PR"
              emptyMessage="当前日期与来源范围内，这个方向没有收录 PR。"
            />}
          </section>
        )}
      </div>
    </section>
  );
}
