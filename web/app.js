import { animate, stagger, createTimeline } from "./vendor/anime.esm.js";

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
const prefersReduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const PREF_KEY = "chaoxing-helper-prefs-v1";
const THEME_KEY = "cx-theme";
const EXAM_STORAGE_KEY = "cx-exam-session-v1";

const state = {
  courses: [],
  selected: new Set(),
  user: "",
  running: false,
  since: 0,
  speed: 1.5,
  percentShown: 0,
  stats: { done: 0, failed: 0 },
  mode: "password",
  pollTimer: null,
  qrActive: false,
  qrTimer: null,
  maximized: false,
  theme: "auto",
  view: "brush",
  quizItems: [],
  quizFilter: "all",
  quizQuery: "",
  aiEffort: "",
  chapterCache: new Map(),
  chapterCounts: new Map(),
  chapterUnits: new Map(),
  chapterDone: new Map(),
  chapterTotal: new Map(),
  courseGeneration: 0,
  quizLoaded: false,
  quizScanning: false,
  quizSelectionKey: "",
  authGeneration: 0,
  exams: [],
  examLoaded: false,
  examFilter: "all",
  examQuery: "",
  examPaper: null,
  examAnswers: {},
  examIndex: 0,
  examDeadline: 0,
  examTimer: null,
  examSubmitting: false,
  examStarting: false,
  examLoadToken: 0,
  examSavedIds: new Set(),
  examCleared: new Set(),
  examUnsupported: 0,
};

const ICONS = { ok: "check", warn: "triangle-alert", error: "x", info: "info" };

/* ------------------------------------------------------------------ 深浅色 */
function restoreTheme() {
  let saved = "auto";
  try {
    saved = localStorage.getItem(THEME_KEY) || "auto";
  } catch {
    saved = "auto";
  }
  state.theme = ["auto", "light", "dark"].includes(saved) ? saved : "auto";
  applyTheme();
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    if (state.theme === "auto") applyTheme();
  });
}

function applyTheme() {
  const dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  const actual = state.theme === "auto" ? (dark ? "dark" : "light") : state.theme;
  document.documentElement.dataset.theme = actual;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", actual === "dark" ? "#1a1917" : "#f0eee6");
  const icon = state.theme === "auto" ? "monitor" : state.theme === "dark" ? "moon" : "sun";
  const label = state.theme === "auto" ? "跟随系统" : state.theme === "dark" ? "深色" : "浅色";
  const button = $("#themeBtn");
  if (button) {
    button.innerHTML = `<i data-lucide="${icon}"></i>`;
    button.title = `外观：${label}（点击切换）`;
    button.setAttribute("aria-label", `外观：${label}`);
    renderIcons();
  }
}

function cycleTheme() {
  state.theme = state.theme === "auto" ? "light" : state.theme === "light" ? "dark" : "auto";
  try {
    localStorage.setItem(THEME_KEY, state.theme);
  } catch {
    /* 忽略存储异常 */
  }
  applyTheme();
}

/* ------------------------------------------------------------------ 分页 / AI 设置 */
function setView(name) {
  state.view = name;
  $$(".side-item").forEach((button) => {
    button.classList.toggle("active", button.dataset.view === name);
  });
  ["brush", "quiz", "exam", "ai", "settings", "about"].forEach((view) => {
    const section = $(`#view-${view}`);
    if (section) section.hidden = view !== name;
  });
  // 每个界面从顶部开始，切页后不会停在上一页的滚动位置。
  const scroller = $("#scrollArea");
  if (scroller) scroller.scrollTop = 0;
  if (name === "quiz" && !state.quizLoaded) loadQuizzes();
  if (name === "exam" && !state.examLoaded) loadExams();
  if (name === "settings") {
    loadAutoLogin();
    loadGraphics();
  }
}

function renderQuizList(quizzes) {
  const host = $("#quizList");
  state.quizItems = quizzes;
  host.innerHTML = "";
  if (!quizzes.length) {
    host.innerHTML = '<div class="chapter-note">没有读取到章节测验。</div>';
    return;
  }
  quizzes.forEach((quiz) => {
    const row = document.createElement("div");
    row.className = "chapter-item" + (quiz.passed ? " finished" : "");
    row.dataset.jobid = quiz.jobid;
    const dot = document.createElement("span");
    dot.className = "dot";
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = `${quiz.course} · ${quiz.chapter} · ${quiz.name}`;
    const pill = document.createElement("span");
    pill.className = "pill";
    pill.textContent = quiz.passed ? "已完成" : "待作答";
    row.append(dot, name, pill);
    const action = document.createElement("button");
    action.type = "button";
    action.className = "btn tiny ghost quiz-solve";
    action.textContent = quiz.passed ? "回顾" : "作答";
    action.addEventListener("click", () => openQuiz(quiz));
    row.appendChild(action);
    row.dataset.passed = quiz.passed ? "1" : "0";
    row.dataset.search = `${quiz.course} ${quiz.chapter} ${quiz.name}`.toLowerCase();
    host.appendChild(row);
  });
  applyQuizFilter();
}

function applyQuizFilter() {
  const query = state.quizQuery.toLowerCase();
  $$("#quizList .chapter-item").forEach((row) => {
    const passed = row.dataset.passed === "1";
    const filterOk = state.quizFilter === "all"
      || (state.quizFilter === "done" && passed)
      || (state.quizFilter === "pending" && !passed);
    const queryOk = !query || (row.dataset.search || "").includes(query);
    row.hidden = !(filterOk && queryOk);
  });
  const visible = $$("#quizList .chapter-item:not([hidden])");
  if (visible.length && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    animate(visible, {
      opacity: [0, 1],
      y: [6, 0],
      duration: 240,
      delay: stagger(16),
      ease: "out(2)",
    });
  }
}

let quizScanSince = 0;

function quizSelectionKeyString() {
  return [...state.selected].sort((a, b) => a - b).join(",");
}

async function loadQuizzes(force = false) {
  const host = $("#quizList");
  if (state.quizScanning) return;
  if (!state.selected.size) {
    state.quizLoaded = false;
    state.quizSelectionKey = "";
    $("#quizScan").hidden = true;
    host.hidden = false;
    host.innerHTML = '<div class="chapter-note">先在「刷课」页勾选课程，再回到这里刷新测验。</div>';
    return;
  }
  state.quizSelectionKey = quizSelectionKeyString();
  $("#quizScan").hidden = false;
  host.hidden = true;
  $("#quizConsole").innerHTML = '<div class="console-empty" id="quizConsoleEmpty">等待扫描日志…</div>';
  state.quizScanning = true;
  try {
    await api("/api/quizzes/scan", postJson({
      indices: [...state.selected],
      force: Boolean(force),
    }));
    quizScanSince = 0;
    pollQuizScan();
  } catch (error) {
    if (error.status === 409 && !state.running) {
      // 无法确认服务器上的扫描属于当前课程选择，不能把别人的结果接进来。
      state.quizScanning = false;
      $("#quizScan").hidden = true;
      host.hidden = false;
      state.quizLoaded = false;
      host.innerHTML = '<div class="chapter-note">另一个页面正在扫描试卷，请稍后重新刷新。</div>';
      toast("另一个页面正在扫描试卷，请稍后再试", "warn");
      return;
    }
    state.quizScanning = false;
    $("#quizScan").hidden = true;
    host.hidden = false;
    state.quizLoaded = false;
    toast(error.message, "error");
  }
}

async function pollQuizScan() {
  try {
    const data = await api(`/api/quiz/scan/status?since=${quizScanSince}`);
    if (data.logs && data.logs.length) {
      quizScanSince = data.logs[data.logs.length - 1].seq;
      appendQuizLogs(data.logs);
    }
    const percent = Math.max(0, Math.min(100, Number(data.percent) || 0));
    $("#quizScanPct").textContent = `${percent.toFixed(2)}%`;
    $("#quizScanBar").style.width = `${percent}%`;
    $("#quizScanCurrent").textContent = data.current || "";
    if (data.running) {
      state.quizScanning = true;
      window.setTimeout(pollQuizScan, 600);
      return;
    }
    $("#quizScan").hidden = true;
    $("#quizList").hidden = false;
    const result = data.result || {};
    state.quizScanning = false;
    if (!state.selected.size || quizSelectionKeyString() !== state.quizSelectionKey) {
      state.quizLoaded = false;
      $("#quizList").innerHTML = '<div class="chapter-note">课程选择已变化，正在按新选择重新扫描…</div>';
      if (state.selected.size) {
        window.setTimeout(() => {
          if (!state.quizScanning && state.selected.size) loadQuizzes();
        }, 250);
      }
      return;
    }
    state.quizLoaded = true;
    renderQuizList(result.quizzes || []);
    updateOverallProgress();
    if (result.error) toast(result.error, "error");
  } catch (error) {
    state.quizScanning = false;
    $("#quizScan").hidden = true;
    $("#quizList").hidden = false;
    toast(error.message, "error");
  }
}

let quizSince = 0;
let quizPollTimer = null;
let quizWasRunning = false;

function setQuizProgress(percent, text) {
  const value = Math.round(Math.max(0, Math.min(100, Number(percent) || 0)) * 100) / 100;
  $("#quizPct").textContent = `${value.toFixed(2)}%`;
  $("#quizBar").style.width = `${value}%`;
  if (text) {
    $("#quizPhase").textContent = quizWasRunning ? "作答中" : "待命";
    $("#quizCurrent").textContent = text;
  }
}

function appendQuizLogs(logs) {
  const host = $("#quizConsole");
  const empty = $("#quizConsoleEmpty");
  if (empty) empty.remove();
  const fragment = document.createDocumentFragment();
  logs.forEach((log) => {
    const line = document.createElement("div");
    line.className = `line ${log.level || "info"}`;
    const time = document.createElement("span");
    time.className = "t";
    time.textContent = log.time || "";
    const message = document.createElement("span");
    message.className = "m";
    message.textContent = log.text || "";
    line.append(time, message);
    fragment.appendChild(line);
  });
  host.appendChild(fragment);
  host.scrollTop = host.scrollHeight;
}

async function pollQuiz() {
  try {
    const data = await api(`/api/quiz/status?since=${quizSince}`);
    if (data.logs && data.logs.length) {
      quizSince = data.logs[data.logs.length - 1].seq;
      appendQuizLogs(data.logs);
    }
    setQuizProgress(data.percent, data.current);
    state.quizRunning = Boolean(data.running);
    const batchButton = $("#quizSolveAll");
    if (batchButton) {
      batchButton.textContent = state.quizRunning ? "停止作答" : "批量 AI 作答";
      batchButton.classList.toggle("danger", state.quizRunning);
      batchButton.classList.toggle("ghost", !state.quizRunning);
    }
    if (data.running) {
      quizWasRunning = true;
      quizPollTimer = window.setTimeout(pollQuiz, 600);
      return;
    }
    if (quizWasRunning) {
      quizWasRunning = false;
      const summary = data.summary || {};
      const message = summary.submitted
        ? `测验已提交 ${summary.count || 0} 题` + (summary.missing ? `，${summary.missing} 题未答` : "")
        : summary.saved
          ? `已暂存 ${summary.count || 0} 题，${summary.missing || 0} 题未答，未交卷`
          : `作答失败：${summary.message || "未知错误"}`;
      toast(message, summary.submitted ? "ok" : "warn");
      state.quizLoaded = false;
      loadQuizzes(true);
    }
  } catch {
    /* 忽略一次轮询失败 */
  }
}

const quizView = { item: null, questions: [], index: 0, answers: {}, loading: false, completed: false, score: null };

function quizOptionLetter(text, index) {
  const match = text.match(/^\s*([A-Z])[.、．:：)]?\s*/);
  return match ? match[1] : String.fromCharCode(65 + index);
}

