import type {
  FolAnnouncement, FolCourseDetail, FolCourseSummary, FolModuleItem, FolSummary, FolTopicContent, FolUpcomingItem,
} from './types';

export type FolCredentials = { folUrl: string; folToken: string };

type Row = Record<string, unknown>;
type CourseModule = { row: Row; topics: Row[]; modules: CourseModule[] };

const COLLECTIONS = {
  assignments: ['assignments', 'assignmentsByCourse', 'assignments_by_course'],
  quizzes: ['quizzes', 'quizzesByCourse', 'quizzes_by_course'],
  grades: ['grades', 'gradeItems', 'grade_items', 'gradesByCourse', 'grades_by_course'],
  announcements: ['announcements', 'announcementsByCourse', 'announcements_by_course'],
  calendarEvents: ['calendarEvents', 'calendar_events', 'events', 'calendarEventsByCourse', 'calendar_events_by_course'],
  discussions: ['discussions', 'discussionTopics', 'discussion_topics', 'discussionsByCourse', 'discussions_by_course'],
} as const;

const FIELDS = {
  courseId: ['course_id'], courseCode: ['course_code'], courseName: ['course_name'], moduleId: ['module_id'],
  dueDate: ['due_date', 'dueAt', 'due_at'], endDate: ['end_date'], startDate: ['start_date'],
  instructionsHtml: ['instructions_html', 'instructions', 'descriptionHtml', 'description_html'],
  descriptionHtml: ['description_html', 'description'], feedbackHtml: ['feedback_html', 'feedback'],
  bodyHtml: ['body_html', 'body', 'message'], weightPercent: ['weight_percent', 'weight'], outOf: ['out_of'],
  timeLimitMinutes: ['time_limit_minutes'], attemptsAllowed: ['attempts_allowed'],
  attemptsCompleted: ['attempts_completed'], bestScore: ['best_score'], itemType: ['item_type'],
  isFinal: ['is_final'], displayedGrade: ['displayed_grade'], pointsNumerator: ['points_numerator'],
  pointsDenominator: ['points_denominator'], commentsHtml: ['comments_html', 'comments'],
  publishedAt: ['published_at', 'postedAt', 'posted_at'], isRead: ['is_read', 'read'], isClosed: ['is_closed'],
  isActive: ['is_active', 'active'], folUrl: ['fol_url'], fileExt: ['file_ext'], isCompleted: ['is_completed'],
  finalGradePercent: ['final_grade_percent'], finalGradeDisplay: ['final_grade_display'],
  completedTopics: ['completed_topics'], totalTopics: ['total_topics'], isPinned: ['is_pinned'],
};

const FRIENDLY_COURSES: Record<string, string> = {
  comp1471: 'Computers', math1188: 'Math', laws1038: 'Laws', elec1130: 'Electricity',
  skls1021: 'Applied Project', careerservices: 'Career Services', manhomeroom2: 'Homeroom',
};
const COURSE_ALIASES: Record<string, string[]> = {
  comp1471: ['computers', 'computer', 'comp', 'programming', 'coding', 'python'],
  math1188: ['math', 'maths', 'mathematics'],
  laws1038: ['laws', 'law', 'ethics', 'ohs', 'safety'],
  elec1130: ['electricity', 'elec', 'dc', 'dc electricity', 'circuits'],
  skls1021: ['applied project', 'project', 'skills', 'skls'],
  careerservices: ['career', 'career services'],
  manhomeroom2: ['homeroom', 'manufacturing'],
};

type Snapshot = {
  courses: Row[];
  modulesByCourse: Map<string, CourseModule[]>;
  lastSync: string | null;
} & Record<keyof typeof COLLECTIONS, Row[]>;

const TTL_MS = 5 * 60_000;
const MAX_TOPIC_TEXT = 60_000;
const MAX_TOPIC_BYTES = 64 * 1024 * 1024;
const cache = new Map<string, { token: string; pending: Promise<Snapshot>; expires: number }>();

export function invalidateFolCache(): void {
  cache.clear();
}

