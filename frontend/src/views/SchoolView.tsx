import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, CalendarClock, ChevronDown, ChevronRight, ExternalLink, FileText, GraduationCap, ListChecks, PartyPopper, RefreshCw, Sparkles } from 'lucide-react';
import { fetchFolCourse, fetchFolSummary, fetchFolTopicContent } from '../lib/api';
import { fetchStaticFolCourse, fetchStaticFolSummary, fetchStaticFolTopicContent, type FolCredentials } from '../lib/folClient';
import { isStaticMode } from '../lib/staticConfig';
import { useVault, vault } from '../lib/vault';
import type { FolAnnouncement, FolCourseDetail, FolCourseSummary, FolModuleItem, FolSummary, FolTopicContent, FolTopicItem, FolUpcomingItem } from '../lib/types';
import '../styles/views.css';

export interface SchoolViewProps {
  onOpenSetup: () => void;
  onOpenVault: () => void;
  onAskAbout: (prompt: string, contextLabel: string) => void;
  onToast: (msg: string, tone?: 'info' | 'error') => void;
}

const hour = 60 * 60 * 1000;
const dateFormat = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
const timeFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const completed = new Set(['submitted', 'graded', 'completed', 'closed']);

function dueLabel(date: string) {
  const stamp = Date.parse(date);
  return Number.isFinite(stamp) ? `${dateFormat.format(stamp)} · ${timeFormat.format(stamp)}` : 'Due date unavailable';
}

function relative(milliseconds: number) {
  const minutes = Math.floor(Math.abs(milliseconds) / 60_000);
  if (!minutes) return '<1m';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d${hours % 24 ? ` ${hours % 24}h` : ''}`;
}

function dayGroup(due: string, now: number) {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const tomorrow = new Date(today);
  tomorrow.setDate(today.getDate() + 1);
  const dayAfter = new Date(today);
  dayAfter.setDate(today.getDate() + 2);
  const weekEnd = new Date(today);
  weekEnd.setDate(today.getDate() + (7 - (today.getDay() + 6) % 7));
  const stamp = Date.parse(due);
  if (stamp < today.getTime()) return 'Overdue';
  if (stamp < tomorrow.getTime()) return 'Today';
  if (stamp < dayAfter.getTime()) return 'Tomorrow';
  return stamp < weekEnd.getTime() ? 'This week' : 'Later';
}

function urgency(milliseconds: number) {
  return milliseconds < 0 ? 'error' : milliseconds < 24 * hour ? 'warn' : undefined;
}

function folLink(courseId: string) {
  const course = /^\d+$/.test(courseId) ? `/${courseId}` : '';
  return `https://www.fanshaweonline.ca/d2l/home${course}`;
}

