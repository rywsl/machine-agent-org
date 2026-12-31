import { useMemo, useState } from "react";
import { useLocale } from "../locale";
import "./development-page.css";

const local = (source: string, ...values: unknown[]) => values.length
  ? source.replace(/\{(\d+)\}/g, (_, index) => String(values[Number(index)] ?? ""))
  : source;

export type DevelopmentWorkItemSummary = {
  id: string;
  type: "epic" | "feature" | "user_story" | "task" | "sub_task";
  title: string;
  status: "suspend" | "todo" | "in_progress" | "review" | "done" | "failed" | "cancelled";
  labels?: string[];
  assignee?: string;
  updatedAt?: string;
};

export type DevelopmentRepositorySummary = {
  id: string;
  name: string;
  provider: "github" | "gitlab";
  purpose: string;
  branch?: string;
  verification: "unverified" | "verified" | "failed" | "reauthorize";
  private?: boolean;
};

export type DevelopmentEnvironmentSummary = {
  kind: "development" | "test" | "production";
  enabled: boolean;
  tag: string;
  status: string;
  revision?: string;
};

export type DevelopmentProfessorSummary = {
  id: string;
  name: string;
  kind: string;
  status: "active" | "paused" | "disabled" | "retired";
  group?: string;
  currentWork?: string;
  hiddenSkills?: number;
};

export type DevelopmentActionSummary = {
  id: string;
  name: string;
  environment: "development" | "test" | "production";
  status: "queued" | "running" | "succeeded" | "failed" | "unknown" | "cancelled";
  updatedAt?: string;
  detail?: string;
};

export type DevelopmentMeetingSummary = {
  id: string;
  topic: string;
  status: "draft" | "active" | "deliberating" | "decision_pending" | "approved" | "rejected" | "archived";
  proposer: string;
  participants: number;
};

export type DevelopmentAuditEvent = {
  id: string;
  label: string;
  detail: string;
  at?: string;
  tone?: "neutral" | "success" | "warning" | "danger";
};
export type DevelopmentSkillSummary = { id: string; name: string; scope: string; status: string; source?: string; version?: string };
export type DevelopmentSubscriptionSummary = { id: string; professorId?: string; groupId?: string; status: string; labels?: string[]; event?: string };

export type DevelopmentPageData = {
  projectName: string;
  projectDescription?: string;
  stage?: string;
  workItems?: DevelopmentWorkItemSummary[];
  repositories?: DevelopmentRepositorySummary[];
  environments?: DevelopmentEnvironmentSummary[];
  professors?: DevelopmentProfessorSummary[];
  actions?: DevelopmentActionSummary[];
  meetings?: DevelopmentMeetingSummary[];
  audit?: DevelopmentAuditEvent[];
  skills?: DevelopmentSkillSummary[];
  subscriptions?: DevelopmentSubscriptionSummary[];
};

export type DevelopmentPageProps = {
  data: DevelopmentPageData;
  readOnly?: boolean;
  onOpenWorkItem?: (item: DevelopmentWorkItemSummary) => void;
  onOpenRepository?: (repository: DevelopmentRepositorySummary) => void;
  onOpenEnvironment?: (environment: DevelopmentEnvironmentSummary) => void;
  onOpenProfessor?: (professor: DevelopmentProfessorSummary) => void;
  onOpenAction?: (action: DevelopmentActionSummary) => void;
  onOpenMeeting?: (meeting: DevelopmentMeetingSummary) => void;
};

type Section = "overview" | "work-items" | "repositories" | "environments" | "professors" | "skills" | "subscriptions" | "actions" | "meetings" | "audit";

const workItemTypeLabel: Record<DevelopmentWorkItemSummary["type"], string> = {
  epic: "Epic",
  feature: "Feature",
  user_story: "User Story",
  task: "Task",
  sub_task: "Sub-task",
};

function statusClass(status: string) {
  return `development-status development-status-${status.replaceAll("_", "-")}`;
}

function StatusBadge({ status }: { status: string }) {
  return <span className={statusClass(status)}>{status.replaceAll("_", " ")}</span>;
}

function EmptyBlock({ children }: { children: string }) {
  return <div className="development-empty" role="status">{children}</div>;
}