function isRow(value: unknown): value is Row {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function first(row: Row, ...keys: string[]): unknown {
  for (const key of keys) {
    if (row[key] != null) return row[key];
  }
}

function records(value: unknown): Row[] {
  if (Array.isArray(value)) return value.filter(isRow);
  if (!isRow(value)) return [];
  return Object.entries(value).flatMap(([id, row]) => isRow(row) ? [{ id, ...row }] : []);
}

function canonical(row: Row): Row {
  const normalized = { ...row };
  for (const [key, aliases] of Object.entries(FIELDS)) {
    normalized[key] ??= first(row, ...aliases);
  }
  return normalized;
}

const string = (value: unknown): string => typeof value === 'string' ? value : '';
const id = (value: unknown): string => typeof value === 'number' ? String(value) : string(value);
const number = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null;
const date = (value: unknown): string | null => string(value) || null;
const courseIdOf = (row: Row) => id(first(row, 'courseId', 'course_id'));
const title = (row: Row) => htmlToText(id(first(row, 'name', 'title', 'id'))) || 'Untitled';
const compact = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '');

const BLOCK_TAGS = new Set('address article aside blockquote br caption dd div dl dt h1 h2 h3 h4 h5 h6 header hr li main ol p pre section table tr ul'.split(' '));

export function htmlToText(value: unknown): string {
  if (typeof value !== 'string' || !value) return '';
  if (!/[<&]/.test(value)) return value.replace(/\s+/g, ' ').trim();
  const template = document.createElement('template');
  template.innerHTML = value;
  template.content.querySelectorAll('script,style,nav,footer,noscript,svg,form,template,head')
    .forEach(element => element.remove());
  const parts: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      parts.push((node.nodeValue ?? '').replace(/\s+/g, ' '));
      return;
    }
    const tag = node.nodeName.toLowerCase();
    const block = BLOCK_TAGS.has(tag);
    if (block) parts.push('\n');
    if (tag === 'td' || tag === 'th') parts.push(' ');
    node.childNodes.forEach(walk);
    if (block) parts.push('\n');
  };
  template.content.childNodes.forEach(walk);
  return parts.join('').split('\n').map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
}

function moduleTree(value: unknown): CourseModule[] {
  return records(value).map(raw => ({
    row: canonical(raw),
    topics: records(first(raw, 'topics', 'contentTopics', 'content_topics')).map(canonical),
    modules: moduleTree(first(raw, 'modules', 'children', 'submodules')),
  }));
}

function* visitModules(modules: CourseModule[], depth = 0): Generator<{ module: CourseModule; depth: number }> {
  for (const module of modules) {
    yield { module, depth };
    yield* visitModules(module.modules, depth + 1);
  }
}

function normalize(raw: Row): Snapshot {
  const courses = records(first(raw, 'courses', 'coursesById', 'courses_by_id')).map(canonical);
  const modulesByCourse = new Map(courses.map(row => [id(row.id), moduleTree(row.modules)]));
  const groupedModules = first(raw, 'modulesByCourse', 'modules_by_course', 'modules');
  if (Array.isArray(groupedModules)) {
    const byCourse = new Map<string, Row[]>();
    for (const row of records(groupedModules)) {
      const key = courseIdOf(row);
      if (!byCourse.has(key)) byCourse.set(key, []);
      byCourse.get(key)?.push(row);
    }
    for (const [key, value] of byCourse) modulesByCourse.set(key, moduleTree(value));
  } else if (isRow(groupedModules)) {
    for (const [key, value] of Object.entries(groupedModules)) modulesByCourse.set(key, moduleTree(value));
  }

  function collection(key: keyof typeof COLLECTIONS): Row[] {
    const aliases = COLLECTIONS[key];
    const source = first(raw, ...aliases);
    const grouped = aliases.slice(1).some(alias => /ByCourse|_by_course/.test(alias) && raw[alias] === source);
    const byCourse = (courseId: string, value: unknown) => records(value)
      .map(row => canonical({ ...row, courseId: courseIdOf(row) || courseId }));
    if (source == null) return courses.flatMap(row => byCourse(id(row.id), first(row, ...aliases)));
    if (isRow(source) && (grouped || Object.values(source).some(Array.isArray))) {
      return Object.entries(source).flatMap(([courseId, rows]) => byCourse(courseId, rows));
    }
    return records(source).map(canonical);
  }

  const readIds = first(raw, 'readAnnouncementIds', 'read_announcement_ids');
  const read = new Set(Array.isArray(readIds) ? readIds.map(id) : []);
  return {
    courses, modulesByCourse,
    lastSync: date(first(raw, 'lastFullSyncAt', 'last_full_sync_at', 'lastSyncAt', 'last_sync_at', 'syncedAt', 'synced_at')),
    assignments: collection('assignments'), quizzes: collection('quizzes'), grades: collection('grades'),
    announcements: collection('announcements').map(row => ({ ...row, isRead: !!row.isRead || read.has(id(row.id)) })),
    calendarEvents: collection('calendarEvents'), discussions: collection('discussions'),
  };
}