function syncQuizAnswer() {
  const question = quizView.questions[quizView.index];
  if (!question) return;
  const host = $("#quizQuestion");
  const area = host.querySelector("textarea");
  if (area) {
    quizView.answers[question.id] = area.value;
    return;
  }
  if (question.type === "multiple") {
    const checked = [...host.querySelectorAll("input:checked")].map((item) => item.value).sort();
    quizView.answers[question.id] = checked.join("");
  } else {
    const checked = host.querySelector("input:checked");
    if (checked) quizView.answers[question.id] = checked.value;
  }
}

function updateOverallProgress() {
  const items = state.quizItems || [];
  const done = items.filter((item) => item.passed).length;
  const total = items.length;
  setQuizProgress(total ? (done / total) * 100 : 0,
    total ? `已完成 ${done} / ${total} 章` : "选择一道测验开始");
}

function updateQuizProgress() {
  const total = quizView.questions.length || 1;
  let percent = 100;
  if (!quizView.completed) {
    const answered = quizView.questions.filter((question) =>
      String(quizView.answers[question.id] ?? "").trim()
    ).length;
    percent = (answered / total) * 100;
  }
  $("#quizModalBar").style.width = `${percent}%`;
  $("#quizRing").style.setProperty("--p", percent);
  $("#quizRingText").textContent = `${Math.round(percent)}%`;
}

function syncQuizStepButtons() {
  const total = quizView.questions.length;
  $("#quizPrev").disabled = quizView.index <= 0;
  $("#quizNext").disabled = total === 0 || quizView.index >= total - 1;
}

function renderQuizQuestion() {
  const question = quizView.questions[quizView.index];
  if (!question) return;
  const total = quizView.questions.length;
  const labels = {
    single: "单选题", multiple: "多选题", judgement: "判断题",
    completion: "填空题", shortanswer: "简答题",
  };
  $("#quizIndex").textContent = `${quizView.index + 1} / ${total}`;
  $("#quizModalBar").style.width = `${((quizView.index + 1) / total) * 100}%`;
  $("#quizMeta").textContent = `${labels[question.type] || question.type} · 共 ${total} 题`;
  updateQuizProgress();
  const host = $("#quizQuestion");
  host.innerHTML = "";
  if (quizView.completed) {
    const banner = document.createElement("div");
    banner.className = "quiz-done-banner";
    banner.textContent = quizView.score != null
      ? `该测验已完成，得分 ${quizView.score} 分。以下为题目回顾，不能再次提交。`
      : "该测验已完成，以下为题目回顾，不能再次提交。";
    host.appendChild(banner);
  }
  const title = document.createElement("h4");
  title.textContent = `${quizView.index + 1}. ${question.title}`;
  host.appendChild(title);
  const current = quizView.answers[question.id] || "";

  const addChoice = (value, text) => {
    const label = document.createElement("label");
    label.className = "quiz-option" + (current.includes(value) ? " selected" : "");
    const input = document.createElement("input");
    input.type = question.type === "multiple" ? "checkbox" : "radio";
    input.name = "quizOption";
    input.value = value;
    input.checked = current.includes(value);
    input.addEventListener("change", () => {
      syncQuizAnswer();
      quizLog("info", `第 ${quizView.index + 1} 题 选择 ${value}`);
      renderQuizQuestion();
    });
    const span = document.createElement("span");
    span.textContent = text;
    label.append(input, span);
    host.appendChild(label);
  };

  if (question.type === "judgement") {
    addChoice("true", "正确");
    addChoice("false", "错误");
  } else if (question.type === "completion" || question.type === "shortanswer" || !question.options.length) {
    const area = document.createElement("textarea");
    area.className = "quiz-textarea";
    area.placeholder = "输入答案…";
    area.value = current;
    area.addEventListener("input", () => {
      quizView.answers[question.id] = area.value;
      updateQuizProgress();
    });
    area.addEventListener("change", () => {
      quizLog("info", `第 ${quizView.index + 1} 题 已填写`);
    });
    host.appendChild(area);
  } else {
    question.options.forEach((text, index) => addChoice(quizOptionLetter(text, index), text));
  }
  syncQuizStepButtons();
}

function quizLog(level, text) {
  const host = $("#quizConsole");
  const empty = $("#quizConsoleEmpty");
  if (empty) empty.remove();
  const line = document.createElement("div");
  line.className = `line ${level || "info"}`;
  const time = document.createElement("span");
  time.className = "t";
  time.textContent = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  const message = document.createElement("span");
  message.className = "m";
  message.textContent = text;
  line.append(time, message);
  host.appendChild(line);
  host.scrollTop = host.scrollHeight;
}

function markQuizPassed(jobid) {
  const item = (state.quizItems || []).find((quiz) => quiz.jobid === jobid);
  if (item) item.passed = true;
  const row = document.querySelector(`.chapter-item[data-jobid="${CSS.escape(jobid)}"]`);
  if (row) {
    row.classList.add("finished");
    row.dataset.passed = "1";
    const pill = row.querySelector(".pill");
    if (pill) pill.textContent = "已完成";
    const action = row.querySelector(".quiz-solve");
    if (action) action.textContent = "回顾";
    applyQuizFilter();
  }
  updateOverallProgress();
}

async function openQuiz(item) {
  if (quizView.loading) return;
  quizView.loading = true;
  try {
    quizLog("info", `打开测验：${item.name}`);
    const data = await api(
      `/api/quiz/detail?course_index=${item.course_index}` +
      `&point_id=${encodeURIComponent(item.point_id)}&jobid=${encodeURIComponent(item.jobid)}`
    );
    quizView.item = item;
    quizView.questions = data.questions || [];
    quizView.answers = {};
    quizView.index = 0;
    if (!quizView.questions.length) throw new Error("没有读取到题目");
    quizView.completed = Boolean(data.completed);
    quizView.score = data.score;
    $("#quizActiveState").textContent = quizView.completed
      ? (data.score != null ? `已完成 ${data.score} 分` : "已完成")
      : "作答中";
    if (quizView.completed) {
      markQuizPassed(item.jobid);
      quizLog("warn", `该测验已完成${data.score != null ? `，得分 ${data.score} 分` : ""}，仅供查看`);
      toast(`该测验已完成${data.score != null ? `：${data.score} 分` : ""}`, "warn");
    }
    $("#quizSubmit").disabled = quizView.completed;
    $("#quizAi").disabled = quizView.completed;
    quizLog("ok", `已加载 ${quizView.questions.length} 道题` + (data.encrypted ? "，字体已解码" : ""));
    $("#quizTitle").textContent = item.name;
    $("#quizList").hidden = true;
    $("#quizActive").hidden = false;
    $("#quizActiveName").textContent = item.name;
    $("#quizRunner").hidden = false;
    animate("#quizRunner", {
      opacity: [0, 1],
      y: [10, 0],
      duration: 300,
      ease: "out(3)",
    });
    $("#quizRunner").scrollIntoView({ behavior: "smooth", block: "start" });
    renderIcons();
    renderQuizQuestion();
  } catch (error) {
    quizLog("error", error.message);
    toast(error.message, "error");
  } finally {
    quizView.loading = false;
  }
}

function closeQuiz() {
  syncQuizAnswer();
  if (quizView.item) quizLog("info", "返回测验列表");
  $("#quizRunner").hidden = true;
  $("#quizActive").hidden = true;
  $("#quizList").hidden = false;
  $("#quizActiveName").textContent = "";
}

function quizStep(delta) {
  syncQuizAnswer();
  const next = quizView.index + delta;
  if (next < 0 || next >= quizView.questions.length) return;
  quizView.index = next;
  renderQuizQuestion();
}

async function toggleQuizSolveAll() {
  if (state.quizRunning) {
    try {
      await api("/api/quiz/stop", postJson({}));
      toast("已请求停止批量作答", "warn");
    } catch (error) {
      toast(error.message, "error");
    }
    return;
  }
  if (!state.selected.size) return toast("先在「刷课」页勾选课程", "warn");
  const pending = (state.quizItems || []).filter((item) => !item.passed).length;
  if (!pending) return toast("没有待作答的章节测验", "warn");
  const ok = window.confirm(
    `将用 AI 依次作答 ${pending} 个未完成的章节测验，并直接交卷。\n交卷后不能修改，确定继续吗？`
  );
  if (!ok) return;
  const button = $("#quizSolveAll");
  button.disabled = true;
  try {
    await api("/api/quizzes/solve-all", postJson({ indices: [...state.selected] }));
    quizSince = 0;
    quizWasRunning = true;
    state.quizLoaded = false;
    pollQuiz();
    toast(`开始批量作答：${pending} 个测验`, "info");
  } catch (error) {
    toast(error.message, "error");
  } finally {
    button.disabled = false;
  }
}

async function aiFillQuestion() {
  const question = quizView.questions[quizView.index];
  if (!question) return;
  const button = $("#quizAi");
  button.disabled = true;
  try {
    quizLog("info", `AI 作答第 ${quizView.index + 1} 题…`);
    const data = await api("/api/quiz/ai", postJson({ questions: [question] }));
    quizView.answers[question.id] = data.answers?.[question.id] || "";
    quizLog("ok", `→ ${quizView.answers[question.id] || "未给出答案"}`);
    renderQuizQuestion();
  } catch (error) {
    quizLog("error", error.message);
    toast(error.message, "error");
  } finally {
    button.disabled = false;
  }
}

async function submitQuizView() {
  syncQuizAnswer();
  const item = quizView.item;
  if (!item) return;
  const button = $("#quizSubmit");
  button.disabled = true;
  try {
    quizLog("info", "提交测验答案…");
    const data = await api("/api/quiz/submit", postJson({
      course_index: item.course_index,
      point_id: item.point_id,
      jobid: item.jobid,
      answers: quizView.answers,
    }));
    const submitted = Boolean(data.submitted);
    const saved = Boolean(data.saved);
    const resultText = submitted
      ? `已提交 ${data.count} 题${data.missing ? `，${data.missing} 题未答` : ""}`
      : saved
        ? `已暂存 ${data.count - (data.missing || 0)} 题，还有 ${data.missing || 0} 题未答（未交卷）`
        : `提交失败：${data.message || "未知错误"}`;
    quizLog(submitted ? "ok" : saved ? "warn" : "error", resultText);
    toast(resultText, submitted ? "ok" : "warn");
    if (submitted) {
      markQuizPassed(item.jobid);
      state.quizLoaded = true;
    }
    closeQuiz();
  } catch (error) {
    quizLog("error", error.message);
    toast(error.message, "error");
  } finally {
    button.disabled = false;
  }
}

/* ------------------------------------------------------------------ 考试 */
function hasExamAnswer(value) {
  if (Array.isArray(value)) return value.some((item) => String(item ?? "").trim());
  return Boolean(String(value ?? "").trim());
}

function examQuestion() {
  return state.examPaper ? state.examPaper.questions[state.examIndex] : null;
}

function persistExamAnswers() {
  if (!state.examPaper) return;
  try {
    localStorage.setItem(EXAM_STORAGE_KEY, JSON.stringify({
      exam_id: state.examPaper.exam_id,
      attempt_id: state.examPaper.attempt_id || "",
      fetched_at: state.examPaper.fetched_at,
      answers: state.examAnswers,
      cleared: [...state.examCleared],
    }));
  } catch {
    /* 隐私模式下忽略 */
  }
}

function restoreExamAnswers(paper) {
  try {
    const saved = JSON.parse(localStorage.getItem(EXAM_STORAGE_KEY) || "null");
    // 服务端重启会重建试卷并生成新 attempt_id；同一场考试仍应恢复本地未暂存答案。
    if (saved && saved.exam_id === paper.exam_id
        && saved.answers && typeof saved.answers === "object") {
      state.examAnswers = saved.answers;
      state.examCleared = new Set(Array.isArray(saved.cleared) ? saved.cleared : []);
    }
  } catch {
    /* 忽略损坏的本地快照 */
  }
}

function clearExamAnswers() {
  try {
    localStorage.removeItem(EXAM_STORAGE_KEY);
  } catch {
    /* 忽略 */
  }
}

