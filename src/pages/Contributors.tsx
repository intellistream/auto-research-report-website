import { Github } from "lucide-react";
import { useState } from "react";
import { BackLink, ExternalLink } from "../shell/Controls";
import "./contributors.css";

// Public GitHub profiles and this repository's README / contribution history.
// Keep these local so the page does not depend on GitHub API availability.
const contributors = [
  {
    name: "Changwu Li", username: "Li-changwu", avatarId: 215941469,
    introduction: "社区研报网站负责人，参与交互与可视化优化、技术专题建设及日报发布维护。",
  },
  {
    name: "曹哲", username: "xmdhb", avatarId: 276146974,
    introduction: "参与日报展示、章首导语与前端功能的开发维护。",
  },
  {
    name: "ruicheng", username: "KimmoZAG", avatarId: 95903923,
    introduction: "参与网站初始搭建、Word 日报展示、推理流程图及 PR 搜索等功能开发。",
    bio: "Time waits for no one!",
  },
] as const;

function Avatar({ person }: { person: typeof contributors[number] }) {
  const [failed, setFailed] = useState(false);
  return failed ? <span className="contributor-avatar" aria-hidden>{person.name[0]}</span>
    : <img className="contributor-avatar" src={`https://avatars.githubusercontent.com/u/${person.avatarId}?s=160&v=4`}
        alt="" width={56} height={56} decoding="async" onError={() => setFailed(true)} />;
}

export default function Contributors() {
  return <section className="contributors-page" aria-labelledby="contributors-title">
    <BackLink to="/">返回优化总览</BackLink>
    <header className="contributors-heading">
      <h1 id="contributors-title">贡献者</h1>
    </header>
    <ul className="contributors-grid">
      {contributors.map(person => <li key={person.username}>
        <article className="contributor-card" aria-labelledby={`contributor-${person.username}`}>
          <Avatar person={person} />
          <header className="contributor-identity"><h2 id={`contributor-${person.username}`}>{person.name}</h2><span>@{person.username}</span></header>
          <div className="contributor-details">
            <p className="contributor-introduction">{person.introduction}</p>
            {"bio" in person && <p className="contributor-bio" lang="en">{person.bio}</p>}
          </div>
          <ExternalLink className="contributor-homepage" href={`https://github.com/${person.username}`}>
            <Github size={17} aria-hidden /><span className="sr-only">{person.name} 的</span> GitHub 主页
          </ExternalLink>
        </article>
      </li>)}
    </ul>
  </section>;
}