export function normalizeFolUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error('Enter a valid HTTPS FOL server URL.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('Use an HTTPS FOL server URL without credentials, query parameters, or fragments.');
  }
  return url.href.replace(/\/+$/, '');
}

function normalizeCredentials(creds: FolCredentials) {
  const token = creds.folToken.trim();
  if (!token) throw new Error('Add your FOL companion token first.');
  return { baseUrl: normalizeFolUrl(creds.folUrl), token };
}

async function folRequest(
  source: ReturnType<typeof normalizeCredentials>, path: string, signal?: AbortSignal, body?: Row,
): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(source.baseUrl + path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + source.token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body && JSON.stringify(body),
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      signal,
    });
  } catch {
    if (signal?.aborted) throw signal.reason;
    throw new Error('Could not reach the FOL companion. Check its URL and browser CORS settings.');
  }
  if (response.status === 401 || response.status === 403) throw new Error('FOL denied access. Check your companion token.');
  if (!response.ok) throw new Error('The FOL companion returned HTTP ' + response.status + '.');
  return response;
}

async function loadSnapshot(source: ReturnType<typeof normalizeCredentials>, signal?: AbortSignal): Promise<Snapshot> {
  const response = await folRequest(source, '/api/bootstrap', signal);
  const payload: unknown = await response.json();
  if (!isRow(payload)) throw new Error('The FOL companion returned an invalid snapshot.');
  const raw = first(payload, 'snapshot', 'data') ?? payload;
  const courses = isRow(raw) ? first(raw, 'courses', 'coursesById', 'courses_by_id') : undefined;
  if (!isRow(raw) || (!Array.isArray(courses) && !isRow(courses))) {
    throw new Error("FOL hasn't synced a snapshot yet.");
  }
  return normalize(raw);
}

function snapshotFor(creds: FolCredentials, force = false, signal?: AbortSignal): Promise<Snapshot> {
  signal?.throwIfAborted();
  const source = normalizeCredentials(creds);
  let entry = cache.get(source.baseUrl);
  if (force || entry?.token !== source.token || performance.now() >= entry.expires) {
    const next = {
      token: source.token, expires: Infinity,
      pending: loadSnapshot(source).then(snapshot => {
        next.expires = performance.now() + TTL_MS;
        return snapshot;
      }, error => {
        if (cache.get(source.baseUrl) === next) cache.delete(source.baseUrl);
        throw error;
      }),
    };
    entry = next;
    cache.set(source.baseUrl, entry);
  }
  const pending = entry.pending;
  if (!signal) return pending;
  // A caller can stop waiting without cancelling a shared bootstrap request.
  return new Promise<Snapshot>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function courseKey(course: Row): string {
  for (const field of ['code', 'name', 'id']) {
    const key = compact(id(course[field]));
    if (Object.hasOwn(FRIENDLY_COURSES, key)) return key;
  }
  return '';
}

function courseName(code: string, name: string): string {
  const key = compact(code) || compact(name);
  return FRIENDLY_COURSES[key] ?? (name.trim().replace(/^[A-Z]\s*-\s*/, '').replace(/\s*\([^)]*\)\s*$/, '').trim()
    || code || 'FOL');
}

function coursesFor(snapshot: Snapshot, course?: string): Row[] {
  const match = course?.trim().toLowerCase();
  if (!match) return snapshot.courses;
  const code = compact(match);
  const aliases = (row: Row) => COURSE_ALIASES[courseKey(row)] ?? [];
  const matches = snapshot.courses.filter(row => [...['id', 'code', 'name'].map(field => id(row[field])), ...aliases(row)]
    .some(value => value.toLowerCase() === match || (code && compact(value) === code)));
  if (matches.length) return matches;
  return snapshot.courses.filter(row => ['code', 'name'].some(field => {
    const value = id(row[field]);
    return value.toLowerCase().includes(match) || (code && compact(value).includes(code));
  }) || aliases(row).some(alias => alias.includes(match) || match.includes(alias)));
}