async function loadExams(force = false) {
  const host = $("#examList");
  if (!state.selected.size) {
    state.examLoaded = false;
    state.exams = [];
    host.innerHTML = '<div class="chapter-note">先在「刷课」页勾选课程，再回到这里刷新考试。</div>';
    return;
  }
  const token = ++state.examLoadToken;
  const selectionKey = quizSelectionKeyString();
  const button = $("#examRefresh");
  button.disabled = true;
  host.innerHTML = '<div class="chapter-note">正在读取考试…</div>';
  try {
    const indices = [...state.selected].join(",");
    const data = await api(`/api/exams?indices=${indices}&refresh=${force ? 1 : 0}`);
    if (token !== state.examLoadToken || selectionKey !== quizSelectionKeyString()) {
      return;
    }
    state.exams = data.exams || [];
    state.examLoaded = true;
    renderExamList();
    if ((data.errors || []).length) {
      toast(data.errors.join("；"), "warn");
    } else if (force) {
      toast(`已读取 ${state.exams.length} 场考试`, "ok");
    }
  } catch (error) {
    if (error.status !== 401) toast(error.message, "error");
    host.innerHTML = '<div class="chapter-note">读取失败，点右上角「刷新考试」重试。</div>';
  } finally {
    if (token === state.examLoadToken) button.disabled = false;
  }
}

function renderExamList() {
  const host = $("#examList");
  host.innerHTML = "";
  const query = state.examQuery.toLowerCase();
  const items = state.exams.filter((item) => {
    if (state.examFilter === "pending" && item.completed) return false;
    if (state.examFilter === "done" && !item.completed) return false;
    return !query || `${item.course} ${item.title}`.toLowerCase().includes(query);
  });
  if (!items.length) {
    const note = document.createElement("div");
    note.className = "chapter-note";
    note.textContent = state.exams.length ? "没有匹配的考试" : "没有读取到课程考试";
    host.appendChild(note);
    return;
  }
  items.forEach((item) => {
    const row = document.createElement("div");
    row.className = "chapter-item exam-item" + (item.completed ? " finished" : "");
    const dot = document.createElement("span");
    dot.className = "dot";
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = `${item.course} · ${item.title}`;
    const expire = document.createElement("span");
    expire.className = "exam-expire";
    expire.textContent = item.expire || "";
    const pill = document.createElement("span");
    pill.className = "pill";
    pill.textContent = item.status || (item.completed ? "已完成" : "未交");
    if (item.completed && (item.score !== null && item.score !== undefined)) {
      const score = document.createElement("span");
      score.className = "exam-score";
      score.textContent = `本次 ${item.score} 分`;
      score.title = item.final_score !== null && item.final_score !== undefined
        ? `最终成绩 ${item.final_score} 分` : "";
      row.append(dot, name, score, expire, pill);
    } else {
      row.append(dot, name, expire, pill);
    }
    if (item.completed && item.retake_allowed) {
      const retake = document.createElement("span");
      retake.className = "exam-retake";
      retake.textContent = `重考 ${item.retake_used || 0}/${item.retake_allowed}`;
      row.appendChild(retake);
    } else if (item.retake_ready) {
      const retake = document.createElement("span");
      retake.className = "exam-retake";
      retake.textContent = "可重考";
      row.appendChild(retake);
    }
    const action = document.createElement("button");
    action.type = "button";
    action.className = "btn tiny ghost quiz-solve";
    const active = state.examPaper && state.examPaper.exam_id === item.exam_id;
    const canRetake = item.completed && (item.retake_left || 0) > 0;
    action.textContent = canRetake ? "重考" : item.completed ? "已完成" : active ? "继续" : "开始";
    action.disabled = state.examStarting || state.retaking || Boolean(state.examPaper && !active)
      || (item.completed && !canRetake);
    action.title = canRetake
      ? `可重考 ${item.retake_left} 次`
      : item.completed
        ? "该考试已完成，且没有剩余重考次数"
        : state.examPaper && !active
          ? "请先完成当前考试"
          : "";
    action.addEventListener("click", (event) => {
      event.stopPropagation();
      if (canRetake) {
        restartExam(item);
        return;
      }
      if (item.completed) return;
      if (state.examPaper) {
        if (state.examPaper.exam_id === item.exam_id) resumeExamRunner();
        else toast("请先完成当前考试", "warn");
        return;
      }
      openExam(item);
    });
    if (!item.completed) {
      const auto = document.createElement("button");
      auto.type = "button";
      auto.className = "btn tiny ghost exam-auto";
      auto.textContent = "自动";
      auto.title = "内置浏览器自动作答并交卷（AI）";
      auto.disabled = state.examAutoRunning || state.examStarting || state.retaking;
      auto.addEventListener("click", (event) => {
        event.stopPropagation();
        startExamAuto(item);
      });
      row.appendChild(auto);
    }
    row.appendChild(action);
    host.appendChild(row);
  });
  renderIcons();
}

let examAutoSince = 0;
let examAutoTimer = null;

function appendExamAutoLogs(logs) {
  const host = $("#examAutoConsole");
  if (!host) return;
  const empty = $("#examAutoConsoleEmpty");
  if (empty) empty.remove();
  const fragment = document.createDocumentFragment();
  logs.forEach((log) => {
    const line = document.createElement("div");
    line.className = `line ${log.level || "info"}`;
    const time = document.createElement("span");
    time.className = "t";
    time.textContent = log.time || "";
    const message = document.createElement("span");
    message.className = "msg";
    message.textContent = log.text || "";
    line.append(time, message);
    fragment.appendChild(line);
  });
  host.appendChild(fragment);
  host.scrollTop = host.scrollHeight;
}

async function pollExamAuto() {
  window.clearTimeout(examAutoTimer);
  try {
    const data = await api(`/api/exam/auto/status?since=${examAutoSince}`);
    const logs = data.logs || [];
    if (logs.length) {
      examAutoSince = logs[logs.length - 1].seq;
      appendExamAutoLogs(logs);
    }
    const percent = Math.max(0, Math.min(100, Number(data.percent) || 0));
    $("#examPhase").textContent = data.running ? "自动作答" : "已结束";
    $("#examPct").textContent = `${percent.toFixed(2)}%`;
    $("#examProgressBar").style.width = `${percent}%`;
    if (data.current) $("#examCurrent").textContent = data.current;
    if (data.running) {
      examAutoTimer = window.setTimeout(pollExamAuto, 800);
      return;
    }
    state.examAutoRunning = false;
    const summary = data.summary || {};
    if (summary.message) {
      toast(summary.message, summary.submitted ? "ok" : "warn");
    }
    state.examLoaded = false;
    loadExams(true);
  } catch {
    examAutoTimer = window.setTimeout(pollExamAuto, 1500);
  }
}

async function startExamAuto(item) {
  if (state.examAutoRunning) return toast("自动考试正在运行", "warn");
  const ok = window.confirm(
    `自动考试会立刻对「${item.title}」开考（60 分钟计时），由 AI 在软件内置浏览器里作答并交卷。\n` +
    "中途请勿关闭软件。确定开始吗？"
  );
  if (!ok) return;
  try {
    await api("/api/exam/auto", postJson({
      course_index: item.course_index,
      exam_id: item.exam_id,
    }));
    state.examAutoRunning = true;
    examAutoSince = 0;
    $("#examAutoConsole").innerHTML = "";
    pollExamAuto();
    toast("自动考试已启动", "info");
  } catch (error) {
    toast(error.message, "error");
  }
}

async function restartExam(item) {
  if (state.retaking || state.examStarting) return;
  const left = item.retake_left || 0;
  const ok = window.confirm(
    `重考「${item.title}」会消耗 1 次机会（剩余 ${left} 次），确定吗？`
  );
  if (!ok) return;
  state.retaking = true;
  renderExamList();
  try {
    const data = await api("/api/exam/retake", postJson({
      course_index: item.course_index,
      exam_id: item.exam_id,
    }));
    toast(data.message || "重考已复位，正在进入考试…", "ok");
    state.examLoaded = false;
    // 复位成功就直接进考试，避免列表还是「待重考」时反复点重考
    await openExam({ ...item, completed: false }, { skipConfirm: true });
  } catch (error) {
    toast(error.message, "error");
  } finally {
    state.retaking = false;
    renderExamList();
  }
}

async function openExam(item, options = {}) {
  if (state.examPaper || state.examStarting) {
    toast("请先完成当前考试", "warn");
    return;
  }
  const generation = state.authGeneration;
  state.examStarting = true;
  renderExamList();
  try {
    const cover = await api(
      `/api/exam/cover?course_index=${item.course_index}` +
      `&exam_id=${encodeURIComponent(item.exam_id)}`
    );
    if (generation !== state.authGeneration) return;
    if (cover.completed) {
      toast(cover.message || "该考试已完成", "warn");
      state.examLoaded = false;
      return;
    }
    if (cover.need_face) {
      toast("该考试要求人脸识别，本地无法处理，请用学习通客户端完成", "warn");
      return;
    }
    if (cover.need_captcha) {
      toast("该考试有人机验证，进入时会尝试自动完成", "warn");
    }
    let code = "";
    if (cover.need_code) {
      const input = window.prompt("该考试需要考试码，请输入：", "");
      if (input === null) return;
      code = input.trim();
      if (!code) return toast("未填写考试码", "warn");
    }
    if (generation !== state.authGeneration) return;
    const title = cover.title || item.title;
    const captchaNote = cover.need_captcha
      ? "\n该考试需要人机验证，软件会尝试自动完成；如果失败会提示重试。"
      : "";
    if (!options.skipConfirm
        && !window.confirm(`打开「${title}」会立即开始计时，确定进入考试吗？${captchaNote}`)) return;
    const data = await api("/api/exam/start", postJson({
      course_index: item.course_index,
      exam_id: item.exam_id,
      code,
    }));
    if (generation !== state.authGeneration) return;
    startExamRunner(data.paper, item);
  } catch (error) {
    if (error.status !== 401) toast(error.message, "error");
  } finally {
    state.examStarting = false;
    renderExamList();
  }
}

function startExamRunner(paper, item) {
  state.examPaper = paper;
  if (paper.partial) {
    toast("这是分页试卷：软件内只能读到第 1 页，整卷请在网页端完成", "warn");
  }
  state.examAnswers = {};
  state.examCleared = new Set();
  restoreExamAnswers(paper);
  state.examSavedIds = new Set(paper.saved || []);
  state.examUnsupported = paper.questions.filter(
    (question) => !["0", "1", "2", "3", "4"].includes(String(question.type_code))
  ).length;
  state.examIndex = 0;
  state.examSubmitting = false;
  $("#examRunner").hidden = false;
  $("#examActive").hidden = true;
  $("#examTitle").textContent = paper.title;
  $("#examMeta").textContent = `${item.course} · 共 ${paper.questions.length} 题`;
  $("#examSubmit").disabled = false;
  $("#examSubmit").textContent = "交卷";
  $("#examHint").textContent = state.examUnsupported
    ? `注意：本卷有 ${state.examUnsupported} 道特殊题型（连线/排序/资料题等），可能需要学习通客户端完成。`
    : "交卷前请确认所有题目；主观题按自己的理解作答。";
  $("#examActiveTimer").textContent = "--:--";
  $("#examActiveTimer").classList.remove("danger");
  state.examDeadline = Number(paper.deadline) > 0
    ? Number(paper.deadline) * 1000
    : paper.remain_time > 0
      ? paper.fetched_at * 1000 + paper.remain_time * 1000
      : 0;
  persistExamAnswers();
  // 必须先渲染题目，计时器归零时才不会从空 DOM 覆盖恢复的答案。
  renderExamQuestion();
  renderExamSheet();
  renderExamList();
  startExamTimer();
  $("#examRunner").scrollIntoView({ behavior: "smooth", block: "start" });
}

function resumeExamRunner() {
  if (!state.examPaper) return;
  $("#examRunner").hidden = false;
  $("#examActive").hidden = true;
  renderExamQuestion();
  renderExamSheet();
  $("#examRunner").scrollIntoView({ behavior: "smooth", block: "start" });
}