function SectionHeader({ title, count, onView }: { title: string; count?: number; onView?: () => void }) {
  return <div className="development-section-header">
    <div><h2>{title}</h2>{count !== undefined && <span className="development-count">{count}</span>}</div>
    {onView && <button type="button" className="development-link-button" onClick={onView}>查看全部</button>}
  </div>;
}

export function DevelopmentPage({
  data,
  readOnly = false,
  onOpenWorkItem,
  onOpenRepository,
  onOpenEnvironment,
  onOpenProfessor,
  onOpenAction,
  onOpenMeeting,
}: DevelopmentPageProps) {
  useLocale();
  const [section, setSection] = useState<Section>("overview");
  const workItems = data.workItems ?? [];
  const repositories = data.repositories ?? [];
  const environments = data.environments ?? [];
  const professors = data.professors ?? [];
  const actions = data.actions ?? [];
  const meetings = data.meetings ?? [];
  const audit = data.audit ?? [];
  const skills = data.skills ?? [];
  const subscriptions = data.subscriptions ?? [];
  const sectionCounts = useMemo(() => ({
    "work-items": workItems.length,
    repositories: repositories.length,
    environments: environments.length,
    professors: professors.length,
    skills: skills.length,
    subscriptions: subscriptions.length,
    actions: actions.length,
    meetings: meetings.length,
    audit: audit.length,
  }), [actions.length, audit.length, environments.length, meetings.length, professors.length, repositories.length, workItems.length]);
  const sectionLabel: Record<Section, string> = {
    overview: "概览",
    "work-items": "工作项",
    repositories: "代码仓库",
    environments: "环境",
    professors: "Professor",
    skills: "Skills",
    subscriptions: "订阅",
    actions: "MAO Action",
    meetings: "专家会议",
    audit: "审计记录",
  };
  const tabs: Section[] = ["overview", "work-items", "repositories", "environments", "professors", "skills", "subscriptions", "actions", "meetings", "audit"];

  const empty = local("暂无记录");
  const renderWorkItems = (limit?: number) => {
    const items = limit ? workItems.slice(0, limit) : workItems;
    if (!items.length) return <EmptyBlock>{local("当前项目还没有工作项")}</EmptyBlock>;
    return <div className="development-work-items" role="list">
      {items.map(item => <button type="button" className="development-work-item" key={item.id} onClick={() => onOpenWorkItem?.(item)} role="listitem">
        <span className="development-work-item-type">{workItemTypeLabel[item.type]}</span>
        <strong>{item.title}</strong>
        <span className="development-work-item-meta"><StatusBadge status={item.status}/>{item.assignee && <span>{item.assignee}</span>}</span>
        {!!item.labels?.length && <span className="development-labels">{item.labels.map(label => <span key={label}>{label}</span>)}</span>}
      </button>)}
    </div>;
  };
  const renderRepositories = (limit?: number) => {
    const items = limit ? repositories.slice(0, limit) : repositories;
    if (!items.length) return <EmptyBlock>{local("当前项目还没有绑定代码仓库")}</EmptyBlock>;
    return <div className="development-repository-grid">{items.map(repository => <button type="button" className="development-repository-card" key={repository.id} onClick={() => onOpenRepository?.(repository)}>
      <span className="development-card-topline"><strong>{repository.name}</strong><StatusBadge status={repository.verification}/></span>
      <span>{repository.provider} · {repository.purpose}</span>
      <small>{repository.branch || local("未设置默认分支")}{repository.private ? ` · ${local("private")}` : ""}</small>
    </button>)}</div>;
  };
  const renderEnvironments = (limit?: number) => {
    const items = limit ? environments.slice(0, limit) : environments;
    if (!items.length) return <EmptyBlock>{local("当前项目还没有声明环境")}</EmptyBlock>;
    return <div className="development-environment-grid">{items.map(environment => <button type="button" className="development-environment-card" key={environment.kind} onClick={() => onOpenEnvironment?.(environment)}>
      <span className="development-environment-kind">{environment.kind}</span><StatusBadge status={environment.enabled ? environment.status : "disabled"}/>
      <strong>{environment.tag}</strong><small>{environment.revision || local("尚未绑定 revision")}</small>
    </button>)}</div>;
  };
  const renderProfessors = (limit?: number) => {
    const items = limit ? professors.slice(0, limit) : professors;
    if (!items.length) return <EmptyBlock>{local("当前项目还没有 Professor 订阅")}</EmptyBlock>;
    return <div className="development-professor-grid">{items.map(professor => <button type="button" className="development-professor-card" key={professor.id} onClick={() => onOpenProfessor?.(professor)}>
      <span className="development-avatar" aria-hidden="true">{professor.name.slice(0, 1).toUpperCase()}</span><span className="development-professor-copy"><strong>{professor.name}</strong><small>{professor.kind}{professor.group ? ` · ${professor.group}` : ""}</small>{professor.currentWork && <small>{professor.currentWork}</small>}</span><StatusBadge status={professor.status}/>
    </button>)}</div>;
  };
  const renderActions = (limit?: number) => {
    const items = limit ? actions.slice(0, limit) : actions;
    if (!items.length) return <EmptyBlock>{local("当前项目还没有 MAO Action 运行记录")}</EmptyBlock>;
    return <div className="development-action-list">{items.map(action => <button type="button" className="development-action-row" key={action.id} onClick={() => onOpenAction?.(action)}><span><strong>{action.name}</strong><small>{action.environment}{action.detail ? ` · ${action.detail}` : ""}</small></span><StatusBadge status={action.status}/></button>)}</div>;
  };
  const renderMeetings = (limit?: number) => {
    const items = limit ? meetings.slice(0, limit) : meetings;
    if (!items.length) return <EmptyBlock>{local("当前项目还没有专家会议")}</EmptyBlock>;
    return <div className="development-meeting-list">{items.map(meeting => <button type="button" className="development-meeting-row" key={meeting.id} onClick={() => onOpenMeeting?.(meeting)}><span><strong>{meeting.topic}</strong><small>{meeting.proposer} · {meeting.participants} {local("位参与者")}</small></span><StatusBadge status={meeting.status}/></button>)}</div>;
  };
  const renderAudit = (limit?: number) => {
    const items = limit ? audit.slice(0, limit) : audit;
    if (!items.length) return <EmptyBlock>{local("暂无审计记录")}</EmptyBlock>;
    return <ol className="development-audit-list">{items.map(event => <li key={event.id} className={`development-audit-item development-audit-${event.tone || "neutral"}`}><span className="development-audit-dot"/><span><strong>{event.label}</strong><small>{event.detail}</small>{event.at && <time>{event.at}</time>}</span></li>)}</ol>;
  };
  const renderSkills = () => skills.length ? <div className="development-skill-grid">{skills.map(skill => <article className="development-skill-card" key={skill.id}><strong>{skill.name}</strong><span>{skill.scope} · {skill.status}</span>{skill.version && <small>{skill.version}</small>}</article>)}</div> : <EmptyBlock>{local("当前项目还没有 Skill")}</EmptyBlock>;
  const renderSubscriptions = () => subscriptions.length ? <div className="development-subscription-list">{subscriptions.map(subscription => <article className="development-subscription-row" key={subscription.id}><strong>{subscription.professorId || subscription.groupId || subscription.id}</strong><StatusBadge status={subscription.status}/><small>{subscription.event || subscription.labels?.join(" · ") || local("项目订阅")}</small></article>)}</div> : <EmptyBlock>{local("当前项目还没有 Professor 订阅")}</EmptyBlock>;

  return <section className="page development-page" aria-label={local("项目开发") } data-read-only={readOnly || undefined}>
    <header className="development-heading">
      <div><p className="development-eyebrow">{local("前端编排 · 项目开发")}</p><h1>{data.projectName || local("未命名项目")}</h1><p>{data.projectDescription || local("从工作项到代码、验证和发布的项目研发视图")}</p></div>
      <div className="development-heading-meta"><StatusBadge status={data.stage || "active"}/>{readOnly && <span className="development-readonly-note">{local("只读")}</span>}</div>
    </header>
    <nav className="development-tabs" role="tablist" aria-label={local("项目开发导航")}>
      {tabs.map(item => <button key={item} type="button" role="tab" aria-selected={section === item} className={section === item ? "active" : ""} onClick={() => setSection(item)}>{sectionLabel[item]}{item !== "overview" && <span>{sectionCounts[item]}</span>}</button>)}
    </nav>
    {section === "overview" && <div className="development-overview">
      <div className="development-stat-grid">{[
        ["工作项", workItems.length, "work-items"], ["仓库", repositories.length, "repositories"], ["Professor", professors.length, "professors"], ["Action", actions.length, "actions"],
      ].map(([label, count, target]) => <button type="button" key={String(target)} className="development-stat-card" onClick={() => setSection(target as Section)}><small>{label}</small><strong>{count}</strong><span>{local("查看详情")}</span></button>)}</div>
      <div className="development-overview-grid">
        <section className="development-panel"><SectionHeader title={local("工作项") } count={workItems.length} onView={() => setSection("work-items")}/>{renderWorkItems(5)}</section>
        <section className="development-panel"><SectionHeader title={local("代码仓库") } count={repositories.length} onView={() => setSection("repositories")}/>{renderRepositories(4)}</section>
        <section className="development-panel"><SectionHeader title={local("环境") } count={environments.length} onView={() => setSection("environments")}/>{renderEnvironments()}</section>
        <section className="development-panel"><SectionHeader title={local("Professor") } count={professors.length} onView={() => setSection("professors")}/>{renderProfessors(4)}</section>
        <section className="development-panel"><SectionHeader title={local("Skills") } count={skills.length} onView={() => setSection("skills")}/>{renderSkills()}</section>
        <section className="development-panel"><SectionHeader title={local("订阅") } count={subscriptions.length} onView={() => setSection("subscriptions")}/>{renderSubscriptions()}</section>
        <section className="development-panel"><SectionHeader title={local("MAO Action") } count={actions.length} onView={() => setSection("actions")}/>{renderActions(4)}</section>
        <section className="development-panel"><SectionHeader title={local("专家会议") } count={meetings.length} onView={() => setSection("meetings")}/>{renderMeetings(4)}</section>
      </div>
      <section className="development-panel"><SectionHeader title={local("最近审计") } count={audit.length} onView={() => setSection("audit")}/>{renderAudit(5)}</section>
    </div>}
    {section === "work-items" && <section className="development-panel development-single-panel"><SectionHeader title={local("工作项") } count={workItems.length}/>{renderWorkItems()}</section>}
    {section === "repositories" && <section className="development-panel development-single-panel"><SectionHeader title={local("代码仓库") } count={repositories.length}/>{renderRepositories()}</section>}
    {section === "environments" && <section className="development-panel development-single-panel"><SectionHeader title={local("环境") } count={environments.length}/>{renderEnvironments()}</section>}
    {section === "professors" && <section className="development-panel development-single-panel"><SectionHeader title={local("Professor") } count={professors.length}/>{renderProfessors()}</section>}
    {section === "skills" && <section className="development-panel development-single-panel"><SectionHeader title={local("Skills") } count={skills.length}/>{renderSkills()}</section>}
    {section === "subscriptions" && <section className="development-panel development-single-panel"><SectionHeader title={local("订阅") } count={subscriptions.length}/>{renderSubscriptions()}</section>}
    {section === "actions" && <section className="development-panel development-single-panel"><SectionHeader title={local("MAO Action") } count={actions.length}/>{renderActions()}</section>}
    {section === "meetings" && <section className="development-panel development-single-panel"><SectionHeader title={local("专家会议") } count={meetings.length}/>{renderMeetings()}</section>}
    {section === "audit" && <section className="development-panel development-single-panel"><SectionHeader title={local("审计记录") } count={audit.length}/>{renderAudit()}</section>}
    {!workItems.length && !repositories.length && !environments.length && !professors.length && !skills.length && !subscriptions.length && !actions.length && !meetings.length && !audit.length && <div className="development-first-run" role="status"><strong>{local("项目开发视图已准备就绪")}</strong><span>{empty} · {local("连接项目数据后，这里会显示工作项、仓库、环境和 Agent 活动")}</span></div>}
  </section>;
}