function courseRows(snapshot: Snapshot, key: keyof typeof COLLECTIONS, course?: string): Row[] {
  if (!course?.trim()) return snapshot[key];
  const ids = new Set(coursesFor(snapshot, course).map(row => id(row.id)));
  return snapshot[key].filter(row => ids.has(courseIdOf(row)));
}

function courseFields(snapshot: Snapshot, row: Row) {
  const course_id = courseIdOf(row);
  const course = snapshot.courses.find(entry => id(entry.id) === course_id);
  const course_code = id(row.courseCode) || id(course?.code);
  const name = htmlToText(row.courseName) || htmlToText(first(course ?? {}, 'name', 'title'));
  return { course_id, course_code, course_name: courseName(course_code || courseKey(course ?? {}), name) };
}

function courseView(row: Row): FolCourseSummary {
  const code = id(row.code);
  return {
    id: id(row.id), code, name: courseName(courseKey(row) || code, title(row)),
    semester: string(row.semester) || undefined, instructor: string(row.instructor) || undefined,
    final_grade_percent: number(row.finalGradePercent), final_grade_display: htmlToText(row.finalGradeDisplay) || null,
    completed_topics: number(row.completedTopics) ?? undefined, total_topics: number(row.totalTopics) ?? undefined,
    is_pinned: !!row.isPinned,
  };
}

function moduleView(module: CourseModule): FolModuleItem {
  return {
    id: id(module.row.id), title: title(module.row), modules: module.modules.map(moduleView),
    topics: module.topics.map(row => ({
      id: id(row.id), title: title(row), type: string(row.type) || 'other', url: date(row.url),
      file_ext: date(row.fileExt), is_completed: !!row.isCompleted, due_date: date(row.dueDate),
    })),
  };
}

function grade(row: Row): string {
  const display = htmlToText(row.displayedGrade);
  if (display) return display;
  if (row.percentage != null) return String(row.percentage) + '%';
  if (row.pointsNumerator != null) return String(row.pointsNumerator) + '/' + (row.pointsDenominator || '?');
  return 'Not graded';
}

function score(value: unknown, total: unknown): string {
  if (value == null) return 'ungraded';
  return total == null ? String(value) : String(value) + '/' + String(total);
}

function recent(rows: Row[]): Row[] {
  const time = (row: Row) => Date.parse(string(row.publishedAt)) || 0;
  return [...rows].sort((left, right) => time(right) - time(left));
}

function announcementView(snapshot: Snapshot, row: Row): FolAnnouncement {
  return {
    id: id(row.id), ...courseFields(snapshot, row), title: title(row), body: htmlToText(row.bodyHtml),
    published_at: string(row.publishedAt), author: htmlToText(row.author) || undefined, is_read: !!row.isRead,
  };
}

const ASSIGNMENTS_DONE = new Set(['submitted', 'graded']);
const QUIZZES_DONE = new Set(['completed', 'closed']);

function upcoming(snapshot: Snapshot, now: number, days = Infinity): FolUpcomingItem[] {
  const entries: FolUpcomingItem[] = [];
  const add = (kind: FolUpcomingItem['kind'], rows: Row[], excluded: Set<string>) => {
    for (const row of rows) {
      const due = string(row.dueDate) || string(row.endDate);
      const at = Date.parse(due);
      const status = string(row.status);
      if (!(at >= now && at <= now + days * 86_400_000) || row.isClosed || excluded.has(status)) continue;
      entries.push({
        id: id(row.id), ...courseFields(snapshot, row), kind, title: title(row), due_date: due,
        status, out_of: number(row.outOf), weight_percent: number(row.weightPercent),
      });
    }
  };
  add('assignment', snapshot.assignments, ASSIGNMENTS_DONE);
  add('quiz', snapshot.quizzes, QUIZZES_DONE);
  return entries.sort((a, b) => Date.parse(a.due_date) - Date.parse(b.due_date));
}

function finalGrade(row: Row): boolean {
  return row.itemType === 'final' || (!!row.isFinal && row.itemType !== 'calculated');
}