function closeExamRunner() {
  if (!state.examPaper) return;
  syncExamAnswer();
  persistExamAnswers();
  const current = examQuestion();
  if (current) saveExamAnswer(current);
  $("#examRunner").hidden = true;
  $("#examActive").hidden = false;
  $("#examActiveName").textContent = state.examPaper.title;
  renderExamList();
}

function startExamTimer() {
  stopExamTimer();
  const tick = () => {
    const timer = $("#examTimer");
    const activeTimer = $("#examActiveTimer");
    const setText = (text, danger = false) => {
      timer.textContent = text;
      if (activeTimer) activeTimer.textContent = text;
      timer.classList.toggle("danger", danger);
      if (activeTimer) activeTimer.classList.toggle("danger", danger);
    };
    if (!state.examPaper) return;
    if (!state.examDeadline) {
      setText("不限时");
      return;
    }
    const left = Math.max(0, Math.round((state.examDeadline - Date.now()) / 1000));
    const minutes = Math.floor(left / 60);
    const seconds = left % 60;
    setText(
      `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`,
      left <= 300,
    );
    if (left <= 0) {
      setText("时间到", true);
      stopExamTimer();
      if (!state.examSubmitting) {
        toast("考试时间到，正在自动交卷…", "warn");
        submitExam(true);
      }
    }
  };
  tick();
  state.examTimer = window.setInterval(tick, 1000);
}

function stopExamTimer() {
  if (state.examTimer) {
    window.clearInterval(state.examTimer);
    state.examTimer = null;
  }
}

function syncExamAnswer() {
  const question = examQuestion();
  if (!question) return;
  const host = $("#examQuestion");
  let value = "";
  if (question.type === "completion") {
    const areas = [...host.querySelectorAll("textarea[data-blank]")];
    const values = areas.map((area) => area.value);
    value = values.some((item) => item.trim()) ? values : "";
  } else if (question.type === "multiple") {
    const checked = [...host.querySelectorAll("input:checked")].map((item) => item.value).sort();
    value = checked.length ? checked.join("") : "";
  } else if (question.type === "single" || question.type === "judgement") {
    const checked = host.querySelector("input:checked");
    value = checked ? checked.value : "";
  } else {
    const area = host.querySelector("textarea");
    value = area ? area.value : "";
  }
  const previous = state.examAnswers[question.id];
  if (hasExamAnswer(previous) && !hasExamAnswer(value)) {
    state.examCleared.add(question.id);
  } else if (hasExamAnswer(value)) {
    state.examCleared.delete(question.id);
  }
  state.examAnswers[question.id] = value;
  persistExamAnswers();
}

function syncExamStepButtons() {
  const total = state.examPaper ? state.examPaper.questions.length : 0;
  $("#examPrev").disabled = state.examIndex <= 0;
  $("#examNext").disabled = total === 0 || state.examIndex >= total - 1;
}

function renderExamQuestion() {
  const paper = state.examPaper;
  if (!paper) return;
  const question = paper.questions[state.examIndex];
  if (!question) return;
  const total = paper.questions.length;
  const labels = {
    single: "单选题", multiple: "多选题", judgement: "判断题",
    completion: "填空题", shortanswer: "简答 / 主观题",
  };
  $("#examIndex").textContent = `${state.examIndex + 1} / ${total}`;
  $("#examBar").style.width = `${((state.examIndex + 1) / total) * 100}%`;
  $("#examMeta").textContent = `${labels[question.type] || question.type} · 共 ${total} 题`;
  const host = $("#examQuestion");
  host.innerHTML = "";
  const title = document.createElement("h4");
  title.textContent = `${state.examIndex + 1}. ${question.title}`;
  host.appendChild(title);
  const current = state.examAnswers[question.id] ?? "";
  const selected = (() => {
    if (Array.isArray(current)) return [];
    return String(current || "");
  })();

  const addOption = (value, text) => {
    const label = document.createElement("label");
    label.className = "quiz-option" + (selected.includes(value) ? " selected" : "");
    const input = document.createElement("input");
    input.type = question.type === "multiple" ? "checkbox" : "radio";
    input.name = "examOption";
    input.value = value;
    input.checked = selected.includes(value);
    input.addEventListener("change", () => {
      syncExamAnswer();
      renderExamQuestion();
    });
    const span = document.createElement("span");
    span.textContent = text;
    label.append(input, span);
    host.appendChild(label);
  };

  if (question.type === "judgement") {
    addOption("true", "正确");
    addOption("false", "错误");
  } else if (question.type === "completion") {
    const values = Array.isArray(current) ? current : [current];
    const blanks = question.blanks && question.blanks.length ? question.blanks : ["第1空"];
    blanks.forEach((labelText, index) => {
      const label = document.createElement("label");
      label.className = "field exam-blank";
      const span = document.createElement("span");
      span.textContent = labelText || `第${index + 1}空`;
      const area = document.createElement("textarea");
      area.dataset.blank = String(index);
      area.rows = 2;
      area.value = values[index] || "";
      area.placeholder = "填写答案…";
      area.addEventListener("input", () => {
        syncExamAnswer();
        renderExamSheet();
        updateExamProgress();
      });
      label.append(span, area);
      host.appendChild(label);
    });
  } else if (question.type === "shortanswer" || !question.options.length) {
    const area = document.createElement("textarea");
    area.className = "quiz-textarea";
    area.placeholder = "输入答案…";
    area.value = String(current || "");
    area.addEventListener("input", () => {
      const next = area.value;
      if (!hasExamAnswer(next) && state.examSavedIds.has(question.id)) {
        state.examCleared.add(question.id);
      } else if (hasExamAnswer(next)) {
        state.examCleared.delete(question.id);
      }
      state.examAnswers[question.id] = next;
      persistExamAnswers();
      renderExamSheet();
      updateExamProgress();
    });
    host.appendChild(area);
  } else {
    question.options.forEach((option) => addOption(option.key, option.text));
  }
  renderExamSheet();
  updateExamProgress();
  syncExamStepButtons();
}

function renderExamSheet() {
  const host = $("#examSheet");
  const paper = state.examPaper;
  host.innerHTML = "";
  if (!paper) return;
  paper.questions.forEach((question, index) => {
    const cell = document.createElement("button");
    cell.type = "button";
    cell.className = "exam-sheet-cell";
    if (index === state.examIndex) cell.classList.add("current");
    if (hasExamAnswer(state.examAnswers[question.id])) cell.classList.add("answered");
    cell.textContent = String(index + 1);
    cell.addEventListener("click", async () => {
      syncExamAnswer();
      const current = examQuestion();
      if (current) await saveExamAnswer(current);
      state.examIndex = index;
      renderExamQuestion();
    });
    host.appendChild(cell);
  });
  const answered = paper.questions.filter((question) => hasExamAnswer(state.examAnswers[question.id])).length;
  $("#examAnswered").textContent = `${answered} / ${paper.questions.length}`;
}

function updateExamProgress() {
  const paper = state.examPaper;
  if (!paper) return;
  const total = paper.questions.length || 1;
  const answered = paper.questions.filter((question) => hasExamAnswer(state.examAnswers[question.id])).length;
  const percent = (answered / total) * 100;
  $("#examPct").textContent = `${percent.toFixed(2)}%`;
  $("#examProgressBar").style.width = `${percent}%`;
  $("#examPhase").textContent = "作答中";
  $("#examCurrent").textContent = `已答 ${answered} / ${paper.questions.length} 题`;
  $("#examRing").style.setProperty("--p", percent);
  $("#examRingText").textContent = `${Math.round(percent)}%`;
}

async function saveExamAnswer(question) {
  if (!state.examPaper || !question) return true;
  const answer = state.examAnswers[question.id] ?? "";
  const cleared = state.examCleared.has(question.id);
  if (!hasExamAnswer(answer) && !cleared) return true;
  try {
    const data = await api("/api/exam/answer", postJson({
      exam_id: state.examPaper.exam_id,
      question_id: question.id,
      answer,
    }));
    if (data.saved) state.examSavedIds.add(question.id);
    if (Array.isArray(data.saved_ids)) {
      state.examSavedIds = new Set(data.saved_ids);
    }
    return true;
  } catch (error) {
    if (error.status !== 401) {
      toast(`第 ${state.examIndex + 1} 题暂存失败：${error.message}`, "warn");
    }
    return false;
  }
}

async function examStep(delta) {
  const paper = state.examPaper;
  if (!paper) return;
  syncExamAnswer();
  const current = examQuestion();
  if (current) await saveExamAnswer(current);
  const next = state.examIndex + delta;
  if (next < 0 || next >= paper.questions.length) return;
  state.examIndex = next;
  renderExamQuestion();
}

async function aiFillExamQuestion() {
  const question = examQuestion();
  if (!question || state.examSubmitting) return;
  const button = $("#examAi");
  button.disabled = true;
  try {
    const payload = {
      id: question.id,
      type: question.type,
      title: question.title,
      options: (question.options || []).map((option) => `${option.key}. ${option.text}`),
    };
    toast("AI 正在作答这一题…", "info");
    const data = await api("/api/quiz/ai", postJson({ questions: [payload] }));
    const answer = String(data.answers?.[question.id] ?? "");
    if (question.type === "completion") {
      const parts = answer.split(/[|\n]/).map((item) => item.trim()).filter(Boolean);
      state.examAnswers[question.id] = parts.length ? parts : [answer];
    } else {
      state.examAnswers[question.id] = answer;
    }
    persistExamAnswers();
    await saveExamAnswer(question);
    renderExamQuestion();
  } catch (error) {
    if (error.status !== 401) toast(error.message, "error");
  } finally {
    button.disabled = false;
  }
}

async function aiFillExamAll() {
  const paper = state.examPaper;
  if (!paper || state.examSubmitting) return;
  const button = $("#examAiAll");
  button.disabled = true;
  try {
    toast(`AI 正在作答 ${paper.questions.length} 道题…`, "info");
    const data = await api("/api/exam/ai-all", postJson({ exam_id: paper.exam_id }));
    const answers = data.answers || {};
    let filled = 0;
    paper.questions.forEach((question) => {
      const raw = answers[question.id];
      if (raw === undefined) return;
      const value = String(raw);
      if (question.type === "completion") {
        const parts = value.split(/[|\n]/).map((item) => item.trim()).filter(Boolean);
        state.examAnswers[question.id] = parts.length ? parts : [value];
      } else {
        state.examAnswers[question.id] = value;
      }
      filled += 1;
    });
    persistExamAnswers();
    renderExamQuestion();
    renderExamSheet();
    updateExamProgress();
    const failed = Number(data.failed) || 0;
    toast(
      `AI 已作答 ${filled} / ${paper.questions.length} 题` + (failed ? `，${failed} 题失败` : ""),
      failed ? "warn" : "ok"
    );
  } catch (error) {
    if (error.status !== 401) toast(error.message, "error");
  } finally {
    button.disabled = false;
  }
}