function safeLink(url?: string | null) {
  try {
    const parsed = new URL(url ?? '');
    return ['https:', 'http:'].includes(parsed.protocol) ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

function AskButton({ onClick, subject, compact = false }: { onClick: () => void; subject: string; compact?: boolean }) {
  return <button type="button" className={compact ? 'gxv-icon-button gxv-ask-icon' : 'gxv-ask'}
    aria-label={`Ask GXBrain about ${subject}`} onClick={onClick}><Sparkles size={compact ? 18 : 16} />{!compact && <span>Ask GXBrain</span>}</button>;
}

function Announcement({ item, onAsk }: { item: FolAnnouncement; onAsk: () => void }) {
  const [expanded, setExpanded] = useState(false);
  const stamp = Date.parse(item.published_at);
  return (
    <article className="gxv-news gxv-list-row">
      <button className="gxv-news-toggle" aria-expanded={expanded} onClick={() => setExpanded(open => !open)}>
        <span className="gxv-row-line">
          {!item.is_read && !expanded && <span className="gxv-dot" data-tone="ok" aria-label="Unread" />}
          <span className="gxv-code">{item.course_code}</span>
          <span className="gxv-spacer" />
          {Number.isFinite(stamp) && <time dateTime={item.published_at} className="gxv-caption">{dateFormat.format(stamp)}</time>}
          <ChevronDown size={16} />
        </span>
        <strong>{item.title}</strong>
      </button>
      {item.body && <p className={expanded ? 'gxv-reader-copy' : 'gxv-clamp-two'}>{item.body}</p>}
      {expanded && item.author && <p className="gxv-caption">{item.author}</p>}
      <AskButton subject={item.title} onClick={onAsk} />
    </article>
  );
}

function ModuleList({ modules, openTopic, ask }: {
  modules: FolModuleItem[];
  openTopic: (topic: FolTopicItem) => void;
  ask: (subject: string, topicId?: string) => void;
}) {
  return modules.map(module => (
    <details className="gxv-module" key={module.id}>
      <summary>{module.title}<ChevronDown size={16} /></summary>
      <div className="gxv-module-body">
        <AskButton subject={module.title} onClick={() => ask(module.title)} />
        {module.topics.map(topic => <div className="gxv-detail-row" key={topic.id}>
          <button className="gxv-row-link" onClick={() => openTopic(topic)}>
            <span>{topic.title}<small>{topic.is_completed ? 'Completed' : topic.type}</small></span><ChevronRight size={18} />
          </button>
          <AskButton compact subject={topic.title} onClick={() => ask(topic.title, topic.id)} />
        </div>)}
        <ModuleList modules={module.modules} openTopic={openTopic} ask={ask} />
      </div>
    </details>
  ));
}

export function SchoolView(props: SchoolViewProps) {
  const { phase } = useVault();
  if (!isStaticMode()) return <ConnectedSchool {...props} />;

  const { folUrl, folToken } = vault.getCredentials();
  if (phase === 'unlocked' && folUrl && folToken) {
    return <ConnectedSchool {...props} fol={{ folUrl, folToken }} />;
  }

  return <div className="gxv gxv-school">
    <section className="gxv-card gxv-stack">
      <GraduationCap size={24} aria-hidden="true" />
      {phase === 'unlocked' ? <>
        <h2>Connect FanshaweOnline</h2>
        <p className="gxv-muted">Paste your FOL server URL and pairing token in Memory → Status to see courses and deadlines.</p>
        <button className="gxv-button gxv-primary" onClick={props.onOpenSetup}>Open Status</button>
      </> : phase === 'checking' ? <p role="status">Checking vault…</p> : <>
        <h2>{phase === 'uninitialized' ? 'Set up your vault' : 'Unlock your vault'}</h2>
        <p className="gxv-muted">Your FanshaweOnline connection is stored in the encrypted vault.</p>
        <button className="gxv-button gxv-primary" onClick={props.onOpenVault}>
          {phase === 'uninitialized' ? 'Set up vault' : 'Open vault'}
        </button>
      </>}
    </section>
  </div>;
}

function ConnectedSchool({ onAskAbout, onToast, fol }: SchoolViewProps & { fol?: FolCredentials }) {
  const [summary, setSummary] = useState<FolSummary>();
  const [loading, setLoading] = useState(false);
  const [offline, setOffline] = useState(false);
  const [refreshed, setRefreshed] = useState(false);
  const [now, setNow] = useState(Date.now);
  const [course, setCourse] = useState<FolCourseSummary>();
  const [detail, setDetail] = useState<FolCourseDetail>();
  const [topic, setTopic] = useState<FolTopicItem>();
  const [content, setContent] = useState<FolTopicContent>();
  const [detailError, setDetailError] = useState('');
  const [deadline, setDeadline] = useState<FolUpcomingItem>();
  const [deadlineDetail, setDeadlineDetail] = useState<FolCourseDetail>();
  const [showDeadlineDescription, setShowDeadlineDescription] = useState(false);
  const [allNews, setAllNews] = useState(false);
  const summaryRequest = useRef(0);
  const navRequest = useRef(0);
  const deadlineRequest = useRef(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const courseOpener = useRef<string | undefined>(undefined);
  const touchStart = useRef<number | undefined>(undefined);
  const edgeSwipe = useRef<{ x: number; y: number } | undefined>(undefined);
  const sheetSwipe = useRef<{ x: number; y: number; at: number } | undefined>(undefined);
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const toast = useRef(onToast);
  toast.current = onToast;

  async function refresh(showFeedback = false) {
    const request = ++summaryRequest.current;
    setLoading(true);
    setRefreshed(false);
    clearTimeout(refreshTimer.current);
    try {
      const data = await (fol ? fetchStaticFolSummary(fol, showFeedback) : fetchFolSummary());
      if (request !== summaryRequest.current) return;
      setSummary(data);
      setOffline(false);
      setNow(Date.now());
      if (showFeedback && data.available) {
        setRefreshed(true);
        refreshTimer.current = setTimeout(() => setRefreshed(false), 600);
      }
    } catch {
      if (request !== summaryRequest.current) return;
      setOffline(true);
      if (showFeedback) toast.current("Couldn't refresh School", 'error');
    } finally {
      if (request === summaryRequest.current) setLoading(false);
    }
  }

  useEffect(() => {
    setSummary(undefined);
    setCourse(undefined);
    setDetail(undefined);
    setTopic(undefined);
    setContent(undefined);
    setDeadline(undefined);
    setDeadlineDetail(undefined);
    void refresh();
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => {
      summaryRequest.current++;
      navRequest.current++;
      deadlineRequest.current++;
      clearInterval(timer);
      clearTimeout(refreshTimer.current);
    };
  }, [fol?.folUrl, fol?.folToken]);

  useEffect(() => {
    if (course) backButton.current?.focus();
    else if (courseOpener.current) document.getElementById(courseOpener.current)?.focus();
  }, [course, topic]);

  useEffect(() => {
    if (deadline && !dialog.current?.open) dialog.current?.showModal();
  }, [deadline]);

  async function openCourse(next: FolCourseSummary) {
    const request = ++navRequest.current;
    setCourse(next);
    setDetail(undefined);
    setTopic(undefined);
    setDetailError('');
    try {
      const data = await (fol ? fetchStaticFolCourse(fol, next.id) : fetchFolCourse(next.id));
      if (request === navRequest.current) setDetail(data);
    } catch (error) {
      if (request === navRequest.current) setDetailError(error instanceof Error ? error.message : 'Course unavailable');
    }
  }

  async function openTopic(next: FolTopicItem) {
    if (!course) return;
    const request = ++navRequest.current;
    setTopic(next);
    setContent(undefined);
    setDetailError('');
    try {
      const data = await (fol ? fetchStaticFolTopicContent(fol, course.id, next.id) : fetchFolTopicContent(course.id, next.id));
      if (request === navRequest.current) setContent(data);
    } catch (error) {
      if (request === navRequest.current) setDetailError(error instanceof Error ? error.message : 'Topic unavailable');
    }
  }

  function back() {
    navRequest.current++;
    setDetailError('');
    if (topic) setTopic(undefined);
    else {
      setCourse(undefined);
      setDetail(undefined);
    }
  }

  async function openDeadline(item: FolUpcomingItem) {
    const request = ++deadlineRequest.current;
    setDeadline(item);
    setDeadlineDetail(undefined);
    setShowDeadlineDescription(false);
    try {
      const data = await (fol ? fetchStaticFolCourse(fol, item.course_id) : fetchFolCourse(item.course_id));
      if (request === deadlineRequest.current) setDeadlineDetail(data);
    } catch {
      // The deadline already has enough information to stay usable.
    }
  }

  function askDeadline(item: FolUpcomingItem) {
    onAskAbout(`Help me plan ${item.title} for ${item.course_code} (due ${dueLabel(item.due_date)}).`, item.title);
  }

  function askNews(item: FolAnnouncement) {
    onAskAbout(`Summarize the FOL announcement “${item.title}” for ${item.course_code} and tell me if I need to act.`, item.title);
  }

  if (course) {
    const askCourseItem = (subject: string, topicId?: string) => {
      const target = topicId ? `“${subject}” (FOL topic ID ${topicId})` : `“${subject}”`;
      onAskAbout(`Help me understand ${target} for ${course.code || course.name}.`, subject);
    };

    const title = content?.title || topic?.title || course.name;
    const topicLink = safeLink(content?.url || topic?.url);
    return (
      <div className="gxv gxv-school gxv-push"
        onTouchStart={event => {
          const point = event.touches[0];
          edgeSwipe.current = event.touches.length === 1 && point.clientX < 20
            ? { x: point.clientX, y: point.clientY } : undefined;
        }}
        onTouchEnd={event => {
          const start = edgeSwipe.current;
          edgeSwipe.current = undefined;
          if (!start) return;
          const point = event.changedTouches[0];
          const dx = point.clientX - start.x;
          if (dx > 72 && dx > Math.abs(point.clientY - start.y)) back();
        }}
        onTouchCancel={() => { edgeSwipe.current = undefined; }}>
        <div className="gxv-detail-header">
          <button ref={backButton} className="gxv-button" onClick={back}><ArrowLeft size={18} /> Back</button>
          <span className="gxv-code">{course.code}</span>
        </div>
        <h2 className="gxv-title">{title}</h2>
        {detailError ? <div className="gxv-card" role="alert">
          <p>{detailError}</p>
          <button className="gxv-button" onClick={() => topic ? openTopic(topic) : openCourse(course)}><RefreshCw size={16} /> Retry</button>
        </div> : topic ? content ? <article className="gxv-card gxv-stack">
          {content.kind && <p className="gxv-caption">{content.kind}</p>}
          <p className="gxv-reader-copy">{content.text || 'FOL did not return readable text for this topic.'}</p>
          {topicLink && <a className="gxv-button" href={topicLink} target="_blank" rel="noreferrer">Open source <ExternalLink size={16} /></a>}
          <button className="gxv-button gxv-primary" onClick={() => askCourseItem(title, topic.id)}><Sparkles size={16} /> Ask GXBrain about this</button>
        </article> : <div className="gxv-card gxv-skeleton" role="status">Loading topic…</div>
          : detail ? <>
            <AskButton subject={course.name} onClick={() => onAskAbout(`Give me an overview of ${course.code || course.name} in FOL.`, course.name)} />
            <section>
              <h3>Modules &amp; topics</h3>
              <div className="gxv-card gxv-list">
                {detail.modules.length ? <ModuleList modules={detail.modules} openTopic={openTopic} ask={askCourseItem} />
                  : <p className="gxv-list-row gxv-muted">No modules available.</p>}
              </div>
            </section>
            <section>
              <h3>Assignments</h3>
              <div className="gxv-card gxv-list">
                {detail.assignments.length ? detail.assignments.map(item => <div className="gxv-list-row gxv-detail-row" key={item.id}>
                  <div className="gxv-spacer">
                    <strong>{item.name}</strong>
                    <p className="gxv-caption">{[item.status, item.due_date && dueLabel(item.due_date),
                      item.score != null && `${item.score}${item.out_of != null ? ` / ${item.out_of}` : ''}`,
                      item.weight_percent != null && `${item.weight_percent}% weight`].filter(Boolean).join(' · ')}</p>
                    {item.instructions && <details className="gxv-inline-details"><summary>Instructions</summary><p className="gxv-reader-copy">{item.instructions}</p></details>}
                    {item.feedback && <details className="gxv-inline-details"><summary>Feedback</summary><p className="gxv-reader-copy">{item.feedback}</p></details>}
                  </div>
                  <AskButton compact subject={item.name} onClick={() => askCourseItem(item.name)} />
                </div>) : <p className="gxv-list-row gxv-muted">No assignments available.</p>}
              </div>
            </section>
            <section>
              <h3>Quizzes</h3>
              <div className="gxv-card gxv-list">
                {detail.quizzes.length ? detail.quizzes.map(item => <div className="gxv-list-row gxv-detail-row" key={item.id}>
                  <div className="gxv-spacer">
                    <strong>{item.name}</strong>
                    <p className="gxv-caption">{[item.status, item.due_date && dueLabel(item.due_date),
                      item.best_score != null && `${item.best_score}${item.out_of != null ? ` / ${item.out_of}` : ''}`,
                      item.time_limit_minutes != null && `${item.time_limit_minutes} min`].filter(Boolean).join(' · ')}</p>
                  </div>
                  <AskButton compact subject={item.name} onClick={() => askCourseItem(item.name)} />
                </div>) : <p className="gxv-list-row gxv-muted">No quizzes available.</p>}
              </div>
            </section>
            <section>
              <h3>Grades</h3>
              <div className="gxv-card gxv-list">
                {detail.grades.length ? detail.grades.map(item => <div className="gxv-list-row gxv-detail-row" key={item.id}>
                  <div className="gxv-spacer"><strong>{item.name}</strong><p className="gxv-caption">{[item.category, item.displayed_grade || (item.percentage != null ? `${item.percentage}%` : '—')].filter(Boolean).join(' · ')}</p></div>
                  <AskButton compact subject={item.name} onClick={() => askCourseItem(item.name)} />
                </div>) : <p className="gxv-list-row gxv-muted">No grades available.</p>}
              </div>
            </section>
            {detail.announcements.length > 0 && <section>
              <h3>News</h3>
              <div className="gxv-card gxv-list">
                {detail.announcements.map(item => <Announcement key={item.id} item={item} onAsk={() => askNews(item)} />)}
              </div>
            </section>}
          </> : <div className="gxv-card gxv-skeleton" role="status">Loading course…</div>}
      </div>
    );
  }

  const upcoming = (summary?.upcoming ?? []).filter(item =>
    !completed.has(item.status?.trim().toLowerCase()) && Number.isFinite(Date.parse(item.due_date))
  ).sort((a, b) => Date.parse(a.due_date) - Date.parse(b.due_date));
  const next = upcoming[0];
  const nextDue = next ? Date.parse(next.due_date) - now : 0;
  const groups = ['Overdue', 'Today', 'Tomorrow', 'This week', 'Later'];
  const syncTime = Date.parse(summary?.last_sync_at ?? '');
  const age = Number.isFinite(syncTime) ? Math.max(0, now - syncTime) : undefined;
  const assignment = deadline?.kind === 'assignment' ? deadlineDetail?.assignments.find(item => item.id === deadline.id) : undefined;
  function deadlineLink(item: FolUpcomingItem) {
    const source = summary?.courses.find(entry => entry.id === item.course_id);
    const url = source && 'fol_url' in source && typeof source.fol_url === 'string' ? safeLink(source.fol_url) : undefined;
    return url ?? folLink(item.course_id);
  }

  return (
    <div className="gxv gxv-school"
      onTouchStart={event => {
        const scroll = event.currentTarget.closest('.view, .view-scroll, main');
        touchStart.current = event.touches.length === 1 && (scroll?.scrollTop ?? window.scrollY) <= 0
          ? event.touches[0].clientY : undefined;
      }}
      onTouchEnd={event => {
        if (touchStart.current !== undefined && event.changedTouches[0].clientY - touchStart.current > 72 && !loading) void refresh(true);
        touchStart.current = undefined;
      }} onTouchCancel={() => { touchStart.current = undefined; }}>
      <p className="gxv-caption gxv-sync" data-tone={age !== undefined && age > 6 * hour ? 'warn' : undefined}
        data-refreshed={refreshed} role="status">
        {loading ? 'Checking sync…' : age === undefined ? 'Sync time unavailable'
          : age < 60_000 ? 'Synced just now' : `${age > 6 * hour ? 'Last synced' : 'Synced'} ${relative(age)} ago`}
      </p>
      {offline && <div className="gxv-card gxv-warning" role="status">Couldn’t reach FanshaweOnline. {summary?.available ? 'Showing the last loaded results.' : 'Tap refresh to try again.'}</div>}
      {!summary && !offline && <div role="status" aria-label="Loading School" className="gxv-stack">
        <div className="gxv-card gxv-hero gxv-skeleton gxv-school-skeleton" />
        <div className="gxv-card gxv-skeleton gxv-row-skeleton" />
        <div className="gxv-course-grid"><div className="gxv-card gxv-skeleton gxv-row-skeleton" /><div className="gxv-card gxv-skeleton gxv-row-skeleton" /></div>
      </div>}
      {summary && !summary.available && <div className="gxv-card gxv-warning gxv-stack" role="status">
        <p>{fol ? 'FanshaweOnline data is unavailable. Sync your FOL companion, then retry.' : 'FanshaweOnline data is unavailable. Re-sync on GX10, then retry.'}</p>
        <button className="gxv-button" onClick={() => refresh(true)} disabled={loading}>Retry</button>
      </div>}
      {summary?.available && <>
        {next && <section className="gxv-card gxv-hero gxv-next">
          <p className="gxv-caption">Next up</p>
          <div className="gxv-inline gxv-caption"><span className="gxv-code">{next.course_code}</span> · {next.kind === 'quiz' ? 'Quiz' : 'Assignment'}</div>
          <h2 className="gxv-title gxv-clamp-two">{next.title}</h2>
          <div className="gxv-countdown-row">
            <p className="gxv-countdown" data-tone={urgency(nextDue)}>{nextDue < 0 ? 'Overdue' : `Due in ${relative(nextDue)}`}</p>
            <time className="gxv-caption" dateTime={next.due_date}>{dueLabel(next.due_date)}</time>
          </div>
          <div className="gxv-section-head gxv-action-row">
            <AskButton subject={next.title} onClick={() => askDeadline(next)} />
            <a className="gxv-ask gxv-fol-link" href={deadlineLink(next)} target="_blank" rel="noreferrer">Open in FOL <ExternalLink size={15} /></a>
          </div>
        </section>}
        <section>
          <h2>Upcoming</h2>
          {upcoming.length ? <div className="gxv-card gxv-list gxv-upcoming">
            {groups.map(group => {
              const rows = upcoming.filter(item => dayGroup(item.due_date, now) === group);
              return rows.length > 0 && <div key={group}>
                <h3 className="gxv-day">{group}</h3>
                {rows.map(item => {
                  const due = Date.parse(item.due_date) - now;
                  const Icon = item.kind === 'quiz' ? ListChecks : FileText;
                  return <div className="gxv-upcoming-row gxv-list-row" key={`${item.course_id}-${item.kind}-${item.id}`}>
                    <button className="gxv-row-link" onClick={() => openDeadline(item)}>
                      <span className="gxv-row-icon"><Icon size={18} /></span>
                      <span className="gxv-spacer"><strong className="gxv-ellipsis">{item.title}</strong>
                        <small className="gxv-ellipsis">{item.course_code} · {timeFormat.format(Date.parse(item.due_date))}</small></span>
                      <span className="gxv-badge" data-tone={urgency(due)}>{due < 0 ? 'Overdue' : relative(due)}</span>
                    </button>
                    <AskButton compact subject={item.title} onClick={() => askDeadline(item)} />
                  </div>;
                })}
              </div>;
            })}
          </div> : <div className="gxv-empty"><span className="gxv-empty-icon"><PartyPopper /></span><h3>Nothing due this week.</h3></div>}
        </section>
        <section>
          <h2>Courses</h2>
          {summary.courses.length ? <div className="gxv-course-grid">
            {summary.courses.map(item => {
              const grade = summary.grades_summary?.find(row => row.course_id === item.id);
              const percent = item.final_grade_percent ?? grade?.grade_percent;
              const display = item.final_grade_display ?? grade?.grade_display;
              const progress = item.total_topics ? 100 * (item.completed_topics ?? 0) / item.total_topics : percent;
              const cleanTitle = item.name.replace(/^[A-Z]\s*-\s*/, '').replace(/\s*\([^)]*\)\s*$/, '').trim() || item.name;
              const shortSubject = ({
                comp1471: 'Computers', math1188: 'Math', laws1038: 'Laws',
                elec1130: 'Electricity', skls1021: 'Applied Project',
                careerservices: 'Career Services', manhomeroom2: 'Homeroom',
              } as Record<string, string>)[item.code.toLowerCase().replace(/[^a-z0-9]/g, '')] || cleanTitle;
              return <button key={item.id} id={`gxv-course-${item.id}`} className="gxv-card gxv-course" onClick={event => {
                courseOpener.current = event.currentTarget.id;
                void openCourse(item);
              }}>
                <span className="gxv-course-top">
                  <span className="gxv-code">{item.code}</span>
                  {item.total_topics ? <span className="gxv-caption gxv-mono">{item.completed_topics ?? 0}/{item.total_topics}</span> : null}
                </span>
                <strong className="gxv-clamp-two">{shortSubject}</strong>
                <span className="gxv-course-grade">{percent != null ? `${percent}%` : display || '—'}
                  {display && percent != null && display.trim() !== `${percent}%` && <small className="gxv-badge">{display}</small>}
                </span>
                {progress != null && <progress aria-label={item.total_topics ? 'Topics completed' : 'Course grade'} value={Math.min(100, Math.max(0, progress))} max={100} />}
              </button>;
            })}
          </div> : <div className="gxv-empty"><span className="gxv-empty-icon"><GraduationCap /></span><h3>No courses yet</h3></div>}
        </section>
        <section>
          <div className="gxv-section-head"><h2>News</h2>
            {summary.announcements.length > 3 && <button className="gxv-button" aria-expanded={allNews} onClick={() => setAllNews(value => !value)}>{allNews ? 'Show recent' : 'See all'}</button>}
          </div>
          {summary.announcements.length ? <div className="gxv-card gxv-list">
            {summary.announcements.slice(0, allNews ? undefined : 3).map(item => <Announcement key={`${item.course_id}-${item.id}`} item={item} onAsk={() => askNews(item)} />)}
          </div> : <p className="gxv-muted">No announcements yet.</p>}
        </section>
      </>}
      <dialog className="gxv-sheet" ref={dialog} aria-labelledby="gxv-deadline-title"
        onClick={event => { if (event.target === event.currentTarget) dialog.current?.close(); }}
        onTouchStart={event => {
          event.stopPropagation();
          const point = event.touches[0];
          sheetSwipe.current = event.touches.length === 1 && event.currentTarget.scrollTop <= 0
            ? { x: point.clientX, y: point.clientY, at: event.timeStamp } : undefined;
        }}
        onTouchEnd={event => {
          event.stopPropagation();
          const start = sheetSwipe.current;
          sheetSwipe.current = undefined;
          if (!start) return;
          const point = event.changedTouches[0];
          const dy = point.clientY - start.y;
          if (dy > Math.max(20, Math.abs(point.clientX - start.x)) &&
            (dy > event.currentTarget.clientHeight * 0.3 || dy / Math.max(1, event.timeStamp - start.at) > 0.5)) {
            event.currentTarget.close();
          }
        }}
        onTouchCancel={() => { sheetSwipe.current = undefined; }}
        onClose={() => { deadlineRequest.current++; setDeadline(undefined); }}>
        {deadline && <article className="gxv-sheet-content gxv-stack">
          <div className="gxv-sheet-grabber" aria-hidden="true" />
          <div className="gxv-section-head">
            <span className="gxv-code">{deadline.course_code}</span>
            <button className="gxv-button" onClick={() => dialog.current?.close()}>Close</button>
          </div>
          <h2 className="gxv-title" id="gxv-deadline-title">{deadline.title}</h2>
          <div className="gxv-inline gxv-muted"><CalendarClock size={18} />{dueLabel(deadline.due_date)} · {Date.parse(deadline.due_date) < now ? 'Overdue' : `Due in ${relative(Date.parse(deadline.due_date) - now)}`}</div>
          <p className="gxv-caption">{deadline.course_name} · {deadline.kind === 'quiz' ? 'Quiz' : 'Assignment'}</p>
          {assignment?.instructions && <div>
            <p className={showDeadlineDescription ? 'gxv-reader-copy' : 'gxv-reader-copy gxv-clamp-eight'}>{assignment.instructions}</p>
            {assignment.instructions.length > 320 && <button className="gxv-button" aria-expanded={showDeadlineDescription} onClick={() => setShowDeadlineDescription(value => !value)}>{showDeadlineDescription ? 'Show less' : 'Show more'}</button>}
          </div>}
          <button className="gxv-button gxv-primary" onClick={() => { dialog.current?.close(); askDeadline(deadline); }}><Sparkles size={16} /> Ask GXBrain about this</button>
          <a className="gxv-button" href={deadlineLink(deadline)} target="_blank" rel="noreferrer">Open in FOL <ExternalLink size={16} /></a>
        </article>}
      </dialog>
    </div>
  );
}