export async function fetchStaticFolSummary(creds: FolCredentials, forceRefresh = false): Promise<FolSummary> {
  if (!creds.folUrl.trim() || !creds.folToken.trim()) {
    return { available: false, last_sync_at: null, courses: [], upcoming: [], announcements: [], grades_summary: [] };
  }
  const snapshot = await snapshotFor(creds, forceRefresh);
  return {
    available: true, last_sync_at: snapshot.lastSync, courses: snapshot.courses.map(courseView),
    upcoming: upcoming(snapshot, Date.now()).slice(0, 20),
    announcements: recent(snapshot.announcements).slice(0, 8).map(row => announcementView(snapshot, row)),
    grades_summary: snapshot.courses.flatMap(row => {
      const rows = snapshot.grades.filter(item => courseIdOf(item) === id(row.id));
      const total = rows.find(item => item.itemType === 'final') ?? rows.find(finalGrade)
        ?? rows.find(item => item.itemType === 'calculated');
      const grade_percent = number(row.finalGradePercent) ?? number(total?.percentage);
      const grade_display = htmlToText(row.finalGradeDisplay) || (total ? grade(total) : null);
      return total || grade_percent !== null || grade_display
        ? [{ ...courseFields(snapshot, { courseId: row.id }), grade_percent, grade_display }] : [];
    }),
  };
}

export async function fetchStaticFolCourse(creds: FolCredentials, courseId: string): Promise<FolCourseDetail> {
  const snapshot = await snapshotFor(creds);
  const course = snapshot.courses.find(row => id(row.id) === courseId);
  if (!course) throw new Error("That course isn't in the FOL snapshot.");
  const rows = (key: keyof typeof COLLECTIONS) => snapshot[key].filter(row => courseIdOf(row) === courseId);
  return {
    course: courseView(course), modules: (snapshot.modulesByCourse.get(courseId) ?? []).map(moduleView),
    assignments: rows('assignments').map(row => ({
      id: id(row.id), name: title(row), due_date: date(row.dueDate), status: string(row.status),
      score: number(row.score), out_of: number(row.outOf), weight_percent: number(row.weightPercent),
      instructions: htmlToText(row.instructionsHtml), feedback: htmlToText(row.feedbackHtml),
    })),
    quizzes: rows('quizzes').map(row => ({
      id: id(row.id), name: title(row), due_date: date(row.dueDate) ?? date(row.endDate), status: string(row.status),
      best_score: number(row.bestScore), out_of: number(row.outOf), time_limit_minutes: number(row.timeLimitMinutes),
    })),
    grades: rows('grades').map(row => ({
      id: id(row.id), name: title(row), category: htmlToText(row.category) || undefined,
      displayed_grade: grade(row), percentage: number(row.percentage), is_final: !!row.isFinal || row.itemType === 'final',
    })),
    announcements: recent(rows('announcements')).map(row => announcementView(snapshot, row)),
  };
}

let pdfModules: Promise<typeof import('pdfjs-dist')> | undefined;