async function submitExam(force = false) {
  const paper = state.examPaper;
  if (!paper || state.examSubmitting) return;
  if (!force) syncExamAnswer();
  const button = $("#examSubmit");
  const missing = paper.questions.filter((question) => !hasExamAnswer(state.examAnswers[question.id])).length;
  if (!force && button.dataset.confirm !== "1") {
    button.dataset.confirm = "1";
    const extra = state.examUnsupported ? ` · ${state.examUnsupported} 特殊题型` : "";
    button.textContent = missing
      ? `确认交卷（${missing} 题未答${extra}）`
      : `确认交卷${extra}`;
    toast("再点一次确认交卷；交卷后不能再修改", "warn");
    window.setTimeout(() => {
      if (state.examPaper && !state.examSubmitting) {
        button.dataset.confirm = "";
        button.textContent = "交卷";
      }
    }, 6000);
    return;
  }
  button.dataset.confirm = "";
  button.disabled = true;
  state.examSubmitting = true;
  button.textContent = "交卷中…";
  try {
    const total = paper.questions.length;
    let saved = 0;
    for (const question of paper.questions) {
      const answer = state.examAnswers[question.id];
      if (!hasExamAnswer(answer) && !state.examCleared.has(question.id)) continue;
      saved += 1;
      button.textContent = `交卷中… ${saved}/${total}`;
      await api("/api/exam/answer", postJson({
        exam_id: paper.exam_id,
        question_id: question.id,
        answer: answer ?? "",
      }));
      state.examSavedIds.add(question.id);
    }
    button.textContent = "正在交卷…";
    const data = await api("/api/exam/submit", postJson({
      exam_id: paper.exam_id,
      pre_saved: true,
    }));
    toast(`已交卷：保存 ${data.saved || saved || 0} 题`, "ok");
    stopExamTimer();
    clearExamAnswers();
    state.examPaper = null;
    state.examAnswers = {};
    state.examSubmitting = false;
    state.examSavedIds.clear();
    state.examCleared.clear();
    state.examUnsupported = 0;
    $("#examRunner").hidden = true;
    $("#examActive").hidden = true;
    $("#examTimer").textContent = "--:--";
    $("#examTimer").classList.remove("danger");
    $("#examActiveTimer").textContent = "--:--";
    $("#examActiveTimer").classList.remove("danger");
    $("#examSheet").innerHTML = "";
    $("#examAnswered").textContent = "0 / 0";
    $("#examPct").textContent = "0.00%";
    $("#examProgressBar").style.width = "0%";
    $("#examCurrent").textContent = "选择一场考试开始";
    $("#examPhase").textContent = "待命";
    $("#examRing").style.setProperty("--p", 0);
    $("#examRingText").textContent = "0%";
    state.examLoaded = false;
    loadExams(true);
  } catch (error) {
    state.examSubmitting = false;
    button.disabled = false;
    button.textContent = "交卷";
    if (error.status !== 401) toast(error.message, "error");
  }
}

const DEFAULT_AI_MODELS = ["deepseek-chat", "deepseek-reasoner"];
let aiModelOptions = [...DEFAULT_AI_MODELS];

function renderAiModelMenu(filter = "") {
  const menu = $("#aiModelMenu");
  menu.innerHTML = "";
  const keyword = filter.trim().toLowerCase();
  const matched = aiModelOptions.filter((name) => name.toLowerCase().includes(keyword));
  if (!matched.length) {
    const empty = document.createElement("div");
    empty.className = "combo-empty";
    empty.textContent = "没有匹配的模型，可直接输模型 ID";
    menu.appendChild(empty);
    return;
  }
  matched.forEach((name) => {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "combo-item";
    item.textContent = name;
    item.addEventListener("mousedown", (event) => {
      event.preventDefault();
      $("#aiModel").value = name;
      $("#aiModelMenu").hidden = true;
    });
    menu.appendChild(item);
  });
}

function openAiModelMenu(showAll = false) {
  $("#aiModelMenu").hidden = false;
  renderAiModelMenu(showAll ? "" : $("#aiModel").value);
}

function populateAiModels(models, selected) {
  aiModelOptions = Array.from(new Set([...(models || []), ...DEFAULT_AI_MODELS])).filter(Boolean);
  $("#aiModel").value = selected || aiModelOptions[0] || "";
  renderAiModelMenu();
}

function setAiEffort(value) {
  state.aiEffort = value || "";
  $$(".effort-btn").forEach((button) => {
    button.classList.toggle("active", (button.dataset.effort || "") === state.aiEffort);
  });
}

async function loadAiConfig() {
  try {
    const data = await api("/api/ai/config");
    $("#aiBase").value = data.base_url || "https://api.deepseek.com";
    populateAiModels(DEFAULT_AI_MODELS, data.model);
    setAiEffort(data.reasoning_effort || "");
    $("#aiKey").placeholder = data.has_key ? "已保存，留空表示不修改" : "sk-...";
    if (data.has_key) {
      try {
        const list = await api("/api/ai/models");
        populateAiModels([...(list.models || []), ...DEFAULT_AI_MODELS], data.model);
      } catch {
        /* 拉不到就先用官方两个 */
      }
    }
  } catch {
    /* 忽略 */
  }
}

async function saveAiConfig() {
  const model = $("#aiModel").value.trim() || "deepseek-chat";
  const payload = {
    base_url: $("#aiBase").value.trim() || "https://api.deepseek.com",
    model,
    reasoning_effort: state.aiEffort,
  };
  const key = $("#aiKey").value.trim();
  if (key) payload.api_key = key;
  try {
    await api("/api/ai/config", postJson(payload));
    $("#aiKey").value = "";
    $("#aiKey").placeholder = "已保存，留空表示不修改";
    $("#aiStatus").textContent = "已保存";
    toast("AI 配置已保存", "ok");
  } catch (error) {
    $("#aiStatus").textContent = "";
    toast(error.message, "error");
  }
}

async function testAiConfig() {
  const button = $("#aiTestBtn");
  button.disabled = true;
  $("#aiStatus").textContent = "正在测试…";
  try {
    const data = await api("/api/ai/test", postJson({}));
    $("#aiStatus").textContent = `连接正常：${data.reply}（${data.model}）`;
    toast("AI 接口连接正常", "ok");
  } catch (error) {
    $("#aiStatus").textContent = error.message;
    toast(error.message, "error");
  } finally {
    button.disabled = false;
  }
}

async function loadAutoLogin() {
  try {
    const data = await api("/api/session/saved");
    $("#autoLoginToggle").checked = Boolean(data.saved);
    $("#autoLoginState").textContent = data.saved ? "已开启" : "已关闭";
  } catch {
    /* 忽略 */
  }
}

async function loadGraphics() {
  try {
    const data = await api("/api/graphics");
    const safe = Boolean(data.safe);
    $("#graphicsCompatToggle").checked = safe;
    $("#graphicsCompatState").textContent = safe ? "兼容模式" : "硬件加速";
  } catch {
    /* 忽略读取失败，保留默认显示 */
  }
}

async function updateGraphics(enabled) {
  try {
    const data = await api("/api/graphics", postJson({ safe: enabled }));
    $("#graphicsCompatToggle").checked = Boolean(data.safe);
    $("#graphicsCompatState").textContent = data.safe ? "兼容模式" : "硬件加速";
    toast("图形设置已保存，重启软件后生效", "ok");
  } catch (error) {
    toast(error.message, "error");
    loadGraphics();
  }
}

async function updateAutoLogin(enabled) {
  try {
    const data = await api("/api/session/auto", postJson({ enabled }));
    $("#autoLoginToggle").checked = Boolean(data.saved);
    $("#autoLoginState").textContent = data.saved ? "已开启" : "已关闭";
    toast(data.saved ? "已开启自动登录" : "已关闭并清除保存的登录", "ok");
  } catch (error) {
    toast(error.message, "error");
    loadAutoLogin();
  }
}

async function clearSavedLogin() {
  try {
    await api("/api/session/clear", postJson({}));
    $("#autoLoginToggle").checked = false;
    $("#autoLoginState").textContent = "已关闭";
    toast("已清除保存的登录信息", "ok");
  } catch (error) {
    toast(error.message, "error");
  }
}

async function updateThemeChoice(choice) {
  state.theme = choice;
  try {
    localStorage.setItem(THEME_KEY, choice);
  } catch {
    /* 忽略 */
  }
  applyTheme();
}

/* ------------------------------------------------------------------ 基础 */
function renderIcons() {
  if (window.lucide && typeof window.lucide.createIcons === "function") {
    window.lucide.createIcons();
  }
}

let authLostAt = 0;

/* 会话失效时不整页刷新：直接退回登录视图，避免刷新后又判定已登录的死循环。 */
function handleAuthLost() {
  const now = Date.now();
  if (now - authLostAt < 2000) return;
  authLostAt = now;
  stopQrPolling();
  window.clearTimeout(quizPollTimer);
  quizWasRunning = false;
  quizSince = 0;
  state.running = false;
  state.user = "";
  state.authGeneration += 1;
  state.courses = [];
  state.selected.clear();
  state.chapterCache.clear();
  state.chapterCounts.clear();
  state.chapterUnits.clear();
  state.chapterDone.clear();
  state.chapterTotal.clear();
  state.quizItems = [];
  state.quizLoaded = false;
  state.quizScanning = false;
  state.quizSelectionKey = "";
  state.examLoadToken += 1;
  quizScanSince = 0;
  state.courseGeneration += 1;
  state.stats = { done: 0, failed: 0 };
  state.exams = [];
  state.examLoaded = false;
  state.examPaper = null;
  state.examAnswers = {};
  state.examSavedIds.clear();
  state.examCleared.clear();
  state.examUnsupported = 0;
  stopExamTimer();
  $("#examActiveTimer").textContent = "--:--";
  $("#examActiveTimer").classList.remove("danger");
  state.since = 0;
  state.percentShown = 0;
  setRunningUi(false);
  updateStats();
  $("#appView").hidden = true;
  $("#loginView").hidden = false;
  ["#userChip", "#diagnoseBtn", "#refreshBtn", "#logoutBtn"].forEach((selector) => {
    const node = $(selector);
    if (node) node.hidden = true;
  });
  $("#quizRunner").hidden = true;
  $("#quizActive").hidden = true;
  $("#quizList").hidden = false;
  $("#quizList").innerHTML = '<div class="chapter-note">还没有读取测验，点右上角「刷新测验」。</div>';
  $("#examRunner").hidden = true;
  $("#examActive").hidden = true;
  $("#examSheet").innerHTML = "";
  $("#examAnswered").textContent = "0 / 0";
  $("#console").innerHTML = '<div class="console-empty" id="consoleEmpty">暂无日志，开始刷课后这里会实时输出。</div>';
  $("#progressPct").textContent = "0.00%";
  $("#progressBar").style.width = "0%";
  $("#phaseLabel").textContent = "待命";
  $("#currentTask").textContent = "选择课程后点击「开始刷课」";
  $("#courseGrid").innerHTML = "";
  $("#courseEmpty").hidden = true;
  setView("brush");
  setMode("password", false);
  toast("登录已失效，请重新登录", "error");
}

async function api(path, options) {
  const response = await fetch(path, options);
  let data = {};
  try {
    data = await response.json();
  } catch {
    data = {};
  }
  if (response.status === 401) {
    handleAuthLost();
  }
  if (!response.ok || data.ok === false) {
    const error = new Error(data.error || `请求失败（${response.status}）`);
    error.status = response.status;
    throw error;
  }
  return data;
}

const postJson = (body) => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

function toast(message, type = "info") {
  const host = $("#toasts");
  const node = document.createElement("div");
  node.className = `toast ${type}`;
  const icon = document.createElement("span");
  icon.className = "toast-icon";
  icon.innerHTML = `<i data-lucide="${ICONS[type] || ICONS.info}"></i>`;
  const text = document.createElement("span");
  text.className = "toast-text";
  text.textContent = message;
  node.append(icon, text);
  host.appendChild(node);
  renderIcons();

  if (!prefersReduced) {
    animate(node, {
      x: [26, 0],
      opacity: [0, 1],
      duration: 460,
      ease: "out(3)",
    });
  }

  window.setTimeout(() => {
    if (prefersReduced) return node.remove();
    animate(node, {
      x: 18,
      opacity: 0,
      duration: 260,
      ease: "in(2)",
      onComplete: () => node.remove(),
    });
  }, 3800);
}

function fmtTime(seconds) {
  const total = Math.max(0, Math.round(seconds || 0));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return minutes ? `${minutes} 分 ${rest} 秒` : `${rest} 秒`;
}

/* ------------------------------------------------------------------ 启动 */
init();

async function init() {
  bindUi();
  renderIcons();
  restorePrefs();
  restoreTheme();
  setMode("password", false);
  ambientMotion();
  loadAiConfig();
  if (window.pywebview) setupDesktop();
  window.addEventListener("pywebviewready", setupDesktop);
  try {
    const session = await api("/api/session");
    if (session.logged_in) {
      state.authGeneration += 1;
      state.user = session.name;
      await enterApp(false);
      await loadCourses({ animate: true });
    } else {
      animateLoginIn();
    }
  } catch {
    animateLoginIn();
  } finally {
    $("#bootSplash").classList.add("hidden");
  }
  poll();
}

