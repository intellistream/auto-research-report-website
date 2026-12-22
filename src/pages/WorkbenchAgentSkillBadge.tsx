import { AGENT_SKILL_LABELS, normalizeRequestedSkill } from "./workbench-agent-skills";

export function AgentSkillBadge({ skill }: { skill: unknown }) {
  const name = normalizeRequestedSkill(skill);
  return name ? <span className="wb-agent-message-skill" data-kind="skill" data-skill={name} aria-label={`技能：${AGENT_SKILL_LABELS[name]}`}>@{AGENT_SKILL_LABELS[name]}</span> : null;
}