async function extractPdfText(dataUrl: string, signal?: AbortSignal): Promise<string> {
  const marker = ';base64,';
  const start = dataUrl.indexOf(marker);
  if (!dataUrl.startsWith('data:') || start < 0 || dataUrl.length > MAX_TOPIC_BYTES) return '';
  try {
    pdfModules ??= Promise.all([import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?url')])
      .then(([pdf, worker]) => {
        pdf.GlobalWorkerOptions.workerSrc = worker.default;
        return pdf;
      });
    const pdf = await pdfModules;
    signal?.throwIfAborted();
    const data = Uint8Array.from(atob(dataUrl.slice(start + marker.length)), char => char.charCodeAt(0));
    const task = pdf.getDocument({ data });
    let cleanup: Promise<void> | undefined;
    const destroy = () => cleanup ??= task.destroy();
    const abort = () => { void destroy().catch(() => {}); };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      const doc = await task.promise;
      let text = '';
      for (let pageNumber = 1; pageNumber <= Math.min(doc.numPages, 40); pageNumber++) {
        const page = await doc.getPage(pageNumber);
        const content = await page.getTextContent();
        const line = content.items.map(item => 'str' in item ? item.str : '').join(' ').replace(/\s+/g, ' ').trim();
        if (line) text += (text ? '\n' : '') + '[Page ' + pageNumber + '] ' + line;
        if (text.length >= MAX_TOPIC_TEXT) break;
      }
      return text.slice(0, MAX_TOPIC_TEXT);
    } finally {
      signal?.removeEventListener('abort', abort);
      await destroy();
    }
  } catch {
    signal?.throwIfAborted();
    return '';
  }
}

function findTopic(snapshot: Snapshot, courseId: string, topicId: string): Row | undefined {
  for (const { module } of visitModules(snapshot.modulesByCourse.get(courseId) ?? [])) {
    const topic = module.topics.find(row => id(row.id) === topicId);
    if (topic) return topic;
  }
}

async function readTopic(snapshot: Snapshot, creds: FolCredentials, courseId: string, topicId: string, signal?: AbortSignal): Promise<FolTopicContent> {
  const topic = findTopic(snapshot, courseId, topicId);
  if (!topic) throw new Error("That topic isn't in the FOL snapshot for this course.");
  const response = await folRequest(normalizeCredentials(creds), '/api/topics/content', signal, { courseId, topicId });
  if (Number(response.headers.get('content-length')) > MAX_TOPIC_BYTES) {
    await response.body?.cancel();
    throw new Error('The topic file is too large to open through GXBrain.');
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('FOL returned no topic content.');
  const decoder = new TextDecoder();
  let size = 0;
  let json = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_TOPIC_BYTES) {
        await reader.cancel();
        throw new Error('The topic file is too large to open through GXBrain.');
      }
      json += decoder.decode(value, { stream: true });
    }
    json += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  const payload: unknown = JSON.parse(json);
  if (!isRow(payload)) throw new Error('FOL returned invalid topic content.');
  const kind = string(payload.kind) || 'unsupported';
  const plain = string(payload.text).trim();
  let text = htmlToText(payload.html) || (/<[!?/a-z]/i.test(plain) ? htmlToText(plain) : plain);
  if (!text && kind === 'pdf') text = await extractPdfText(string(first(payload, 'dataUrl', 'data_url')), signal);
  signal?.throwIfAborted();
  if (!text) {
    const metadata = [first(payload, 'fileName', 'file_name'), first(payload, 'mimeType', 'mime_type')]
      .map(htmlToText).filter(Boolean).join(' · ');
    text = htmlToText(topic.descriptionHtml) || metadata;
    if (kind === 'pdf') text = [text, 'GXBrain could not extract text from this PDF. Open the original in FOL.'].filter(Boolean).join('\n');
  }
  return {
    title: htmlToText(payload.title) || title(topic), kind, text: text.slice(0, MAX_TOPIC_TEXT),
    url: date(payload.url) ?? date(topic.url),
  };
}

export async function fetchStaticFolTopicContent(creds: FolCredentials, courseId: string, topicId: string): Promise<FolTopicContent> {
  return readTopic(await snapshotFor(creds), creds, courseId, topicId);
}

export async function testFolConnection(creds: FolCredentials, signal?: AbortSignal): Promise<{ ok: boolean; coursesCount?: number; error?: string }> {
  try {
    const snapshot = await loadSnapshot(normalizeCredentials(creds), signal);
    return { ok: true, coursesCount: snapshot.courses.length };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'FOL connection failed.' };
  }
}

function validateLimit(value: number, min: number, max: number, message: string): void {
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(message);
}

function spokenDate(value: string): string {
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return 'no date';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Toronto', weekday: 'short', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit',
  }).format(at);
}

export async function runFolOverview(creds: FolCredentials, args: { days?: number }, signal?: AbortSignal): Promise<string> {
  const days = args.days ?? 7;
  validateLimit(days, 1, 90, 'Choose an overview window from 1 to 90 days.');
  const snapshot = await snapshotFor(creds, false, signal);
  const courses = snapshot.courses.filter(row => row.isActive ?? true).map(row => courseView(row).name);
  const unread = snapshot.announcements.filter(row => !row.isRead).length;
  const due = upcoming(snapshot, Date.now(), days);
  return [
    'Enrolled courses: ' + (courses.join(', ') || 'none'),
    unread + ' unread announcement' + (unread === 1 ? '.' : 's.'),
    due.length ? due.length + ' assignments or quizzes due in the next ' + days + ' days:'
      : 'No assignments or quizzes due in the next ' + days + ' days.',
    ...due.map(row => row.title + ' (' + row.course_name + ', ' + row.kind + '), due ' + spokenDate(row.due_date)),
  ].join('\n');
}