function ambientMotion() {
  if (prefersReduced) return;
  animate(".orb-1", {
    x: [0, 46], y: [0, 34], scale: [1, 1.09],
    duration: 17000, loop: true, alternate: true, ease: "inOutSine",
  });
  animate(".orb-2", {
    x: [0, -38], y: [0, 46], scale: [1, 1.06],
    duration: 21000, loop: true, alternate: true, ease: "inOutSine",
  });
  animate(".orb-3", {
    x: [0, 30], y: [0, -24], scale: [1, 1.12],
    duration: 24000, loop: true, alternate: true, ease: "inOutSine",
  });
}

function animateLoginIn() {
  if (prefersReduced) return;
  animate(".login-card", {
    y: [22, 0], opacity: [0, 1], duration: 900, ease: "out(3)",
  });
  animate(".eyebrow, .login-card h1, .login-sub", {
    y: [10, 0], opacity: [0, 1], duration: 700,
    delay: stagger(70, { start: 120 }), ease: "out(3)",
  });
  animate(".segmented, .login-card .field, .login-card .hint, #loginBtn, .foot-note", {
    y: [12, 0], opacity: [0, 1], duration: 620,
    delay: stagger(55, { start: 240 }), ease: "out(3)",
  });
}

function animateAppIn() {
  if (prefersReduced) return;
  const timeline = createTimeline({ defaults: { ease: "out(3)" } });
  timeline
    .add(".stats .stat", {
      y: [16, 0], opacity: [0, 1], duration: 620, delay: stagger(60),
    }, 0)
    .add(".courses-panel", { y: [20, 0], opacity: [0, 1], duration: 700 }, 100)
    .add(".control-panel", { x: [18, 0], opacity: [0, 1], duration: 700 }, 170)
    .add(".log-panel", { y: [20, 0], opacity: [0, 1], duration: 700 }, 240);
}

/* ------------------------------------------------------------------ 登录 */
function setMode(mode, animatePill = true) {
  state.mode = mode;
  $$(".seg").forEach((button) => {
    button.classList.toggle("active", button.dataset.mode === mode);
  });
  $$("[data-mode]").forEach((node) => {
    if (node.classList.contains("seg")) return;
    node.hidden = node.dataset.mode !== mode;
  });
  movePill(mode, animatePill);
  $("#loginBtn").hidden = mode === "qrcode";
  if (mode === "qrcode") startQrLogin();
  else stopQrPolling();
}

function movePill(mode, animatePill) {
  const pill = $("#segPill");
  const parent = pill.parentElement;
  const tabs = $$(".seg");
  const index = Math.max(0, tabs.findIndex((tab) => tab.dataset.mode === mode));
  const cell = (parent.clientWidth - 6) / tabs.length;
  const x = index * cell;
  if (!animatePill || prefersReduced) {
    pill.style.width = `${cell}px`;
    pill.style.transform = `translateX(${x}px)`;
    return;
  }
  animate(pill, { x, width: cell, duration: 420, ease: "out(3)" });
}

function setLoginBusy(busy) {
  $("#loginCard").classList.toggle("login-busy", busy);
  $("#loginBtn").disabled = busy;
}

/* ------------------------------------------------------------------ 桌面窗口 */
function setupDesktop() {
  document.body.classList.add("desktop");
  $("#windowControls").hidden = false;
  renderIcons();
  document.addEventListener("click", (event) => {
    const link = event.target.closest("[data-external]");
    if (!link) return;
    event.preventDefault();
    const api = desktopApi();
    if (api && api.open_external) api.open_external(link.href);
    else window.open(link.href, "_blank", "noopener");
  });
}

function desktopApi() {
  return window.pywebview && window.pywebview.api;
}

/** 按住标题栏拖动窗口。pywebview 6.x 的 winforms.move 传了 cx/cy=None，
 *  SetWindowPos 直接抛 ArgumentError，自带拖拽在 Windows 上是坏的，
 *  这里改成由 Python 侧按光标抓取偏移移动窗口。 */
function bindWindowDrag(region) {
  region.addEventListener("mousedown", (event) => {
    if (event.button !== 0) return;
    if (event.target.closest("button, a, input, select, textarea, [contenteditable]")) return;
    const api = desktopApi();
    if (!api || !api.begin_drag || !api.drag_to_cursor) return;
    let active = true;
    const onMove = (moveEvent) => {
      if (!active) return;
      if (moveEvent.buttons === 0) return finishDrag();
      moveEvent.preventDefault();
      api.drag_to_cursor();
    };
    const finishDrag = () => {
      if (!active) return;
      active = false;
      window.removeEventListener("mousemove", onMove, true);
      window.removeEventListener("mouseup", finishDrag, true);
      document.body.classList.remove("window-dragging");
      if (api.end_drag) api.end_drag();
    };
    window.addEventListener("mousemove", onMove, true);
    window.addEventListener("mouseup", finishDrag, true);
    document.body.classList.add("window-dragging");
    // 最大化时先还原再跟手，和原生标题栏的行为一致。
    const restore = state.maximized && api.restore ? api.restore() : null;
    const startDrag = () => {
      if (active) api.begin_drag();
    };
    if (restore) {
      state.maximized = false;
      updateMaxButton();
      if (typeof restore.then === "function") restore.then(startDrag, startDrag);
      else startDrag();
    } else {
      startDrag();
    }
  });
  region.addEventListener("dblclick", toggleMaximize);
}

async function toggleMaximize() {
  const api = desktopApi();
  if (!api || !api.maximize || !api.restore) return;
  state.maximized = !state.maximized;
  try {
    if (state.maximized) await api.maximize();
    else await api.restore();
  } catch {
    state.maximized = !state.maximized;
  }
  updateMaxButton();
}

function updateMaxButton() {
  const label = state.maximized ? "还原" : "最大化";
  $("#winMax").innerHTML = `<i data-lucide="${state.maximized ? "copy" : "square"}"></i>`;
  $("#winMax").title = label;
  $("#winMax").setAttribute("aria-label", label);
  renderIcons();
}

function shakeLogin() {
  if (prefersReduced) return;
  animate("#loginCard", {
    x: [0, -9, 9, -6, 6, -2, 0],
    duration: 460,
    ease: "inOut(2)",
  });
}

async function submitLogin(event) {
  event.preventDefault();
  if (state.mode === "qrcode") return;
  const payload = { mode: state.mode, remember: $("#rememberLogin").checked };
  if (state.mode === "cookie") {
    payload.cookie = $("#cookieInput").value.trim();
    if (!payload.cookie) return toast("请先粘贴 Cookie 再登录", "warn");
  } else {
    payload.username = $("#username").value.trim();
    payload.password = $("#password").value;
    if (!payload.username || !payload.password) return toast("请填写账号和密码", "warn");
  }

  setLoginBusy(true);
  try {
    const data = await api("/api/login", postJson(payload));
    state.authGeneration += 1;
    state.user = data.name || payload.username || "已登录";
    toast(`登录成功，欢迎 ${state.user}`, "ok");
    await enterApp(true);
    await loadCourses({ animate: true });
  } catch (error) {
    toast(error.message, "error");
    shakeLogin();
  } finally {
    setLoginBusy(false);
  }
}

async function enterApp(animateIn) {
  stopQrPolling();
  $("#loginView").hidden = true;
  $("#appView").hidden = false;
  $("#userChip").hidden = false;
  $("#diagnoseBtn").hidden = false;
  $("#refreshBtn").hidden = false;
  $("#logoutBtn").hidden = false;
  $("#userName").textContent = state.user || "已登录";
  $("#userAvatar").textContent = (state.user || "?").trim().slice(0, 1).toUpperCase();
  if (animateIn) animateAppIn();
}

function backToLogin() {
  location.reload();
}

/* ------------------------------------------------------------------ 扫码登录 */
async function startQrLogin() {
  stopQrPolling();
  const image = $("#qrImage");
  image.removeAttribute("src");
  $("#qrStatus").textContent = "正在获取二维码…";
  $("#qrRefresh").disabled = true;
  try {
    const data = await api("/api/qrcode/start", postJson({}));
    image.src = `data:${data.mime || "image/png"};base64,${data.image}`;
    $("#qrStatus").textContent = "请用学习通 App 扫描二维码";
    $("#qrRefresh").disabled = false;
    state.qrActive = true;
    state.qrTimer = window.setTimeout(pollQr, 1200);
  } catch (error) {
    $("#qrStatus").textContent = error.message;
    $("#qrRefresh").disabled = false;
  }
}

async function pollQr() {
  if (!state.qrActive || state.mode !== "qrcode") return;
  try {
    const data = await api(`/api/qrcode/status?remember=${$("#rememberLogin").checked ? 1 : 0}`);
    const status = $("#qrStatus");
    if (data.state === "waiting") {
      status.textContent = "等待扫码…";
    } else if (data.state === "scanned") {
      status.textContent = data.nickname
        ? `已扫描：${data.nickname}，请在手机上确认`
        : "已扫描，请在手机上点击确认";
    } else if (data.state === "confirmed") {
      state.qrActive = false;
      state.authGeneration += 1;
      state.user = data.name || "已登录";
      toast(`扫码登录成功，欢迎 ${state.user}`, "ok");
      await enterApp(true);
      await loadCourses({ animate: true });
      return;
    } else if (data.state === "expired") {
      state.qrActive = false;
      status.textContent = "二维码已失效，请刷新";
      return;
    } else if (data.state === "cancelled") {
      state.qrActive = false;
      status.textContent = data.message || "已取消，请刷新二维码";
      return;
    } else if (data.state === "error") {
      state.qrActive = false;
      status.textContent = data.message || "扫码登录失败";
      return;
    }
  } catch {
    /* 网络抖动时继续轮询 */
  }
  if (state.qrActive) state.qrTimer = window.setTimeout(pollQr, 2000);
}

function stopQrPolling() {
  state.qrActive = false;
  if (state.qrTimer) {
    window.clearTimeout(state.qrTimer);
    state.qrTimer = null;
  }
}

/* ------------------------------------------------------------------ 课程 */
async function loadCourses({ animate: animateIn } = {}) {
  const refreshBtn = $("#refreshBtn");
  refreshBtn.disabled = true;
  try {
    const data = await api("/api/courses");
    state.courses = data.courses || [];
    state.selected.clear();
    state.chapterCache.clear();
    state.chapterCounts.clear();
    state.chapterUnits.clear();
    state.chapterDone.clear();
    state.chapterTotal.clear();
    state.quizLoaded = false;
    state.quizSelectionKey = "";
    state.exams = [];
    state.examLoaded = false;
    state.courseGeneration += 1;
    renderCourses(animateIn);
    updateStats();
    loadChapterCounts(state.courseGeneration);
    if (state.courses.length) {
      toast(`已读取 ${state.courses.length} 门课程`, "ok");
    }
  } catch (error) {
    if (error.status !== 401) toast(error.message, "error");
  } finally {
    refreshBtn.disabled = false;
  }
}

function renderCourses(animateIn) {
  const grid = $("#courseGrid");
  grid.innerHTML = "";
  $("#courseEmpty").hidden = state.courses.length > 0;

  state.courses.forEach((course, index) => {
    grid.appendChild(buildCourseCard(course, index));
  });
  renderIcons();

  if (animateIn && !prefersReduced && state.courses.length) {
    animate(".course-card", {
      y: [14, 0],
      opacity: [0, 1],
      duration: 620,
      delay: stagger(35, { start: 120 }),
      ease: "out(3)",
      onComplete: () => {
        $$(".course-card").forEach((card) => {
          card.style.translate = "";
          card.style.transform = "";
        });
      },
    });
  }

  applyFilter();
}

function buildCourseCard(course, index) {
  const card = document.createElement("div");
  card.className = "course-card";
  card.tabIndex = 0;
  card.dataset.index = String(index);
  card.setAttribute("role", "checkbox");
  card.setAttribute("aria-checked", "false");

  const check = document.createElement("span");
  check.className = "check";
  check.innerHTML = '<i data-lucide="check"></i>';

  const main = document.createElement("div");
  main.className = "card-main";
  const title = document.createElement("div");
  title.className = "card-title";
  title.textContent = course.title;
  const meta = document.createElement("div");
  meta.className = "card-meta";
  const teacher = document.createElement("span");
  teacher.textContent = course.teacher || "未标注教师";
  meta.appendChild(teacher);
  if (course.desc) {
    const dot = document.createElement("span");
    dot.className = "dot";
    const desc = document.createElement("span");
    desc.textContent = course.desc;
    meta.append(dot, desc);
  }
  main.append(title, meta);

  const action = document.createElement("button");
  action.type = "button";
  action.className = "card-action";
  action.textContent = "章节";
  action.addEventListener("click", (event) => {
    event.stopPropagation();
    openChapters(index);
  });

  const count = document.createElement("div");
  count.className = "chapter-count";
  count.textContent = "正在读取章节…";
  main.appendChild(count);

  card.append(check, main, action);
  card.addEventListener("click", () => {
    if (state.running) return;
    toggleCard(card, !state.selected.has(index));
  });
  card.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (!state.running) toggleCard(card, !state.selected.has(index));
    }
  });
  return card;
}

function toggleCard(card, selected) {
  const index = Number(card.dataset.index);
  const changed = selected ? !state.selected.has(index) : state.selected.has(index);
  if (selected) state.selected.add(index);
  else state.selected.delete(index);
  if (changed) {
    state.quizLoaded = false;
    state.examLoaded = false;
    state.examLoadToken += 1;
  }
  card.classList.toggle("selected", selected);
  card.setAttribute("aria-checked", String(selected));

  if (!prefersReduced) {
    const icon = card.querySelector(".check svg");
    if (icon) {
      animate(icon, {
        scale: selected ? [0.3, 1] : [1, 0.7],
        rotate: selected ? [-28, 0] : 0,
        duration: selected ? 430 : 200,
        ease: selected ? "outBack(2)" : "out(2)",
      });
    }
  }
  updateStats();
  updateStartState();
}

function updateStats(extra = {}) {
  if (extra.done !== undefined) state.stats.done = extra.done;
  if (extra.failed !== undefined) state.stats.failed = extra.failed;
  animateNumber($("#statCourses"), state.courses.length);
  animateNumber($("#statSelected"), state.selected.size);
  animateNumber($("#statDone"), state.stats.done);
  animateNumber($("#statFailed"), state.stats.failed);
  const hint = $("#coursesHint");
  if (hint) {
    hint.textContent = `共 ${state.courses.length} 门课程 · 已选 ${state.selected.size} 门 · 点击卡片勾选`;
  }
  updateStartState();
}

function animateNumber(element, value) {
  const previous = Number(element.dataset.value || 0);
  if (previous === value) return;
  element.dataset.value = String(value);
  if (prefersReduced) {
    element.textContent = String(value);
    return;
  }
  const counter = { value: previous };
  animate(counter, {
    value,
    duration: 420,
    ease: "out(2)",
    onUpdate: () => {
      element.textContent = String(Math.round(counter.value));
    },
  });
}

function updateStartState() {
  $("#startBtn").disabled = state.running || state.selected.size === 0;
  const label = $("#startLabel");
  if (label) {
    label.textContent = state.selected.size
      ? `开始刷课（${state.selected.size} 门）`
      : "开始刷课";
  }
}

function applyFilter() {
  const query = $("#searchInput").value.trim().toLowerCase();
  $$(".course-card").forEach((card) => {
    const course = state.courses[Number(card.dataset.index)];
    if (!course) return;
    const haystack = `${course.title} ${course.teacher} ${course.desc}`.toLowerCase();
    card.hidden = Boolean(query) && !haystack.includes(query);
  });
}

async function loadChapterCounts(generation) {
  const queue = state.courses.map((_, index) => index);
  const worker = async () => {
    while (queue.length) {
      const index = queue.shift();
      if (generation !== state.courseGeneration) return;
      try {
        const data = await api(`/api/chapters?index=${index}`);
        if (generation !== state.courseGeneration) return;
        state.chapterCache.set(index, data.chapters || []);
        state.chapterCounts.set(index, (data.chapters || []).length);
        state.chapterUnits.set(index, data.units || 0);
        state.chapterDone.set(index, data.done_tasks || 0);
        state.chapterTotal.set(index, data.total_tasks || 0);
        updateChapterCount(index, data.units || 0, (data.chapters || []).length,
          data.done_tasks || 0, data.total_tasks || 0);
      } catch {
        if (generation === state.courseGeneration) updateChapterCount(index, 0, null, 0, 0);
      }
    }
  };
  await Promise.all(Array.from({ length: 3 }, worker));
}

function updateChapterCount(index, units, count, done, total) {
  const card = document.querySelector(`.course-card[data-index="${index}"]`);
  if (!card) return;
  const el = card.querySelector(".chapter-count");
  if (!el) return;
  if (count === null) {
    el.textContent = "章节读取失败";
    return;
  }
  const structure = units > 0 ? `${units} 章 · ${count} 节` : `共 ${count} 节`;
  el.textContent = total ? `${structure} · 任务点 ${done}/${total}` : structure;
}

/* ------------------------------------------------------------------ 刷课 */
function readOptions() {
  return {
    speed: state.speed,
    skip_finished: $("#optSkipFinished").checked,
    do_document: $("#optDocument").checked,
    do_read: $("#optRead").checked,
    instant: $("#optInstant").checked,
  };
}

async function startBrush() {
  if (state.running) return;
  if (state.quizScanning) {
    return toast("章节测验还在扫描，等扫描结束后再开始刷课", "warn");
  }
  if (!state.selected.size) return toast("请先勾选要刷的课程", "warn");
  $("#startBtn").disabled = true;
  try {
    await api(
      "/api/brush",
      postJson({ indices: [...state.selected], options: readOptions() }),
    );
    state.running = true;
    state.stats = { done: 0, failed: 0 };
    setRunningUi(true);
    setProgress(0, "准备中…");
    updateStats();
    toast("已开始刷课，日志会实时输出", "ok");
  } catch (error) {
    toast(error.message, "error");
    $("#startBtn").disabled = false;
  }
}

async function stopBrush() {
  try {
    await api("/api/stop", postJson({}));
    toast("已发送停止指令", "warn");
  } catch (error) {
    toast(error.message, "error");
  }
}

function setRunningUi(running) {
  $("#startBtn").hidden = running;
  $("#stopBtn").hidden = !running;
  $("#runDot").classList.toggle("active", running);
  $("#logStatus").textContent = running ? "运行中" : "空闲";
  $("#phaseLabel").textContent = running ? "刷课中" : "待命";
  $("#courseGrid").classList.toggle("locked", running);
  updateStartState();
  if (!prefersReduced) {
    animate(running ? "#stopBtn" : "#startBtn", {
      scale: [0.97, 1],
      opacity: [0.7, 1],
      duration: 320,
      ease: "out(3)",
    });
  }
}

function setProgress(percent, text) {
  if (text) $("#currentTask").textContent = text;
  const target = Math.round(Math.max(0, Math.min(100, Number(percent) || 0)) * 100) / 100;
  if (target === state.percentShown) return;
  const from = state.percentShown;
  state.percentShown = target;
  const label = $("#progressPct");
  const bar = $("#progressBar");

  if (prefersReduced) {
    label.textContent = `${target.toFixed(2)}%`;
    bar.style.width = `${target}%`;
    return;
  }
  const counter = { value: from };
  animate(counter, {
    value: target,
    duration: 620,
    ease: "out(3)",
    onUpdate: () => {
      label.textContent = `${counter.value.toFixed(2)}%`;
      bar.style.width = `${counter.value}%`;
    },
  });
}

/* ------------------------------------------------------------------ 轮询 */
async function poll() {
  try {
    const data = await api(`/api/status?since=${state.since}`);
    applyStatus(data);
  } catch {
    /* 服务不可达时安静重试 */
  } finally {
    state.pollTimer = window.setTimeout(poll, state.running ? 600 : 1400);
  }
}

function applyStatus(data) {
  if (data.logs && data.logs.length) {
    state.since = data.logs[data.logs.length - 1].seq;
    appendLogs(data.logs);
  }
  if (data.running) {
    if (!state.running) {
      state.running = true;
      setRunningUi(true);
    }
    setProgress(data.percent, data.current);
    updateStats({ done: data.stats.done, failed: data.stats.failed });
  } else if (state.running) {
    state.running = false;
    setRunningUi(false);
    const stopped = Boolean(data.summary && data.summary.stopped);
    const failed = Boolean(data.summary && data.summary.error);
    setProgress(stopped || failed ? data.percent : 100, stopped ? "已停止" : "已结束");
    updateStats({ done: data.stats.done, failed: data.stats.failed });
    if (data.summary) summarize(data.summary);
  }
}

function summarize(summary) {
  if (summary.error) {
    toast(summary.error, "error");
    return;
  }
  const parts = [];
  parts.push(summary.stopped ? "已停止" : "刷课完成");
  parts.push(`完成 ${summary.done} 个任务点`);
  if (summary.failed) parts.push(`失败 ${summary.failed}`);
  if (summary.skipped) parts.push(`跳过 ${summary.skipped}`);
  if (summary.unconfirmed) parts.push(`待核验 ${summary.unconfirmed}`);
  if (summary.manual) parts.push(`需人工 ${summary.manual}`);
  if (summary.quizzes) parts.push(`测验已答 ${summary.quizzes}`);
  parts.push(`用时 ${fmtTime(summary.elapsed)}`);
  toast(parts.join(" · "), summary.failed ? "warn" : "ok");
}

/* ------------------------------------------------------------------ 日志 */
function appendLogs(logs) {
  const host = $("#console");
  const empty = $("#consoleEmpty");
  if (empty) empty.remove();

  const nodes = [];
  const fragment = document.createDocumentFragment();
  logs.forEach((log) => {
    const line = document.createElement("div");
    line.className = `line ${log.level || "info"}`;
    const time = document.createElement("span");
    time.className = "t";
    time.textContent = log.time || "";
    const message = document.createElement("span");
    message.className = "m";
    message.textContent = log.text || "";
    line.append(time, message);
    fragment.appendChild(line);
    nodes.push(line);
  });
  host.appendChild(fragment);

  while (host.children.length > 900) host.firstElementChild.remove();

  if (!prefersReduced && nodes.length && nodes.length <= 8) {
    animate(nodes, {
      x: [-8, 0],
      opacity: [0, 1],
      duration: 340,
      delay: stagger(18),
      ease: "out(2)",
    });
  }
  if ($("#autoScroll").checked) {
    host.scrollTop = host.scrollHeight;
  }
}

/* ------------------------------------------------------------------ 诊断 */
async function runDiagnose() {
  if (state.running) return toast("正在刷课，结束或停止后再诊断", "warn");
  const button = $("#diagnoseBtn");
  button.disabled = true;
  try {
    const data = await api("/api/diagnose", postJson({}));
    showDiagnose(data.report, data.passed);
    toast(
      data.passed ? "诊断通过：登录、课程、任务点读取都正常" : "诊断发现异常，请查看报告",
      data.passed ? "ok" : "warn",
    );
  } catch (error) {
    if (error.status === 401) return;
    toast(error.message, "error");
  } finally {
    button.disabled = false;
  }
}