export async function runFolAssignments(
  creds: FolCredentials, args: { course?: string; include_completed?: boolean; status?: string; query?: string }, signal?: AbortSignal,
): Promise<string> {
  const snapshot = await snapshotFor(creds, false, signal);
  const status = args.status ?? 'all';
  if (!['all', 'todo', 'submitted', 'graded', 'overdue'].includes(status)) {
    throw new Error('Choose all, todo, submitted, graded, or overdue.');
  }
  const query = args.query?.trim().toLowerCase();
  return courseRows(snapshot, 'assignments', args.course).flatMap(row => {
    if (status !== 'all' && status !== row.status) return [];
    if (args.include_completed === false && ASSIGNMENTS_DONE.has(string(row.status))) return [];
    const name = title(row);
    const instructions = htmlToText(row.instructionsHtml);
    const feedback = htmlToText(row.feedbackHtml);
    if (query && ![name, instructions, feedback].join(' ').toLowerCase().includes(query)) return [];
    const details = [
      name + ' (' + courseFields(snapshot, row).course_name + ')',
      'Status: ' + (string(row.status) || 'unknown'),
      'Due: ' + spokenDate(string(row.dueDate)),
      'Score: ' + score(row.score, row.outOf),
    ];
    if (row.weightPercent != null) details.push('Weight: ' + row.weightPercent + '%');
    if (instructions) details.push('Instructions: ' + instructions.slice(0, 600));
    if (feedback) details.push('Feedback: ' + feedback.slice(0, 500));
    return [details.join('\n')];
  }).join('\n\n') || 'No assignments matched.';
}

export async function runFolGrades(creds: FolCredentials, args: { course?: string }, signal?: AbortSignal): Promise<string> {
  const snapshot = await snapshotFor(creds, false, signal);
  const total = (row: Row) => finalGrade(row) || row.itemType === 'calculated';
  return coursesFor(snapshot, args.course).flatMap(course => {
    const rows = snapshot.grades.filter(row => courseIdOf(row) === id(course.id));
    const display = htmlToText(course.finalGradeDisplay) || (course.finalGradePercent != null ? course.finalGradePercent + '%' : '');
    if (!rows.length && !display) return [];
    const lines = [courseView(course).name];
    if (display && !rows.some(finalGrade)) lines.push('Final total: ' + display);
    for (const row of rows.sort((a, b) => Number(total(b)) - Number(total(a)))) {
      const label = total(row) ? ' (' + (row.itemType === 'calculated' ? 'calculated' : 'final') + ' total)' : '';
      const comments = htmlToText(row.commentsHtml).slice(0, 350);
      lines.push(title(row) + label + ': ' + grade(row) + (comments ? ' — ' + comments : ''));
    }
    return lines;
  }).join('\n') || 'No grades matched.';
}

export async function runFolAnnouncements(
  creds: FolCredentials, args: { course?: string; limit?: number }, signal?: AbortSignal,
): Promise<string> {
  const limit = args.limit ?? 8;
  validateLimit(limit, 1, 50, 'Choose an announcement limit from 1 to 50.');
  const snapshot = await snapshotFor(creds, false, signal);
  return recent(courseRows(snapshot, 'announcements', args.course)).slice(0, limit).map(row => {
    const item = announcementView(snapshot, row);
    return item.title + ' (' + item.course_name + ') — ' + spokenDate(item.published_at)
      + (item.is_read ? '' : ' — unread') + (item.body ? '\n' + item.body.slice(0, 1000) : '');
  }).join('\n\n') || 'No announcements matched.';
}

export async function runFolQuizzes(creds: FolCredentials, args: { course?: string; status?: string }, signal?: AbortSignal): Promise<string> {
  const snapshot = await snapshotFor(creds, false, signal);
  const status = args.status ?? 'all';
  if (!['all', 'upcoming', 'available', 'completed', 'closed'].includes(status)) {
    throw new Error('Choose all, upcoming, available, completed, or closed.');
  }
  return courseRows(snapshot, 'quizzes', args.course).filter(row => status === 'all' || row.status === status).map(row => [
    title(row) + ' (' + courseFields(snapshot, row).course_name + ') — ' + (string(row.status) || 'unknown'),
    'Due: ' + spokenDate(string(row.dueDate) || string(row.endDate)),
    'Time limit: ' + (row.timeLimitMinutes == null ? 'not specified' : row.timeLimitMinutes + ' min'),
    'Attempts: ' + (row.attemptsCompleted ?? 0) + '/' + (row.attemptsAllowed ?? 'unspecified'),
    'Best score: ' + score(row.bestScore, row.outOf),
  ].join('\n')).join('\n\n') || 'No quizzes matched.';
}