function showDiagnose(report, passed) {
  const modal = $("#chapterModal");
  modal.hidden = false;
  $("#chapterTitle").textContent = "连接诊断";
  $("#chapterSub").textContent = passed ? "全部检查通过" : "发现问题，请查看下方";
  const host = $("#chapterList");
  host.innerHTML = "";
  report.forEach((item, index) => {
    const row = document.createElement("div");
    row.className = `chapter-item ${item.ok ? "finished" : "locked"}`;
    const idx = document.createElement("span");
    idx.className = "idx";
    idx.textContent = String(index + 1).padStart(2, "0");
    const dot = document.createElement("span");
    dot.className = "dot";
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = `${item.step}：${item.detail}`;
    name.title = name.textContent;
    const pill = document.createElement("span");
    pill.className = "pill";
    pill.textContent = item.ok ? "正常" : "异常";
    row.append(idx, dot, name, pill);
    host.appendChild(row);
  });
  if (!prefersReduced) {
    animate("#modalCard", {
      scale: [0.96, 1], y: [14, 0], opacity: [0, 1],
      duration: 420, ease: "out(3)",
    });
    animate(modal, { opacity: [0, 1], duration: 240, ease: "out(2)" });
  }
}

/* ------------------------------------------------------------------ 章节弹窗 */async function openChapters(index) {
  if (state.running) return toast("正在刷课，结束或停止后再查看章节", "warn");
  const modal = $("#chapterModal");
  const course = state.courses[index];
  modal.hidden = false;
  $("#chapterTitle").textContent = course ? course.title : "课程章节";
  $("#chapterSub").textContent = "正在读取章节与任务点…";
  $("#chapterList").innerHTML = '<div class="chapter-note">加载中…</div>';

  if (!prefersReduced) {
    animate("#modalCard", {
      scale: [0.96, 1], y: [14, 0], opacity: [0, 1],
      duration: 420, ease: "out(3)",
    });
    animate(modal, { opacity: [0, 1], duration: 240, ease: "out(2)" });
  }

  try {
    const data = await api(`/api/chapters?index=${index}`);
    $("#chapterTitle").textContent = data.course || (course ? course.title : "课程章节");
    $("#chapterSub").textContent = data.units
      ? `${data.units} 章 · ${data.chapters.length} 节` +
        (data.total_tasks ? ` · 任务点 ${data.done_tasks}/${data.total_tasks}` : "")
      : `${data.chapters.length} 个章节`;
    renderChapters(data.chapters);
  } catch (error) {
    $("#chapterSub").textContent = "读取失败";
    $("#chapterList").innerHTML = "";
    const note = document.createElement("div");
    note.className = "chapter-note";
    note.textContent = error.message;
    $("#chapterList").appendChild(note);
  }
}

function renderChapters(chapters) {
  const host = $("#chapterList");
  host.innerHTML = "";
  if (!chapters.length) {
    const note = document.createElement("div");
    note.className = "chapter-note";
    note.textContent = "没有读取到章节数据";
    host.appendChild(note);
    return;
  }
  chapters.forEach((chapter, index) => {
    const item = document.createElement("div");
    item.className = "chapter-item";
    if (chapter.finished) item.classList.add("finished");
    if (chapter.locked) item.classList.add("locked");

    const idx = document.createElement("span");
    idx.className = "idx";
    idx.textContent = String(index + 1).padStart(2, "0");
    const dot = document.createElement("span");
    dot.className = "dot";
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = chapter.title;
    const pill = document.createElement("span");
    pill.className = "pill";
    pill.textContent = chapter.locked
      ? "未解锁"
      : chapter.finished
        ? "已完成"
        : chapter.jobs
          ? `${chapter.jobs} 个任务点`
          : "未完成";
    item.append(idx, dot, name, pill);
    host.appendChild(item);
  });
}

function closeChapters() {
  const modal = $("#chapterModal");
  if (prefersReduced) {
    modal.hidden = true;
    return;
  }
  animate("#modalCard", {
    scale: 0.97, y: 8, opacity: 0, duration: 210, ease: "in(2)",
  });
  animate(modal, {
    opacity: 0, duration: 210, ease: "in(2)",
    onComplete: () => {
      modal.hidden = true;
      modal.style.opacity = "";
      $("#modalCard").style.opacity = "";
    },
  });
}

/* ------------------------------------------------------------------ 偏好 */
function updateSpeedUi() {
  $("#speed").value = String(state.speed);
  $("#speedValue").textContent = `${state.speed.toFixed(1)}×`;
  const percent = ((state.speed - 1) / 4) * 100;
  $("#speed").style.setProperty("--p", `${percent}%`);
}

function savePrefs() {
  try {
    localStorage.setItem(PREF_KEY, JSON.stringify({
      speed: state.speed,
      skipFinished: $("#optSkipFinished").checked,
      document: $("#optDocument").checked,
      read: $("#optRead").checked,
      instant: $("#optInstant").checked,
      autoScroll: $("#autoScroll").checked,
    }));
  } catch {
    /* 忽略隐私模式下的存储异常 */
  }
}

function restorePrefs() {
  let prefs = {};
  try {
    prefs = JSON.parse(localStorage.getItem(PREF_KEY) || "{}");
  } catch {
    prefs = {};
  }
  if (typeof prefs.speed === "number") {
    state.speed = Math.min(5, Math.max(1, prefs.speed));
  }
  const mapping = {
    skipFinished: "#optSkipFinished",
    document: "#optDocument",
    read: "#optRead",
    instant: "#optInstant",
    autoScroll: "#autoScroll",
  };
  Object.entries(mapping).forEach(([key, selector]) => {
    if (typeof prefs[key] === "boolean") $(selector).checked = prefs[key];
  });
  updateSpeedUi();
}

/* ------------------------------------------------------------------ 事件 */
function bindUi() {
  $("#loginForm").addEventListener("submit", submitLogin);
  $$(".seg").forEach((button) => {
    button.addEventListener("click", () => setMode(button.dataset.mode));
  });

  $("#togglePass").addEventListener("click", () => {
    const input = $("#password");
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    $("#togglePass").title = show ? "隐藏密码" : "显示密码";
    $("#togglePass").innerHTML = `<i data-lucide="${show ? "eye-off" : "eye"}"></i>`;
    renderIcons();
  });

  $("#qrRefresh").addEventListener("click", startQrLogin);

  $("#winMin").addEventListener("click", () => {
    const api = desktopApi();
    if (api && api.minimize) api.minimize();
  });
  $("#winMax").addEventListener("click", toggleMaximize);
  $("#winClose").addEventListener("click", () => {
    const api = desktopApi();
    if (api && api.close) api.close();
  });
  $("#themeBtn").addEventListener("click", cycleTheme);
  $$(".side-item").forEach((button) => {
    button.addEventListener("click", () => setView(button.dataset.view));
  });
  $("#aiModel").addEventListener("focus", () => openAiModelMenu(true));
  $("#aiModel").addEventListener("input", () => openAiModelMenu(false));
  $("#aiModelToggle").addEventListener("click", () => {
    if ($("#aiModelMenu").hidden) openAiModelMenu(true);
    else $("#aiModelMenu").hidden = true;
  });
  $$(".effort-btn").forEach((button) => {
    button.addEventListener("click", () => setAiEffort(button.dataset.effort || ""));
  });
  document.addEventListener("click", (event) => {
    if (!event.target.closest("#aiModelCombo")) $("#aiModelMenu").hidden = true;
  });
  $("#aiSaveBtn").addEventListener("click", saveAiConfig);
  $("#aiTestBtn").addEventListener("click", testAiConfig);
  $("#quizRefresh").addEventListener("click", () => loadQuizzes(true));
  $("#quizSearch").addEventListener("input", () => {
    state.quizQuery = $("#quizSearch").value.trim();
    applyQuizFilter();
  });
  $$("#quizFilter button").forEach((button) => {
    button.addEventListener("click", () => {
      state.quizFilter = button.dataset.filter || "all";
      $$("#quizFilter button").forEach((item) => {
        item.classList.toggle("active", item === button);
      });
      applyQuizFilter();
    });
  });
  $("#quizClose").addEventListener("click", closeQuiz);
  $("#quizBack").addEventListener("click", closeQuiz);
  $("#quizPrev").addEventListener("click", () => quizStep(-1));
  $("#quizNext").addEventListener("click", () => quizStep(1));
  $("#quizAi").addEventListener("click", aiFillQuestion);
  $("#quizSolveAll").addEventListener("click", toggleQuizSolveAll);
  $("#examAiAll").addEventListener("click", aiFillExamAll);
  $("#quizSubmit").addEventListener("click", submitQuizView);

  $("#examRefresh").addEventListener("click", () => loadExams(true));
  $("#examSearch").addEventListener("input", () => {
    state.examQuery = $("#examSearch").value.trim();
    renderExamList();
  });
  $$("#examFilter button").forEach((button) => {
    button.addEventListener("click", () => {
      state.examFilter = button.dataset.filter || "all";
      $$("#examFilter button").forEach((item) => {
        item.classList.toggle("active", item === button);
      });
      renderExamList();
    });
  });
  $("#examClose").addEventListener("click", closeExamRunner);
  $("#examResume").addEventListener("click", resumeExamRunner);
  $("#examPrev").addEventListener("click", () => examStep(-1));
  $("#examNext").addEventListener("click", () => examStep(1));
  $("#examAi").addEventListener("click", aiFillExamQuestion);
  $("#examSubmit").addEventListener("click", () => submitExam(false));
  $$("[data-theme-choice]").forEach((button) => {
    button.addEventListener("click", () => updateThemeChoice(button.dataset.themeChoice));
  });
  $("#autoLoginToggle").addEventListener("change", () => {
    updateAutoLogin($("#autoLoginToggle").checked);
  });
  $("#graphicsCompatToggle").addEventListener("change", () => {
    updateGraphics($("#graphicsCompatToggle").checked);
  });
  $("#clearLoginBtn").addEventListener("click", clearSavedLogin);

  $$(".app-drag-region").forEach(bindWindowDrag);

  $("#refreshBtn").addEventListener("click", () => loadCourses({ animate: true }));
  $("#diagnoseBtn").addEventListener("click", runDiagnose);
  $("#logoutBtn").addEventListener("click", async () => {
    if (state.running) return toast("正在刷课，先停止再退出", "warn");
    try {
      await api("/api/logout", postJson({}));
    } catch {
      /* 忽略 */
    }
    backToLogin();
  });

  $("#selectAllBtn").addEventListener("click", () => {
    if (state.running) return;
    $$(".course-card").forEach((card) => {
      if (!card.hidden && !state.selected.has(Number(card.dataset.index))) {
        toggleCard(card, true);
      }
    });
  });
  $("#selectNoneBtn").addEventListener("click", () => {
    if (state.running) return;
    $$(".course-card").forEach((card) => {
      if (state.selected.has(Number(card.dataset.index))) toggleCard(card, false);
    });
  });
  $("#searchInput").addEventListener("input", applyFilter);

  $("#speed").addEventListener("input", (event) => {
    state.speed = Number(event.target.value);
    updateSpeedUi();
    savePrefs();
  });
  ["#optSkipFinished", "#optDocument", "#optRead", "#optInstant", "#autoScroll"].forEach((selector) => {
    $(selector).addEventListener("change", savePrefs);
  });

  $("#startBtn").addEventListener("click", startBrush);
  $("#stopBtn").addEventListener("click", stopBrush);

  $("#clearLogBtn").addEventListener("click", () => {
    $("#console").innerHTML = '<div class="console-empty" id="consoleEmpty">暂无日志，开始刷课后这里会实时输出。</div>';
    state.since = 0;
  });

  $("#closeModal").addEventListener("click", closeChapters);
  $("#chapterModal").addEventListener("click", (event) => {
    if (event.target === $("#chapterModal")) closeChapters();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !$("#chapterModal").hidden) closeChapters();
  });

  $$(".btn").forEach((button) => {
    button.addEventListener("pointerdown", () => {
      if (prefersReduced || button.disabled) return;
      animate(button, { scale: 0.97, duration: 120, ease: "out(2)" });
    });
    const release = () => {
      if (prefersReduced) return;
      animate(button, { scale: 1, duration: 320, ease: "out(3)" });
    };
    button.addEventListener("pointerup", release);
    button.addEventListener("pointerleave", release);
  });

  window.addEventListener("resize", () => movePill(state.mode, false));
}