function searchContent(snapshot: Snapshot, course: string | undefined, query: string): string {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) throw new Error('What should I search for in FOL?');
  const matches: { score: number; text: string }[] = [];
  const consider = (kind: string, row: Row, label: string, ...fields: string[]) => {
    const name = title(row);
    const content = fields.map(field => htmlToText(row[field]));
    if (kind === 'discussion') {
      for (const post of records(row.posts)) {
        content.push(htmlToText(post.subject) || title(post), htmlToText(first(post, 'bodyHtml', 'body_html', 'body')));
      }
    }
    const excerpt = content.join(' ').replace(/\s+/g, ' ').trim();
    const haystack = [name, label, excerpt].join(' ').toLowerCase();
    if (!words.every(word => haystack.includes(word))) return;
    const tag = kind === 'topic' && row.id != null ? ', topic ID ' + id(row.id) : '';
    matches.push({
      score: words.filter(word => name.toLowerCase().includes(word)).length,
      text: name + ' (' + label + ', ' + kind + tag + ')' + (excerpt ? ' — ' + excerpt.slice(0, 220) : ''),
    });
  };
  const selected = new Set(coursesFor(snapshot, course).map(row => id(row.id)));
  for (const [courseId, modules] of snapshot.modulesByCourse) {
    if (course && !selected.has(courseId)) continue;
    const label = courseFields(snapshot, { courseId }).course_name;
    for (const { module } of visitModules(modules)) {
      consider('module', module.row, label, 'descriptionHtml');
      for (const topic of module.topics) consider('topic', topic, label, 'descriptionHtml');
    }
  }
  const sources = [
    ['assignments', 'assignment', 'instructionsHtml', 'feedbackHtml'],
    ['quizzes', 'quiz', 'descriptionHtml'],
    ['discussions', 'discussion', 'descriptionHtml'],
    ['announcements', 'announcement', 'bodyHtml'],
  ] as const;
  for (const [key, kind, ...fields] of sources) {
    for (const row of courseRows(snapshot, key, course)) consider(kind, row, courseFields(snapshot, row).course_name, ...fields);
  }
  return matches.sort((a, b) => b.score - a.score).slice(0, 20).map(match => match.text).join('\n') || 'No FOL content matched.';
}

export async function runFolContent(
  creds: FolCredentials, args: { action: string; course?: string; query?: string; topic_id?: string }, signal?: AbortSignal,
): Promise<string> {
  const snapshot = await snapshotFor(creds, false, signal);
  const course = args.course?.trim();
  if (args.action === 'search') return searchContent(snapshot, course, args.query ?? '');
  if (args.action !== 'modules' && args.action !== 'read_topic') throw new Error('Choose search, modules, or read_topic.');
  if (args.action === 'modules' && !course) throw new Error('Which course should I list modules for?');
  const topicId = args.topic_id?.trim();
  if (args.action === 'read_topic' && !topicId) throw new Error('Which topic ID should I open?');
  const selected = coursesFor(snapshot, course);
  if (course && !selected.length) throw new Error('No FOL course matched ' + course + '.');
  const ids = course ? selected.map(row => id(row.id)) : [...snapshot.modulesByCourse.keys()];
  if (args.action === 'modules') {
    return ids.flatMap(courseId => {
      const modules = snapshot.modulesByCourse.get(courseId) ?? [];
      if (!modules.length) return [];
      const lines = [courseFields(snapshot, { courseId }).course_name];
      for (const { module, depth } of visitModules(modules)) {
        const indent = '  '.repeat(depth);
        lines.push(indent + '- ' + title(module.row));
        lines.push(...module.topics.map(row => indent + '  - ' + title(row) + ' (topic ID ' + (id(row.id) || '?') + ')'));
      }
      return lines;
    }).join('\n') || 'No modules found for that course.';
  }
  const matches = ids.filter(courseId => findTopic(snapshot, courseId, topicId ?? ''));
  if (!matches.length) throw new Error("That topic wasn't found in the FOL snapshot.");
  if (matches.length > 1) throw new Error('That topic ID appears in multiple courses. Specify the course.');
  const content = await readTopic(snapshot, creds, matches[0], topicId ?? '', signal);
  return content.title + ' (' + content.kind + ')\n' + (content.text || content.url || 'FOL returned a ' + content.kind + ' topic.');
}
