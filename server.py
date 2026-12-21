"""学习通刷课助手 · 本地 Web 服务。
启动后浏览器打开 http://127.0.0.1:<port>/ 即可使用。纯标准库实现，无需安装依赖。"""

from __future__ import annotations

import argparse
import base64
import concurrent.futures
import shutil
import socket
import subprocess
import tempfile
import json
import os
import re
import sys
import threading
import time
import urllib.parse
import webbrowser
from types import SimpleNamespace
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Optional

import chaoxing
import session_store

try:  # 内置浏览器驱动考试需要 websocket-client；缺了就只影响自动考试
    import websocket  # type: ignore
except Exception:  # noqa: BLE001
    websocket = None
from ai_client import AIClient, AIError


def _config_path() -> str:
    base = os.environ.get("APPDATA") or os.path.join(os.path.expanduser("~"), ".config")
    folder = os.path.join(base, "学习通刷课")
    os.makedirs(folder, exist_ok=True)
    return os.path.join(folder, "config.json")


_CONFIG_LOCK = threading.Lock()


def load_config() -> dict:
    try:
        with open(_config_path(), "r", encoding="utf-8") as handle:
            data = json.load(handle)
            return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def save_config(config: dict) -> None:
    with _CONFIG_LOCK:
        path = _config_path()
        temp = path + ".tmp"
        with open(temp, "w", encoding="utf-8") as handle:
            json.dump(config, handle, ensure_ascii=False, indent=2)
        os.replace(temp, path)


def _cookie_header(client: chaoxing.Client) -> str:
    return "; ".join(f"{item.name}={item.value}" for item in client.jar)


def _save_login(client: chaoxing.Client) -> bool:
    try:
        return session_store.save(_cookie_header(client))
    except (OSError, ValueError):
        return False


def ai_from_config(config: dict | None = None) -> AIClient | None:
    data = (config or load_config()).get("ai") or {}
    key = (data.get("api_key") or "").strip()
    if not key:
        return None
    return AIClient(
        base_url=data.get("base_url") or "https://api.deepseek.com",
        api_key=key,
        model=data.get("model") or "deepseek-chat",
        reasoning_effort=data.get("reasoning_effort") or "",
    )


def _resource_dir() -> str:
    """开发时用脚本目录，PyInstaller onefile 运行时用解包目录。"""
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
        return sys._MEIPASS
    return os.path.dirname(os.path.abspath(__file__))


BASE_DIR = _resource_dir()
WEB_DIR = os.path.join(BASE_DIR, "web")

MIME = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
    ".map": "application/json; charset=utf-8",
}


class AppState:
    def __init__(self):
        self.lock = threading.RLock()
        self.session_id = 0
        self.client: Optional[chaoxing.Client] = None
        self.qr_client: Optional[chaoxing.Client] = None
        self.qr_created = 0.0
        self.courses: list[chaoxing.Course] = []
        self.running = False
        self.stop_event = threading.Event()
        self.logs: deque = deque(maxlen=3000)
        self.seq = 0
        self.percent = 0
        self.current = ""
        self.phase = "idle"
        self.stats = {"done": 0, "failed": 0, "skipped": 0}
        self.summary = None
        self.quiz_cache = {}
        self.quiz_done: set[str] = set()
        self.quiz_running = False
        self.quiz_stop = threading.Event()
        self.quiz_logs: deque = deque(maxlen=2000)
        self.quiz_seq = 0
        self.quiz_percent = 0.0
        self.quiz_current = ""
        self.quiz_summary = None
        self.scan_running = False
        self.scan_logs: deque = deque(maxlen=800)
        self.scan_seq = 0
        self.scan_percent = 0.0
        self.scan_current = ""
        self.scan_result = None
        self.restore_attempted = False
        self.exam_cache = {}
        self.exam_papers: dict[str, chaoxing.ExamPaper] = {}
        self.exam_starting = False
        self.exam_auto_running = False
        self.exam_auto_stop = threading.Event()
        self.exam_auto_logs: deque = deque(maxlen=1200)
        self.exam_auto_seq = 0
        self.exam_auto_percent = 0.0
        self.exam_auto_current = ""
        self.exam_auto_summary = None

    # -- 日志 / 状态 -------------------------------------------------------
    def add_quiz_log(self, level: str, text: str) -> None:
        with self.lock:
            self.quiz_seq += 1
            self.quiz_logs.append({
                "seq": self.quiz_seq,
                "level": level,
                "text": text,
                "time": time.strftime("%H:%M:%S"),
            })

    def set_quiz_progress(self, percent: float, text: str = "") -> None:
        with self.lock:
            self.quiz_percent = round(max(0.0, min(100.0, float(percent))), 2)
            if text:
                self.quiz_current = text

    def quiz_snapshot(self, since: int) -> dict:
        with self.lock:
            return {
                "ok": True,
                "running": self.quiz_running,
                "percent": self.quiz_percent,
                "current": self.quiz_current,
                "summary": self.quiz_summary,
                "logs": [item for item in self.quiz_logs if item["seq"] > since],
            }

    def add_exam_log(self, level: str, text: str) -> None:
        with self.lock:
            self.exam_auto_seq += 1
            self.exam_auto_logs.append({
                "seq": self.exam_auto_seq,
                "level": level,
                "text": text,
                "time": time.strftime("%H:%M:%S"),
            })

    def set_exam_progress(self, percent: float, text: str = "") -> None:
        with self.lock:
            self.exam_auto_percent = round(max(0.0, min(100.0, float(percent))), 2)
            if text:
                self.exam_auto_current = text

    def exam_auto_snapshot(self, since: int) -> dict:
        with self.lock:
            return {
                "ok": True,
                "running": self.exam_auto_running,
                "percent": self.exam_auto_percent,
                "current": self.exam_auto_current,
                "summary": self.exam_auto_summary,
                "logs": [item for item in self.exam_auto_logs if item["seq"] > since],
            }

    def add_scan_log(self, level: str, text: str) -> None:
        with self.lock:
            self.scan_seq += 1
            self.scan_logs.append({
                "seq": self.scan_seq,
                "level": level,
                "text": text,
                "time": time.strftime("%H:%M:%S"),
            })

    def set_scan_progress(self, percent: float, text: str = "") -> None:
        with self.lock:
            self.scan_percent = round(max(0.0, min(100.0, float(percent))), 2)
            if text:
                self.scan_current = text

    def scan_snapshot(self, since: int) -> dict:
        with self.lock:
            return {
                "ok": True,
                "running": self.scan_running,
                "percent": self.scan_percent,
                "current": self.scan_current,
                "result": self.scan_result,
                "logs": [item for item in self.scan_logs if item["seq"] > since],
            }

    def add_log(self, level: str, text: str) -> None:
        with self.lock:
            self.seq += 1
            self.logs.append({
                "seq": self.seq,
                "level": level,
                "text": text,
                "time": time.strftime("%H:%M:%S"),
            })

    def set_progress(self, percent: float, text: str) -> None:
        with self.lock:
            try:
                value = float(percent)
            except (TypeError, ValueError):
                value = 0.0
            self.percent = round(max(0.0, min(100.0, value)), 2)
            if text:
                self.current = text

    def finish(self, summary: Optional[dict] = None) -> None:
        with self.lock:
            self.running = False
            self.phase = "idle"
            if summary is not None:
                self.summary = summary
            self.stop_event.clear()

    def restore_login(self) -> None:
        if self.client is not None or self.restore_attempted:
            return
        self.restore_attempted = True
        cookie = session_store.load()
        if not cookie:
            return
        client = CLIENT_FACTORY()
        client.set_cookie_string(cookie)
        try:
            if not client.check_login():
                session_store.clear()
                return
            with self.lock:
                self.client = client
                self.session_id += 1
            self.add_log("ok", "已恢复上次登录状态")
            try:
                courses = client.get_courses()
                with self.lock:
                    self.courses = courses
            except (chaoxing.ChaoxingError, OSError):
                pass
        except (chaoxing.ChaoxingError, OSError):
            session_store.clear()

    def reset_session(self) -> None:
        with self.lock:
            self.courses = []
            self.qr_client = None
            self.running = False
            self.phase = "idle"
            self.stop_event.set()
            self.logs.clear()
            self.seq = 0
            self.percent = 0
            self.current = ""
            self.stats = {"done": 0, "failed": 0, "skipped": 0}
            self.summary = None
            self.quiz_cache.clear()
            self.quiz_done.clear()
            self.quiz_running = False
            self.quiz_stop.clear()
            self.quiz_logs.clear()
            self.quiz_seq = 0
            self.quiz_percent = 0.0
            self.quiz_current = ""
            self.quiz_summary = None
            self.scan_running = False
            self.scan_logs.clear()
            self.scan_seq = 0
            self.scan_percent = 0.0
            self.scan_current = ""
            self.scan_result = None
            self.exam_cache.clear()
            self.exam_papers.clear()
            self.exam_auto_running = False
            self.exam_auto_stop.clear()
            self.exam_auto_logs.clear()
            self.exam_auto_seq = 0
            self.exam_auto_percent = 0.0
            self.exam_auto_current = ""
            self.exam_auto_summary = None

    def task_active(self) -> bool:
        with self.lock:
            return bool(self.running or self.quiz_running or self.scan_running
                        or self.exam_starting or self.exam_auto_running)

    def snapshot(self, since: int) -> dict:
        with self.lock:
            logs = [entry for entry in self.logs if entry["seq"] > since]
            return {
                "ok": True,
                "logged_in": bool(self.client and self.client.uid),
                "name": self.client.name if self.client else "",
                "running": self.running,
                "phase": self.phase,
                "percent": self.percent,
                "current": self.current,
                "stats": dict(self.stats),
                "logs": logs,
                "summary": self.summary,
            }


STATE = AppState()
CLIENT_FACTORY = chaoxing.Client
QR_TTL = 150


def _course_key(course: chaoxing.Course) -> tuple[str, str, str]:
    """缓存身份必须包含课程关系，不能只用 course_id。"""
    return (str(course.course_id), str(course.clazz_id), str(course.cpi))


def _quiz_done_key(course: chaoxing.Course, jobid: str) -> str:
    return ":".join((*_course_key(course), str(jobid)))


def _session_is_current(session_id: int, client: chaoxing.Client) -> bool:
    with STATE.lock:
        return STATE.session_id == session_id and STATE.client is client


def diagnose(client: chaoxing.Client) -> dict:
    """只读检查：会话、课程、章节、任务点、视频信息，不产生任何学习记录。"""
    report: list[dict] = []
    passed = True

    def add(step: str, ok: bool, detail: str) -> None:
        nonlocal passed
        report.append({"step": step, "ok": bool(ok), "detail": detail})
        if not ok:
            passed = False

    try:
        logged = client.check_login()
    except chaoxing.ChaoxingError:
        logged = False
    add("会话校验", logged, f"UID {client.uid}" if logged else "Cookie 或会话已失效")
    if not logged:
        return {"passed": False, "report": report}

    try:
        courses = client.get_courses()
    except (chaoxing.ChaoxingError, OSError) as exc:
        add("读取课程", False, str(exc))
        return {"passed": False, "report": report}
    add("读取课程", bool(courses), f"{len(courses)} 门")
    if not courses:
        return {"passed": False, "report": report}

    # 空课程不是故障：继续检查后面的课程，避免把“劳动课 0 节”误报成异常。
    course = None
    points: list[chaoxing.Point] = []
    for candidate in courses:
        try:
            candidate_points = client.get_points(candidate)
        except (chaoxing.ChaoxingError, OSError) as exc:
            add(f"章节列表（{candidate.title}）", False, str(exc))
            continue
        if not candidate_points:
            add(f"章节列表（{candidate.title}）", True, "0 节（空课程，跳过）")
            continue
        course, points = candidate, candidate_points
        add(f"章节列表（{course.title}）", True, f"{len(points)} 节")
        break
    if course is None or not points:
        if not report or report[-1]["step"] != "章节列表":
            add("章节列表", False, "所有课程都没有可读取的章节")
        return {"passed": passed, "report": report}

    point = next((item for item in points if not item.finished and not item.locked), points[0])
    try:
        jobs, info = client.get_jobs(course, point)
    except (chaoxing.ChaoxingError, OSError) as exc:
        add(f"任务点（{point.title}）", False, str(exc))
        return {"passed": False, "report": report}

    kinds: dict[str, int] = {}
    for job in jobs:
        kinds[job.type] = kinds.get(job.type, 0) + 1
    detail = "、".join(f"{name}×{count}" for name, count in kinds.items()) or "没有任务点"
    add(f"任务点（{point.title}）", bool(jobs), detail)

    work = next((job for job in jobs if job.type in {"workid", "work"}), None)
    if work:
        try:
            completed = client.is_work_completed(course, work, info)
            add("测验页读取", True, f"{point.title}：{'已完成' if completed else '未完成'}")
        except (chaoxing.ChaoxingError, OSError) as exc:
            add("测验页读取", False, str(exc))
    else:
        add("测验页读取", True, "当前任务点没有测验，跳过")

    ai = ai_from_config()
    if ai is None:
        add("AI 接口", True, "未配置（做题 AI 作答不可用）")
    else:
        try:
            models = ai.list_models()
            add("AI 接口", True, f"{ai.model}，可用模型 {len(models)} 个")
        except AIError as exc:
            add("AI 接口", False, str(exc))

    try:
        import font_decoder
        available = font_decoder.TTFont is not None
        count = len(font_decoder._table())
        add("字体解码", available, f"{count} 条字形映射" if available else "fontTools 未安装")
    except Exception as exc:  # noqa: BLE001
        add("字体解码", False, str(exc))

    video = next((job for job in jobs if job.type == "video" and job.objectid), None)
    if video:
        status = client.video_status(video.objectid)
        ok = status.get("status") == "success" and bool(status.get("dtoken"))
        if ok:
            add("视频信息", True, f"{video.name or video.objectid}：{status.get('duration')} 秒")
        else:
            add("视频信息", False, "无法读取视频信息（可能已下架或需要弹题）")

    return {"passed": passed, "report": report}


def _scan_course_quizzes(client: chaoxing.Client, course: chaoxing.Course,
                         course_index: int, progress=None, log=None) -> list[dict]:
    def report(percent: float, text: str) -> None:
        if progress:
            progress(percent, text)

    def note(level: str, text: str) -> None:
        if log:
            log(level, text)

    report(4, "读取章节列表")
    points = client.get_points(course)
    targets = list(points)
    note("info", f"{course.title}：共 {len(points)} 节")
    if not targets:
        return []
    cookie = "; ".join(f"{item.name}={item.value}" for item in client.jar)
    bases = {
        "mooc1": client.mooc1,
        "mooc2": client.mooc2,
        "passport": client.passport,
        "sso": client.sso,
    }
    local = threading.local()

    def worker_client() -> chaoxing.Client:
        worker = getattr(local, "client", None)
        if worker is None:
            worker = chaoxing.Client(**bases)
            worker.set_cookie_string(cookie)
            local.client = worker
        return worker

    def fetch(point: chaoxing.Point):
        try:
            jobs, info = worker_client().get_jobs(course, point)
            return jobs, info
        except (chaoxing.ChaoxingError, OSError):
            return [], {}

    records = []
    report(12, f"扫描任务点（{len(targets)} 节）")
    note("info", "开始扫描任务点…")
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        for point, (jobs, info) in zip(targets, pool.map(fetch, targets)):
            for job in jobs:
                if job.type in {"workid", "work"}:
                    records.append((point, job, info))
    report(55, f"预检测验完成状态（{len(records)} 条）")
    note("info", f"发现 {len(records)} 条测验，开始预检完成状态…")

    def is_done(record) -> bool:
        point, job, info = record
        if job.is_passed or point.finished:
            return True
        try:
            return worker_client().is_work_completed(course, job, info)
        except (chaoxing.ChaoxingError, OSError):
            return False

    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        flags = list(pool.map(is_done, records))

    report(96, "整理扫描结果")
    note("info", "扫描完成，整理结果…")

    items = []
    for (point, job, _info), passed in zip(records, flags):
        items.append({
            "course": course.title,
            "chapter": point.title,
            "name": job.name or point.title,
            "course_index": course_index,
            "point_id": point.id,
            "jobid": job.jobid,
            "passed": passed or _quiz_done_key(course, job.jobid) in STATE.quiz_done,
        })
    items.sort(key=lambda item: item.get("passed", False))
    return items


def _normalize_quiz_answer(question, raw) -> str:
    if isinstance(raw, list):
        raw = "".join(str(item) for item in raw)
    raw = str(raw).strip()
    if question.type == "judgement":
        value = raw.lower()
        if value in {"true", "t", "1", "对", "正确", "是", "√"}:
            return "true"
        if value in {"false", "f", "0", "错", "错误", "否", "×"}:
            return "false"
        return ""
    if question.type in {"single", "multiple"}:
        letters = "".join(sorted(set(re.findall(r"[A-Za-z]", raw.upper()))))
        return letters[:1] if question.type == "single" else letters
    return raw


def _ask_question(ai: AIClient, question) -> str:
    reply = ai.chat([
        {
            "role": "system",
            "content": (
                "你是学习通章节测验答题助手。只输出最终答案本身，不要解释。"
                "单选输出选项字母；多选输出按字母排序的字母串；判断输出 true/false。"
                "填空和简答输出文本。"
            ),
        },
        {
            "role": "user",
            "content": json.dumps(
                {"id": question.id, "type": question.type, "title": question.title,
                 "options": question.options},
                ensure_ascii=False,
            ),
        },
    ], temperature=0)
    return _normalize_quiz_answer(question, reply)


def _brush_quiz_answer(quiz, job) -> dict:
    """刷课收尾时的章节测验作答：逐题问 AI，返回 {题目 id: 答案}。"""
    ai = ai_from_config()
    if ai is None:
        return {}
    answers: dict[str, str] = {}
    for question in quiz.questions:
        try:
            answers[question.id] = _ask_question(ai, question)
        except AIError:
            answers[question.id] = ""
    return answers


def _video_quiz_answer(question: dict) -> str:
    """视频课中题的作答回调，返回提交用的选项串（"A,B,C"）。

    AI 不可用或答不出来时返回空串，Runner 会退回第一个选项，至少把题点过掉。
    """
    ai = ai_from_config()
    if ai is None:
        return ""
    raw_options = [item for item in (question.get("options") or []) if isinstance(item, dict)]
    type_text = str(question.get("questionType") or "")
    if "多选" in type_text:
        kind = "multiple"
    elif "判断" in type_text:
        kind = "judgement"
    else:
        kind = "single"
    probe = SimpleNamespace(
        id=str(question.get("resourceId") or ""),
        type=kind,
        title=str(question.get("description") or ""),
        options=[f"{item.get('name')}. {item.get('description')}" for item in raw_options],
    )
    try:
        reply = _ask_question(ai, probe)
    except AIError:
        return ""
    if kind == "judgement":
        truthy = str(reply).strip().lower() in {"true", "t", "1", "对", "正确", "是", "√"}
        for item in raw_options:
            text = str(item.get("description") or "")
            affirmative = any(word in text for word in ("正确", "对", "是", "√"))
            if affirmative == truthy:
                return str(item.get("name") or "")
        return ""
    letters = sorted({ch for ch in re.sub(r"[^A-Za-z]", "", str(reply)).upper()})
    return ",".join(letters)


def _exam_payload(paper: chaoxing.ExamPaper) -> dict:
    return {
        "exam_id": paper.exam_id,
        "title": paper.title,
        "remain_time": paper.enc_remain_time or paper.remain_time,
        "fetched_at": paper.fetched_at,
        "attempt_id": paper.attempt_id,
        "deadline": paper.deadline or (paper.fetched_at + (paper.enc_remain_time or paper.remain_time)),
        "partial": paper.partial,
        "saved": sorted(paper.saved_ids),
        "questions": [
            {
                "id": question.id,
                "type": question.type,
                "type_code": question.type_code,
                "title": question.title,
                "options": [{"key": key, "text": text} for key, text in question.options],
                "blanks": question.blanks,
                "answer": question.answer,
            }
            for question in paper.questions
        ],
    }


def _find_exam(client: chaoxing.Client, course: chaoxing.Course, exam_id: str) -> chaoxing.Exam:
    key = _course_key(course)
    with STATE.lock:
        cached = STATE.exam_cache.get(key)
    if cached and time.time() - cached[0] < 300:
        exams = cached[1]
    else:
        exams = client.get_exams(course)
        with STATE.lock:
            if STATE.client is client:
                STATE.exam_cache[key] = (time.time(), exams)
    exam = next((item for item in exams if item.exam_id == str(exam_id)), None)
    if exam is None:
        raise chaoxing.ExamError("考试不存在或列表已变化，请刷新考试列表")
    return exam


def _load_quiz(client: chaoxing.Client, course_index: int, point_id: str, jobid: str):
    with STATE.lock:
        courses = list(STATE.courses)
    course = courses[int(course_index)]
    points = client.get_points(course)
    point = next((item for item in points if item.id == point_id), None)
    if point is None:
        raise chaoxing.ChaoxingError("章节已变化，请刷新测验列表")
    jobs, info = client.get_jobs(course, point)
    job = next((item for item in jobs if item.jobid == jobid), None)
    if job is None:
        raise chaoxing.ChaoxingError("测验已变化，请刷新测验列表")
    return course, client.get_quiz(course, job, info)


def _quiz_worker(client: chaoxing.Client, course: chaoxing.Course, point_id: str,
                 jobid: str, ai: AIClient, session_id: int) -> None:
    state = STATE
    summary: dict = {}

    def log(level: str, text: str) -> None:
        state.add_quiz_log(level, text)

    try:
        if not _session_is_current(session_id, client):
            raise chaoxing.NotLoggedIn("会话已切换，取消本次作答")
        state.set_quiz_progress(3, "读取章节")
        log("info", f"读取章节：{course.title}")
        points = client.get_points(course)
        point = next((item for item in points if item.id == point_id), None)
        if point is None:
            raise chaoxing.ChaoxingError("章节已变化，请刷新测验列表")
        state.set_quiz_progress(10, "读取任务点")
        jobs, info = client.get_jobs(course, point)
        job = next((item for item in jobs if item.jobid == jobid), None)
        if job is None:
            raise chaoxing.ChaoxingError("测验已变化，请刷新测验列表")
        state.set_quiz_progress(18, "打开测验页")
        log("info", "打开测验页…")
        quiz = client.get_quiz(course, job, info)
        if quiz.encrypted:
            if quiz.decoded:
                log("info", "检测到字体加密，已按字形映射解码")
            else:
                log("warn", "检测到字体加密，但字体解码失败，题目可能仍是乱码")
        log("ok", f"读取到 {len(quiz.questions)} 道题")
        state.set_quiz_progress(22, "AI 作答中")
        answers: dict[str, str] = {}
        total = len(quiz.questions)
        for index, question in enumerate(quiz.questions, start=1):
            if not _session_is_current(session_id, client):
                raise chaoxing.NotLoggedIn("会话已切换，取消本次作答")
            log("info", f"作答 {index}/{total}：{question.title[:40]}")
            try:
                answers[question.id] = _ask_question(ai, question)
            except AIError as exc:
                log("error", f"  第 {index} 题失败：{exc}")
                answers[question.id] = ""
            log("dim", f"  → {answers[question.id] or '未作答'}")
            state.set_quiz_progress(22 + index / max(1, total) * 68, f"作答 {index}/{total}")
        missing = sum(1 for question in quiz.questions if not answers.get(question.id))
        if not _session_is_current(session_id, client):
            raise chaoxing.NotLoggedIn("会话已切换，取消本次提交")
        state.set_quiz_progress(94, "提交答案")
        log("info", "提交答案…")
        save_only = missing > 0
        ok, message = client.submit_quiz(quiz, answers, save_only=save_only)
        summary = {
            "submitted": bool(ok and not save_only),
            "saved": bool(ok and save_only),
            "message": message,
            "count": total,
            "missing": missing,
        }
        if ok:
            log("ok", f"{'已保存' if save_only else '已提交'}：{total} 题" + (f"，{missing} 题未答" if missing else ""))
        else:
            log("error", f"提交失败：{message}")
        state.set_quiz_progress(100, "已完成")
    except chaoxing.NotLoggedIn as exc:
        log("error", str(exc))
        summary = {"submitted": False, "saved": False, "message": str(exc), "count": 0, "missing": 0}
    except (chaoxing.ChaoxingError, AIError, OSError) as exc:
        log("error", str(exc))
        summary = {"submitted": False, "saved": False, "message": str(exc), "count": 0, "missing": 0}
        state.set_quiz_progress(100, "失败")
    finally:
        with state.lock:
            if state.session_id == session_id:
                state.quiz_running = False
                state.quiz_summary = summary
                state.quiz_cache.pop(_course_key(course), None)


def _solve_quiz_item(client: chaoxing.Client, course: chaoxing.Course,
                     points: list[chaoxing.Point], item: dict, ai: AIClient,
                     log) -> dict:
    """把一个章节测验做完：取题 → AI 逐题作答 → 交卷。返回统计。"""
    point = next((entry for entry in points if entry.id == str(item.get("point_id"))), None)
    if point is None:
        raise chaoxing.ChaoxingError("章节已变化，请重新扫描")
    log("dim", "   读取任务点")
    jobs, info = client.get_jobs(course, point)
    job = next((entry for entry in jobs if entry.jobid == str(item.get("jobid"))), None)
    if job is None:
        raise chaoxing.ChaoxingError("测验已变化，请重新扫描")
    if job.is_passed:
        return {"submitted": True, "saved": False, "count": 0, "missing": 0,
                "message": "已交卷", "skipped": True}
    quiz = client.get_quiz(course, job, info)
    if quiz.encrypted:
        log("dim", "   字体加密：" + ("已解码" if quiz.decoded else "解码失败，题目可能乱码"))
    total = len(quiz.questions)
    log("info", f"   {total} 道题，AI 作答")
    answers: dict[str, str] = {}
    for index, question in enumerate(quiz.questions, start=1):
        try:
            answers[question.id] = _ask_question(ai, question)
        except AIError as exc:
            log("error", f"   第 {index} 题 AI 失败：{exc}")
            answers[question.id] = ""
        log("dim", f"   {index}/{total} {question.title[:34]} → {answers[question.id] or '未作答'}")
    missing = sum(1 for question in quiz.questions if not answers.get(question.id))
    save_only = missing > 0
    ok, message = client.submit_quiz(quiz, answers, save_only=save_only)
    return {
        "submitted": bool(ok and not save_only),
        "saved": bool(ok and save_only),
        "count": total,
        "missing": missing,
        "message": message,
    }


# ---------------------------------------------------------------------------
# 自动考试：内置隐藏浏览器（Edge + CDP）驱动试卷，AI 作答后自动交卷
# ---------------------------------------------------------------------------
EDGE_PATHS = (
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
)

EXAM_READ_JS = r"""
(() => {
  const w = document.querySelector('.questionWrap');
  if (!w) return {missing: true, body: (document.body.innerText||'').slice(0,120)};
  const qid = w.getAttribute('data');
  const ans = w.querySelector('input[name="answer'+qid+'"]') || w.querySelector('input[name="answers'+qid+'"]');
  const clock = (document.body.innerText||'').match(/([0-9]+)'\s*([0-9]+)"/);
  return {
    qid,
    field: ans ? ans.getAttribute('name') : null,
    head: (w.querySelector('.tit') || {}).innerText || '',
    stem: ((w.querySelector('.tit') || w).innerText || '').slice(0, 400),
    opts: [...w.querySelectorAll('.answerList')].map(el => ({
      key: el.getAttribute('name'),
      label: (el.querySelector('.No') || {}).textContent || '',
      text: (el.querySelector('cc') || {}).textContent || el.innerText.trim()})),
    total: (document.body.innerText.match(/(\d+)\/(\d+)/) || [])[0] || '',
    clock: clock ? [clock[1], clock[2]] : null,
  };
})()
"""


def _edge_path() -> str:
    for path in EDGE_PATHS:
        if os.path.isfile(path):
            return path
    return shutil.which("msedge") or ""


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


class _CDP:
    """极简 CDP 客户端：只需要 evaluate / navigate / setCookies。"""

    def __init__(self, url: str):
        self.ws = websocket.create_connection(url, timeout=40)
        self.seq = 0

    def call(self, method: str, **params):
        self.seq += 1
        self.ws.send(json.dumps({"id": self.seq, "method": method, "params": params}))
        while True:
            message = json.loads(self.ws.recv())
            if message.get("id") == self.seq:
                return message

    def eval(self, expr: str):
        result = self.call("Runtime.evaluate", expression=expr, returnByValue=True,
                           awaitPromise=True)
        body = result.get("result", {})
        if body.get("exceptionDetails"):
            return {"__error": str(body["exceptionDetails"])[:160]}
        return body.get("result", {}).get("value")

    def close(self) -> None:
        try:
            self.ws.close()
        except Exception:  # noqa: BLE001
            pass


def _wait_cdp(port: int, timeout: float = 30.0) -> str:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/json", timeout=2) as resp:
                pages = json.loads(resp.read().decode("utf-8"))
            for page in pages:
                if page.get("type") == "page" and page.get("webSocketDebuggerUrl"):
                    return page["webSocketDebuggerUrl"]
        except (OSError, ValueError):
            time.sleep(0.5)
    return ""


def _exam_answer_value(question, value: str) -> str:
    kind = getattr(question, "type", "single")
    if kind == "judgement":
        text = str(value).strip().lower()
        return "true" if text in {"true", "t", "1", "对", "正确", "是", "√"} else "false"
    return "".join(ch for ch in str(value).upper() if ch.isalpha()) if kind == "multiple" else str(value)


def _exam_auto_worker(client: chaoxing.Client, course: chaoxing.Course, exam: chaoxing.Exam,
                      session_id: int) -> None:
    state = STATE
    summary: dict = {}
    proc = None
    cdp = None

    def log(level: str, text: str) -> None:
        if _session_is_current(session_id, client):
            state.add_exam_log(level, text)

    def stopped() -> bool:
        return state.exam_auto_stop.is_set()

    try:
        if websocket is None:
            raise RuntimeError("缺少 websocket-client，无法驱动内置浏览器")
        edge = _edge_path()
        if not edge:
            raise RuntimeError("没有找到 Microsoft Edge")
        port = _free_port()
        profile = os.path.join(tempfile.gettempdir(), f"dsh-exam-{port}")
        log("info", f"启动内置浏览器（端口 {port}）")
        proc = subprocess.Popen(
            [edge, "--headless=new", f"--remote-debugging-port={port}",
             f"--user-data-dir={profile}", "--no-first-run", "--no-default-browser-check",
             "--disable-gpu", "about:blank"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        ws_url = _wait_cdp(port)
        if not ws_url:
            raise RuntimeError("浏览器没有就绪")
        cdp = _CDP(ws_url)
        cdp.call("Network.enable")
        cdp.call("Page.enable")
        cdp.call("Network.setCookies", cookies=[
            {"name": item.name, "value": item.value,
             "domain": item.domain or ".chaoxing.com", "path": item.path or "/",
             "secure": bool(item.secure)} for item in client.jar])

        state.set_exam_progress(3, "打开考试")
        log("info", "打开考试入口")
        cdp.call("Page.navigate", url=exam.entry_url)
        time.sleep(7)
        cover = cdp.eval("""(() => { const v=(id)=>(document.querySelector('#'+id)||{}).value||'';
          return {rel:v('testUserRelationId'), cap:v('captchaCaptchaId'),
                  chk:v('captchaCheck'), body:(document.body.innerText||'').slice(0,80)}; })()""")
        if not isinstance(cover, dict) or not cover.get("rel"):
            raise RuntimeError(f"考试入口没有拿到关系 ID：{cover}")
        relation = cover["rel"]
        log("ok", f"考试封面就绪（relation={relation}）")

        token = ""
        if str(cover.get("chk")) == "1":
            state.set_exam_progress(6, "人机验证")
            log("info", "尝试自动完成滑块验证")
            token = client.solve_exam_captcha({
                "captcha_id": cover.get("cap") or "", "need_captcha": True,
                "referer": exam.entry_url, "title": exam.title,
                "relation_id": relation, "need_face": False, "need_code": False,
                "monitor_enc": "",
            })
            log("ok", "人机验证已通过")

        start_url = (f"{client.exam_api}{chaoxing.EXAM_START_PATH}"
                     f"?courseId={course.course_id}&classId={course.clazz_id}"
                     f"&examId={exam.exam_id}&source=0&examAnswerId={relation}"
                     f"&cpi={course.cpi}&keyboardDisplayRequiresUserAction=1"
                     f"&captchavalidate={token}&jt=0&_v={time.time():.16f}#INNER")
        state.set_exam_progress(9, "进入试卷")
        log("info", "进入试卷")
        cdp.call("Page.navigate", url=start_url)
        time.sleep(9)

        ai = ai_from_config()
        if ai is None:
            raise RuntimeError("请先在 AI 接口页保存 API Key")
        answered = 0
        total = 0
        while answered < 120:
            if stopped():
                raise RuntimeError("收到停止指令，已中止自动考试")
            info = cdp.eval(EXAM_READ_JS)
            if not isinstance(info, dict) or info.get("missing"):
                raise RuntimeError(f"页面没有题目：{info}")
            total = total or (int(info["total"].split("/")[1]) if "/" in (info["total"] or "") else 0)
            if info["total"]:
                try:
                    answered_now, total_now = info["total"].split("/")
                    state.set_exam_progress(10 + int(answered_now) / max(1, int(total_now)) * 80,
                                            f"作答 {answered_now}/{total_now}")
                except ValueError:
                    pass
            question = SimpleNamespace(
                id=info["qid"], type="multiple" if "多选" in info["head"] else
                "judgement" if "判断" in info["head"] else
                "completion" if ("填空" in info["head"] or "简答" in info["head"]) else "single",
                title=re.sub(r"\s+", " ", info["stem"])[:220],
                options=[f"{o['label']}. {o['text']}" for o in info["opts"]],
            )
            value = ""
            if question.type != "completion":
                try:
                    value = _ask_question(ai, question)
                except AIError as exc:
                    log("warn", f"AI 作答失败：{exc}")
            if info.get("field"):
                cdp.eval(f"""(() => {{ const el=document.querySelector('input[name="{info['field']}"]');
                  if (el) el.value = {json.dumps(_exam_answer_value(question, value))}; return !!el; }})()""")
            answered += 1
            log("dim", f"[{info['total']}] {question.type} → {value or '未作答'}")
            if "/" in (info["total"] or ""):
                left, right = info["total"].split("/")
                if left == right:
                    clock = info.get("clock") or []
                    if len(clock) == 2:
                        remain = int(clock[0]) * 60 + int(clock[1])
                        if remain > 49 * 60:
                            wait = remain - 49 * 60 + 20
                            log("info", f"等待 {wait} 秒满足「开考 10 分钟内不允许交卷」")
                            state.set_exam_progress(92, "等待交卷窗口")
                            deadline = time.time() + wait
                            while time.time() < deadline and not stopped():
                                time.sleep(1.0)
                            if stopped():
                                raise RuntimeError("收到停止指令，已中止自动考试")
                    log("info", "交卷")
                    cdp.eval("submitForm(false, function(){}, true); 'ok'")
                    time.sleep(3)
                    cdp.eval("""(() => { const el=document.querySelector('.msg-content-ok');
                      if (el) el.click(); return !!el; })()""")
                    time.sleep(8)
                    text = cdp.eval("document.body.innerText.slice(0,200)") or ""
                    log("ok", f"交卷结果：{text[:80]}")
                    summary = {"submitted": True, "message": text[:120]}
                    break
            cdp.eval("document.querySelector('#nextQuestion').click(); 'ok'")
            moved = False
            for _ in range(60):
                time.sleep(0.35)
                nxt = cdp.eval(EXAM_READ_JS)
                if isinstance(nxt, dict) and nxt.get("qid") and nxt.get("qid") != info.get("qid"):
                    moved = True
                    break
            if not moved:
                raise RuntimeError("翻页超时")
        state.set_exam_progress(100, "已完成")
        log("ok", f"自动考试结束，共处理 {answered} 题")
    except Exception as exc:  # noqa: BLE001
        log("error", f"{type(exc).__name__}: {exc}")
        state.set_exam_progress(100, "失败")
        summary = {"submitted": False, "message": str(exc)}
    finally:
        if cdp is not None:
            cdp.close()
        if proc is not None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
        with state.lock:
            if state.session_id == session_id:
                state.exam_auto_running = False
                state.exam_auto_summary = summary
                state.exam_cache.pop(_course_key(course), None)


def _quiz_solve_all_worker(client: chaoxing.Client,
                           entries: list[tuple[int, chaoxing.Course]],
                           ai: AIClient, session_id: int, limit: int = 0) -> None:
    """把选中课程里所有未完成的章节测验逐个做完。"""
    state = STATE
    solved = failed = skipped = 0
    total = 0
    stopped = False
    summary: dict = {}

    def log(level: str, text: str) -> None:
        if _session_is_current(session_id, client):
            state.add_quiz_log(level, text)

    try:
        items: list[dict] = []
        courses_by_index: dict[int, chaoxing.Course] = {}
        for course_index, course in entries:
            courses_by_index[course_index] = course
            cached = state.quiz_cache.get(_course_key(course))
            if cached:
                log("dim", f"{course.title}：使用已扫描的测验列表")
                items.extend({**item, "course_index": course_index} for item in cached[1])
                continue
            log("info", f"扫描 {course.title} 的章节测验…")
            scanned = _scan_course_quizzes(client, course, course_index, log=log)
            with state.lock:
                state.quiz_cache[_course_key(course)] = (time.time(), scanned)
            items.extend(scanned)

        pending = [item for item in items if not item.get("passed")]
        if limit > 0:
            pending = pending[:limit]
        total = len(pending)
        if not total:
            log("ok", "没有待作答的章节测验")
            summary = {"batch": True, "solved": 0, "failed": 0, "skipped": 0,
                       "count": 0, "stopped": False}
            return
        log("info", f"待作答 {total} 个章节测验")

        points_cache: dict[int, list[chaoxing.Point]] = {}
        for position, item in enumerate(pending, start=1):
            if state.quiz_stop.is_set():
                stopped = True
                log("warn", "收到停止指令，已中止批量作答")
                break
            if not _session_is_current(session_id, client):
                raise chaoxing.NotLoggedIn("会话已切换，取消批量作答")
            course_index = int(item.get("course_index") or 0)
            course = courses_by_index.get(course_index)
            if course is None:
                continue
            label = f"{item.get('chapter') or ''} · {item.get('name') or ''}".strip(" ·")
            state.set_quiz_progress((position - 1) / total * 100, f"[{position}/{total}] {label}")
            log("info", f"[{position}/{total}] {label}")
            try:
                if course_index not in points_cache:
                    points_cache[course_index] = client.get_points(course)
                result = _solve_quiz_item(client, course, points_cache[course_index],
                                          item, ai, log)
                if result.get("skipped"):
                    skipped += 1
                    log("dim", "   已交卷，跳过")
                elif result.get("submitted"):
                    solved += 1
                    log("ok", f"   ✔ 已交卷：{result.get('count')} 题"
                              + (f"，{result.get('missing')} 题未答" if result.get("missing") else ""))
                else:
                    failed += 1
                    log("error", f"   ✘ 只暂存未交卷：{result.get('message')}")
            except chaoxing.NotLoggedIn:
                raise
            except (chaoxing.ChaoxingError, AIError, OSError) as exc:
                failed += 1
                log("error", f"   ✘ 失败：{exc}")
            state.set_quiz_progress(position / total * 100, f"[{position}/{total}] {label}")
        summary = {"batch": True, "solved": solved, "failed": failed, "skipped": skipped,
                   "count": total, "stopped": stopped}
        state.set_quiz_progress(100, "已完成" if not stopped else "已停止")
        log("info", f"批量作答结束：交卷 {solved}，失败 {failed}，跳过 {skipped}")
    except chaoxing.NotLoggedIn as exc:
        log("error", str(exc))
        summary = {"batch": True, "solved": solved, "failed": failed, "skipped": skipped,
                   "count": total, "stopped": stopped, "error": str(exc)}
    except Exception as exc:  # noqa: BLE001
        log("error", f"{type(exc).__name__}: {exc}")
        summary = {"batch": True, "solved": solved, "failed": failed, "skipped": skipped,
                   "count": total, "stopped": stopped, "error": str(exc)}
    finally:
        with state.lock:
            if state.session_id == session_id:
                state.quiz_running = False
                state.quiz_summary = summary
                state.quiz_cache.clear()


def _scan_worker(client: chaoxing.Client, entries: list[tuple[int, chaoxing.Course]],
                 force: bool, session_id: int) -> None:
    state = STATE
    all_items: list[dict] = []
    def note(level: str, text: str) -> None:
        if _session_is_current(session_id, client):
            state.add_scan_log(level, text)

    try:
        if not _session_is_current(session_id, client):
            raise chaoxing.NotLoggedIn("会话已切换，取消本次扫描")
        note("info", "开始扫描章节测验…")
        for position, (course_index, course) in enumerate(entries):
            if not _session_is_current(session_id, client):
                raise chaoxing.NotLoggedIn("会话已切换，取消本次扫描")
            key = _course_key(course)
            cached = state.quiz_cache.get(key)
            if cached and not force and time.time() - cached[0] < 300:
                # 缓存行里的下标可能属于旧课程顺序；命中时按本次请求重写。
                items = [
                    {**item, "course_index": course_index}
                    for item in cached[1]
                ]
                note("dim", f"{course.title}：使用缓存")
            else:
                def progress(percent: float, text: str, pos=position, title=course.title) -> None:
                    if not _session_is_current(session_id, client):
                        return
                    overall = ((pos + percent / 100) / len(entries)) * 100
                    state.set_scan_progress(overall, f"{title} · {text}")

                items = _scan_course_quizzes(
                    client, course, course_index, progress=progress, log=note
                )
                if not _session_is_current(session_id, client):
                    raise chaoxing.NotLoggedIn("会话已切换，取消本次扫描")
                with state.lock:
                    state.quiz_cache[key] = (time.time(), items)
            all_items.extend(items)
        if not _session_is_current(session_id, client):
            raise chaoxing.NotLoggedIn("会话已切换，扫描结果已丢弃")
        with state.lock:
            state.scan_result = {"quizzes": all_items}
        state.add_scan_log("ok", f"扫描完成：共 {len(all_items)} 条测验")
        state.set_scan_progress(100, "扫描完成")
    except chaoxing.NotLoggedIn as exc:
        if _session_is_current(session_id, client):
            state.add_scan_log("error", str(exc))
            with state.lock:
                state.scan_result = {"quizzes": all_items, "error": str(exc)}
            state.set_scan_progress(100, "扫描失败")
    except (chaoxing.ChaoxingError, OSError) as exc:
        if _session_is_current(session_id, client):
            state.add_scan_log("error", str(exc))
            with state.lock:
                state.scan_result = {"quizzes": all_items, "error": str(exc)}
            state.set_scan_progress(100, "扫描失败")
    except Exception as exc:  # noqa: BLE001
        if _session_is_current(session_id, client):
            state.add_scan_log("error", f"{type(exc).__name__}: {exc}")
            with state.lock:
                state.scan_result = {"quizzes": all_items, "error": str(exc)}
            state.set_scan_progress(100, "扫描失败")
    finally:
        with state.lock:
            if state.session_id == session_id:
                state.scan_running = False


def _brush_worker(client: chaoxing.Client, courses: list[chaoxing.Course], options: chaoxing.Options,
                  session_id: int) -> None:
    def emit(level: str, text: str) -> None:
        STATE.add_log(level, text)

    def progress(percent: int, text: str) -> None:
        STATE.set_progress(percent, text)

    def on_stats(stats: dict) -> None:
        with STATE.lock:
            STATE.stats = {
                "done": stats.get("done", 0),
                "failed": stats.get("failed", 0),
                "skipped": stats.get("skipped", 0),
            }

    started = time.time()
    runner = chaoxing.Runner(client, options, STATE.stop_event, emit, progress, on_stats,
                             answer_ai=_video_quiz_answer, answer_quiz=_brush_quiz_answer)

    def partial(error: Optional[str] = None) -> dict:
        summary = {
            "done": runner.stats["done"],
            "failed": runner.stats["failed"],
            "skipped": runner.stats["skipped"],
            "chapters": runner.stats["chapters"],
            "unconfirmed": len(runner.unconfirmed),
            "elapsed": round(time.time() - started),
            "stopped": STATE.stop_event.is_set(),
        }
        if error:
            summary["error"] = error
        return summary

    try:
        summary = runner.run(courses)
    except chaoxing.NotLoggedIn:
        emit("error", "登录已失效，请重新登录")
        summary = partial("登录已失效")
    except Exception as exc:  # noqa: BLE001 - 兜底，保证线程状态复位
        emit("error", f"运行异常：{exc}")
        summary = partial(str(exc))
    finally:
        with STATE.lock:
            current = STATE.session_id == session_id
            if current:
                STATE.stats = {
                    "done": summary.get("done", 0),
                    "failed": summary.get("failed", 0),
                    "skipped": summary.get("skipped", 0),
                }
        if current:
            STATE.finish(summary)


class Handler(BaseHTTPRequestHandler):
    server_version = "ChaoxingHelper/1.1.16"
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):  # 静默
        return

    # -- 响应工具 ----------------------------------------------------------
    def _send(self, status: int, body: bytes, content_type: str,
              extra: Optional[dict] = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if extra:
            for key, value in extra.items():
                self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, payload: dict, status: int = 200) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self._send(status, body, "application/json; charset=utf-8")

    def _error(self, message: str, status: int = 400) -> None:
        self._json({"ok": False, "error": message}, status)

    def _reject(self, message: str, status: int = 403) -> None:
        """拒绝请求时直接断开连接，避免未读的请求体污染下一个请求。"""
        self.close_connection = True
        self._error(message, status)

    def _read_json(self) -> dict:
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        try:
            data = json.loads(raw.decode("utf-8"))
            return data if isinstance(data, dict) else {}
        except (UnicodeDecodeError, json.JSONDecodeError):
            return {}

    # -- 请求校验 ----------------------------------------------------------
    def _host_allowed(self) -> bool:
        """只接受回环地址，挡住 DNS rebinding。"""
        host = (self.headers.get("Host") or "").strip().lower()
        if not host:
            return True
        if host.startswith("["):
            return host.startswith("[::1]")
        return host.rsplit(":", 1)[0] in {"127.0.0.1", "localhost"}

    def _json_request_allowed(self) -> bool:
        """只接受本机页面发来的 JSON，挡住跨站表单提交。"""
        origin = (self.headers.get("Origin") or "").strip().rstrip("/")
        if origin:
            port = self.server.server_port
            allowed = {
                f"http://127.0.0.1:{port}",
                f"http://localhost:{port}",
                f"http://[::1]:{port}",
            }
            if origin not in allowed:
                return False
        content_type = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
        return content_type in {"", "application/json"}

    def _request_is_current(self, client) -> bool:
        with STATE.lock:
            return (
                STATE.client is client
                and STATE.session_id == getattr(self, "_request_session", STATE.session_id)
            )

    def _drop_session(self, client=None, session_id: int | None = None,
                      message: str = "登录已失效，请重新登录") -> None:
        """只允许当前会话的 401 清账号；旧请求迟到时不得清掉新登录。"""
        with STATE.lock:
            stale = (
                (session_id is not None and session_id != STATE.session_id)
                or (client is not None and STATE.client is not client)
            )
            if stale:
                current = False
            else:
                current = True
                STATE.client = None
                STATE.restore_attempted = True
                STATE.session_id += 1
                STATE.stop_event.set()
                STATE.reset_session()
        if not current:
            self._error("会话已切换，请重试", 409)
            return
        self._error(message, 401)

    # -- 静态文件 ----------------------------------------------------------
    def _static(self, path: str) -> None:
        if path in ("", "/"):
            path = "/index.html"
        relative = urllib.parse.unquote(path).lstrip("/")
        full = os.path.normpath(os.path.join(WEB_DIR, relative))
        if not full.startswith(os.path.normpath(WEB_DIR) + os.sep):
            return self._error("Not found", 404)
        if not os.path.isfile(full):
            return self._error("Not found", 404)
        with open(full, "rb") as handle:
            body = handle.read()
        content_type = MIME.get(os.path.splitext(full)[1].lower(), "application/octet-stream")
        self._send(200, body, content_type)

    # -- 路由 --------------------------------------------------------------
    def do_GET(self) -> None:  # noqa: N802
        if not self._host_allowed():
            return self._reject("非法的 Host")
        parsed = urllib.parse.urlparse(self.path)
        if not parsed.path.startswith("/api/"):
            return self._static(parsed.path)
        with STATE.lock:
            self._request_client = STATE.client
            self._request_session = STATE.session_id
        try:
            self._api_get(parsed)
        except chaoxing.NotLoggedIn:
            self._drop_session(self._request_client, self._request_session)
        except chaoxing.ChaoxingError as exc:
            self._error(str(exc), 400)
        except Exception as exc:  # noqa: BLE001
            self._error(f"服务器错误：{exc}", 500)

    def do_POST(self) -> None:  # noqa: N802
        if not self._host_allowed():
            return self._reject("非法的 Host")
        parsed = urllib.parse.urlparse(self.path)
        if not parsed.path.startswith("/api/"):
            return self._error("Not found", 404)
        if not self._json_request_allowed():
            return self._reject("只接受本机页面的 JSON 请求")
        with STATE.lock:
            self._request_client = STATE.client
            self._request_session = STATE.session_id
        try:
            self._api_post(parsed)
        except chaoxing.LoginError as exc:
            self._error(str(exc), 400)
        except chaoxing.NotLoggedIn:
            self._drop_session(self._request_client, self._request_session)
        except chaoxing.ChaoxingError as exc:
            self._error(str(exc), 400)
        except Exception as exc:  # noqa: BLE001
            self._error(f"服务器错误：{exc}", 500)

    def _api_get(self, parsed) -> None:
        query = urllib.parse.parse_qs(parsed.query)
        route = parsed.path

        if route == "/api/session":
            STATE.restore_login()
            with STATE.lock:
                return self._json({
                    "ok": True,
                    "logged_in": bool(STATE.client and STATE.client.uid),
                    "name": STATE.client.name if STATE.client else "",
                })

        if route == "/api/session/saved":
            return self._json({
                "ok": True,
                "saved": bool(session_store.load()),
                "logged_in": bool(STATE.client and STATE.client.uid),
            })

        if route == "/api/status":
            try:
                since = int((query.get("since") or ["0"])[0])
            except ValueError:
                since = 0
            return self._json(STATE.snapshot(since))

        if route == "/api/qrcode/status":
            with STATE.lock:
                qr_client = STATE.qr_client
                created = STATE.qr_created
            if qr_client is None:
                return self._json({"ok": True, "state": "expired"})
            if time.time() - created > QR_TTL:
                with STATE.lock:
                    STATE.qr_client = None
                return self._json({"ok": True, "state": "expired"})
            result = qr_client.qr_poll()
            with STATE.lock:
                if STATE.qr_client is not qr_client:
                    # 取消/重新生成二维码后，旧轮询不能继续登录。
                    return self._json({"ok": True, "state": "cancelled"})
            if result.get("state") == "confirmed":
                with STATE.lock:
                    if STATE.task_active():
                        STATE.qr_client = None
                        busy = True
                    else:
                        busy = False
                        STATE.client = qr_client
                        STATE.qr_client = None
                        STATE.session_id += 1
                        STATE.reset_session()
                if busy:
                    return self._error("已有任务在运行，二维码登录未生效", 409)
                remember = (query.get("remember") or ["1"])[0] == "1"
                if remember:
                    saved = _save_login(qr_client)
                else:
                    session_store.clear()
                    saved = False
                STATE.add_log("ok", f"扫码登录成功：{result.get('name') or qr_client.uid}")
                return self._json({"ok": True, "remembered": saved, **result})
            elif result.get("state") in ("cancelled", "error"):
                with STATE.lock:
                    if STATE.qr_client is qr_client:
                        STATE.qr_client = None
            return self._json({"ok": True, **result})

        if route == "/api/graphics":
            safe = bool((load_config().get("ui") or {}).get("safe_graphics"))
            return self._json({"ok": True, "safe": safe, "restart_required": True})

        if route == "/api/ai/config":
            data = load_config().get("ai") or {}
            return self._json({
                "ok": True,
                "base_url": data.get("base_url") or "https://api.deepseek.com",
                "model": data.get("model") or "deepseek-chat",
                "reasoning_effort": data.get("reasoning_effort") or "",
                "has_key": bool(data.get("api_key")),
            })

        if route == "/api/ai/models":
            client = ai_from_config()
            if client is None:
                return self._error("请先保存 API Key", 400)
            try:
                models = client.list_models()
            except AIError as exc:
                return self._error(str(exc), 400)
            return self._json({"ok": True, "models": models})

        if route == "/api/quiz/scan/status":
            try:
                since = int((query.get("since") or ["0"])[0])
            except ValueError:
                since = 0
            return self._json(STATE.scan_snapshot(since))

        if route == "/api/quiz/status":
            try:
                since = int((query.get("since") or ["0"])[0])
            except ValueError:
                since = 0
            return self._json(STATE.quiz_snapshot(since))

        if route == "/api/quiz/detail":
            client = self._require_client()
            try:
                index = int((query.get("course_index") or ["-1"])[0])
                point_id = (query.get("point_id") or [""])[0]
                jobid = (query.get("jobid") or [""])[0]
                _course, quiz = _load_quiz(client, index, point_id, jobid)
            except (chaoxing.ChaoxingError, ValueError, IndexError) as exc:
                return self._error(str(exc), 400)
            if quiz.completed:
                with STATE.lock:
                    STATE.quiz_done.add(_quiz_done_key(_course, jobid))
                    STATE.quiz_cache.pop(_course_key(_course), None)
            return self._json({
                "ok": True,
                "completed": quiz.completed,
                "score": quiz.score,
                "encrypted": quiz.encrypted,
                "questions": [
                    {"id": q.id, "type": q.type, "title": q.title, "options": q.options}
                    for q in quiz.questions
                ],
            })

        if route == "/api/exams":
            client = self._require_client()
            with STATE.lock:
                if STATE.running:
                    return self._error("正在刷课，请先停止", 409)
                all_courses = list(STATE.courses)
            raw = (query.get("indices") or [""])[0]
            indices = []
            for part in raw.split(","):
                try:
                    index = int(part)
                except ValueError:
                    continue
                if 0 <= index < len(all_courses):
                    indices.append(index)
            if not indices:
                return self._error("请先在刷课页勾选要读取的课程", 400)
            refresh = (query.get("refresh") or ["0"])[0] == "1"
            items = []
            errors = []
            for index in indices:
                course = all_courses[index]
                key = _course_key(course)
                with STATE.lock:
                    cached = STATE.exam_cache.get(key)
                if cached and not refresh and time.time() - cached[0] < 300:
                    exams = cached[1]
                else:
                    try:
                        exams = client.get_exams(course)
                    except chaoxing.NotLoggedIn:
                        raise
                    except (chaoxing.ChaoxingError, OSError) as exc:
                        errors.append(f"{course.title}：{exc}")
                        continue
                    if not self._request_is_current(client):
                        return self._error("会话已切换，请重试", 409)
                    with STATE.lock:
                        STATE.exam_cache[key] = (time.time(), exams)
                for exam in exams:
                    item = {
                        "course": course.title,
                        "course_index": index,
                        "exam_id": exam.exam_id,
                        "title": exam.title,
                        "status": exam.status,
                        "expire": exam.expire,
                        # 「待重考」也是已交过卷的状态：必须先 restartOp 才能重新开考
                        "completed": ("已完成" in exam.status) or ("待重考" in exam.status),
                    }
                    retake_ready = "待重考" in exam.status
                    item["retake_ready"] = retake_ready
                    if item["completed"]:
                        # 已完成的考试才有成绩和重考次数，顺手从结果页带出来
                        try:
                            result = client.exam_result(course, exam)
                        except (chaoxing.ChaoxingError, OSError):
                            result = {}
                        item["score"] = result.get("score")
                        item["final_score"] = result.get("final_score")
                        item["retake_allowed"] = result.get("retake_allowed") or 0
                        item["retake_used"] = result.get("retake_used") or 0
                        item["retake_left"] = max(
                            0, item["retake_allowed"] - item["retake_used"])
                        if retake_ready and not item["retake_left"]:
                            # 「待重考」本身说明至少还有一次；次数详情在结果页里，
                            # 这个状态下拿不到，就先按 1 次可用来给出入口。
                            item["retake_left"] = 1
                    items.append(item)
            items.sort(key=lambda item: (item["completed"], item["course"], item["title"]))
            return self._json({"ok": True, "exams": items, "errors": errors})

        if route == "/api/exam/cover":
            client = self._require_client()
            try:
                index = int((query.get("course_index") or ["-1"])[0])
            except ValueError:
                index = -1
            with STATE.lock:
                if not (0 <= index < len(STATE.courses)):
                    return self._error("课程不存在，请刷新课程列表", 404)
                course = STATE.courses[index]
            exam_id = (query.get("exam_id") or [""])[0]
            try:
                exam = _find_exam(client, course, exam_id)
                cover = client.exam_cover(course, exam)
            except chaoxing.ExamCompleted as exc:
                return self._json({"ok": True, "completed": True, "message": str(exc)})
            except (chaoxing.ChaoxingError, OSError) as exc:
                return self._error(str(exc), 400)
            return self._json({
                "ok": True,
                "completed": False,
                "title": cover["title"],
                "need_face": cover["need_face"],
                "need_captcha": cover["need_captcha"],
                "need_code": cover["need_code"],
            })

        if route == "/api/quizzes":
            client = self._require_client()
            with STATE.lock:
                if STATE.running:
                    return self._error("正在刷课，请先停止", 409)
                all_courses = list(STATE.courses)
            raw = (query.get("indices") or [""])[0]
            courses = []
            for part in raw.split(","):
                try:
                    index = int(part)
                except ValueError:
                    continue
                if 0 <= index < len(all_courses):
                    courses.append(all_courses[index])
            if not courses:
                return self._error("请先在刷课页勾选要读取的课程", 400)
            items = []
            refresh = (query.get("refresh") or ["0"])[0] == "1"
            for course in courses:
                course_index = all_courses.index(course)
                key = _course_key(course)
                cached = STATE.quiz_cache.get(key)
                if cached and not refresh and time.time() - cached[0] < 300:
                    items.extend({
                        **item, "course_index": course_index
                    } for item in cached[1])
                    continue
                try:
                    course_items = _scan_course_quizzes(client, course, course_index)
                except (chaoxing.ChaoxingError, OSError):
                    continue
                if not self._request_is_current(client):
                    return self._error("会话已切换，请重试", 409)
                with STATE.lock:
                    STATE.quiz_cache[key] = (time.time(), course_items)
                items.extend(course_items)
            return self._json({"ok": True, "quizzes": items})

        if route == "/api/courses":
            client = self._require_client()
            courses = client.get_courses()
            if not self._request_is_current(client):
                return self._error("会话已切换，请重试", 409)
            with STATE.lock:
                STATE.courses = courses
            return self._json({
                "ok": True,
                "courses": [
                    {"index": index, "title": course.title, "teacher": course.teacher,
                     "desc": course.desc}
                    for index, course in enumerate(courses)
                ],
            })

        if route == "/api/chapters":
            client = self._require_client()
            if STATE.running:
                return self._error("正在刷课，请先停止", 409)
            try:
                index = int((query.get("index") or ["-1"])[0])
            except ValueError:
                index = -1
            with STATE.lock:
                if not (0 <= index < len(STATE.courses)):
                    return self._error("课程不存在，请刷新课程列表", 404)
                course = STATE.courses[index]
            points = []
            units = done_tasks = total_tasks = 0
            if hasattr(client, "get_structure"):
                units, points, done_tasks, total_tasks = client.get_structure(course)
            else:
                points = client.get_points(course)
            return self._json({
                "ok": True,
                "course": course.title,
                "units": units,
                "done_tasks": done_tasks,
                "total_tasks": total_tasks,
                "chapters": [
                    {"title": point.title, "finished": point.finished,
                     "locked": point.locked, "jobs": point.job_count}
                    for point in points
                ],
            })

        return self._error("Not found", 404)

    def _api_post(self, parsed) -> None:
        route = parsed.path
        payload = self._read_json()

        if route == "/api/session/auto":
            enabled = bool(payload.get("enabled"))
            if enabled:
                client = self._require_client()
                saved = _save_login(client)
                if not saved:
                    return self._error("保存登录信息失败，请检查磁盘权限", 400)
                with STATE.lock:
                    STATE.restore_attempted = False
            else:
                session_store.clear()
                with STATE.lock:
                    STATE.restore_attempted = True
                saved = False
            return self._json({"ok": True, "saved": saved})

        if route == "/api/session/clear":
            session_store.clear()
            with STATE.lock:
                STATE.restore_attempted = True
            return self._json({"ok": True, "saved": False})

        if route == "/api/login":
            if STATE.task_active():
                return self._error("已有任务在运行，请先停止或等待结束", 409)
            mode = payload.get("mode") or "password"
            client = CLIENT_FACTORY()
            if mode == "cookie":
                cookie = (payload.get("cookie") or "").strip()
                if not cookie:
                    return self._error("请先粘贴 Cookie")
                client.set_cookie_string(cookie)
                if not client.check_login():
                    return self._error("Cookie 无效或已过期，请重新从浏览器复制")
            else:
                username = (payload.get("username") or "").strip()
                password = payload.get("password") or ""
                if not username or not password:
                    return self._error("请填写账号和密码")
                client.login_with_password(username, password)
            remember = bool(payload.get("remember", True))
            with STATE.lock:
                if STATE.task_active():
                    return self._error("已有任务在运行，请先停止或等待结束", 409)
                STATE.client = client
                STATE.session_id += 1
                if remember:
                    saved = _save_login(client)
                else:
                    session_store.clear()
                    saved = False
                STATE.reset_session()
            STATE.add_log("ok", f"登录成功：{client.name or client.uid}")
            return self._json({"ok": True, "name": client.name or client.uid, "remembered": saved})

        if route == "/api/graphics":
            safe = bool(payload.get("safe"))
            config = load_config()
            config.setdefault("ui", {})["safe_graphics"] = safe
            save_config(config)
            return self._json({"ok": True, "safe": safe, "restart_required": True})

        if route == "/api/ai/config":
            config = load_config()
            ai = config.setdefault("ai", {})
            ai["base_url"] = (payload.get("base_url") or "https://api.deepseek.com").strip()
            ai["model"] = (payload.get("model") or "deepseek-chat").strip()
            ai["reasoning_effort"] = (payload.get("reasoning_effort") or "").strip()
            key = (payload.get("api_key") or "").strip()
            if key:
                ai["api_key"] = key
            save_config(config)
            return self._json({"ok": True, "has_key": bool(ai.get("api_key")), "model": ai["model"]})

        if route == "/api/ai/test":
            client = ai_from_config()
            if client is None:
                return self._error("请先填写并保存 API Key", 400)
            try:
                reply = client.test()
            except AIError as exc:
                return self._error(str(exc), 400)
            return self._json({"ok": True, "reply": reply, "model": client.model})

        if route == "/api/quiz/solve":
            client = self._require_client()
            with STATE.lock:
                courses = list(STATE.courses)
                request_session = STATE.session_id
            try:
                index = int(payload.get("course_index"))
                course = courses[index]
            except (TypeError, ValueError, IndexError):
                return self._error("课程索引无效，请刷新测验列表", 400)
            point_id = str(payload.get("point_id") or "")
            jobid = str(payload.get("jobid") or "")
            ai = ai_from_config()
            if ai is None:
                return self._error("请先在 AI 接口页保存 API Key", 400)
            with STATE.lock:
                if (STATE.client is not client
                        or STATE.session_id != request_session):
                    return self._error("会话已切换，请重试", 409)
                if STATE.task_active():
                    return self._error("已有任务在运行，请稍候", 409)
                session_id = STATE.session_id
                STATE.quiz_running = True
                STATE.quiz_logs.clear()
                STATE.quiz_seq = 0
                STATE.quiz_percent = 0
                STATE.quiz_current = "准备"
                STATE.quiz_summary = None
                STATE.quiz_cache.pop(_course_key(course), None)
            threading.Thread(
                target=_quiz_worker,
                args=(client, course, point_id, jobid, ai, session_id),
                daemon=True,
                name="quiz-worker",
            ).start()
            return self._json({"ok": True})

        if route == "/api/quizzes/solve-all":
            client = self._require_client()
            ai = ai_from_config()
            if ai is None:
                return self._error("请先在 AI 接口页保存 API Key", 400)
            with STATE.lock:
                all_courses = list(STATE.courses)
                entries: list[tuple[int, chaoxing.Course]] = []
                for raw in payload.get("indices") or []:
                    try:
                        index = int(raw)
                    except (TypeError, ValueError):
                        continue
                    if 0 <= index < len(all_courses):
                        entries.append((index, all_courses[index]))
                if not entries:
                    return self._error("请先选择要作答的课程", 400)
                try:
                    limit = max(0, int(payload.get("limit") or 0))
                except (TypeError, ValueError):
                    limit = 0
                if STATE.client is not client:
                    return self._error("会话已切换，请重试", 409)
                if STATE.task_active():
                    return self._error("已有任务在运行，请稍候", 409)
                session_id = STATE.session_id
                STATE.quiz_running = True
                STATE.quiz_stop.clear()
                STATE.quiz_logs.clear()
                STATE.quiz_seq = 0
                STATE.quiz_percent = 0
                STATE.quiz_current = "准备"
                STATE.quiz_summary = None
            threading.Thread(
                target=_quiz_solve_all_worker,
                args=(client, entries, ai, session_id, limit),
                daemon=True,
                name="quiz-solve-all",
            ).start()
            return self._json({"ok": True})

        if route == "/api/quiz/stop":
            with STATE.lock:
                STATE.quiz_stop.set()
            return self._json({"ok": True})

        if route == "/api/exam/ai-all":
            client = self._require_client()
            ai = ai_from_config()
            if ai is None:
                return self._error("请先在 AI 接口页保存 API Key", 400)
            exam_id = str(payload.get("exam_id") or "")
            with STATE.lock:
                paper = STATE.exam_papers.get(exam_id)
            if paper is None:
                return self._error("考试会话已失效，请重新进入考试", 404)
            answers: dict[str, str] = {}
            failed = 0
            for index, question in enumerate(paper.questions):
                try:
                    value = _ask_question(ai, question)
                except AIError:
                    failed += 1
                    continue
                answers[question.id] = value
                raw = value
                if question.type == "completion":
                    parts = [part.strip() for part in re.split(r"[|\n]", value) if part.strip()]
                    raw = parts if parts else [value]
                elif question.type == "multiple" and isinstance(value, str):
                    raw = list(value)
                try:
                    client.save_exam_answer(paper, index, question, raw)
                except chaoxing.ExamError as exc:
                    return self._error(str(exc), 409)
                except (chaoxing.ChaoxingError, OSError) as exc:
                    return self._error(str(exc), 400)
            return self._json({
                "ok": True,
                "answers": answers,
                "saved": sorted(paper.saved_ids),
                "failed": failed,
                "count": len(paper.questions),
            })

        if route == "/api/quiz/ai":
            ai = ai_from_config()
            if ai is None:
                return self._error("请先在 AI 接口页保存 API Key", 400)
            answers = {}
            for raw in payload.get("questions") or []:
                question = SimpleNamespace(
                    id=str(raw.get("id") or ""),
                    type=str(raw.get("type") or "unknown"),
                    title=str(raw.get("title") or ""),
                    options=list(raw.get("options") or []),
                )
                try:
                    answers[question.id] = _ask_question(ai, question)
                except AIError as exc:
                    return self._error(str(exc), 400)
            return self._json({"ok": True, "answers": answers})

        if route == "/api/quiz/submit":
            client = self._require_client()
            try:
                index = int(payload.get("course_index"))
                _course, quiz = _load_quiz(
                    client,
                    index,
                    str(payload.get("point_id") or ""),
                    str(payload.get("jobid") or ""),
                )
            except (chaoxing.ChaoxingError, ValueError, IndexError) as exc:
                return self._error(str(exc), 400)
            answers = {str(key): str(value) for key, value in (payload.get("answers") or {}).items()}
            missing = sum(1 for q in quiz.questions if not answers.get(q.id))
            save_only = bool(payload.get("save_only")) or missing > 0
            try:
                ok, message = client.submit_quiz(quiz, answers, save_only=save_only)
            except chaoxing.ChaoxingError as exc:
                return self._error(str(exc), 400)
            submitted = bool(ok and not save_only)
            saved = bool(ok and save_only)
            if submitted:
                with STATE.lock:
                    STATE.quiz_done.add(_quiz_done_key(_course, str(payload.get("jobid") or "")))
                    STATE.quiz_cache.pop(_course_key(_course), None)
            return self._json({
                "ok": True,
                "submitted": submitted,
                "saved": saved,
                "message": message,
                "count": len(quiz.questions),
                "missing": missing,
            })

        if route == "/api/exam/auto":
            client = self._require_client()
            with STATE.lock:
                if STATE.task_active():
                    return self._error("有任务在运行，请先停止", 409)
                courses = list(STATE.courses)
            try:
                index = int(payload.get("course_index"))
                course = courses[index]
            except (TypeError, ValueError, IndexError):
                return self._error("课程索引无效，请刷新考试列表", 400)
            exam_id = str(payload.get("exam_id") or "")
            try:
                exam = _find_exam(client, course, exam_id)
            except chaoxing.NotLoggedIn:
                raise
            except (chaoxing.ChaoxingError, chaoxing.ExamError, OSError) as exc:
                return self._error(str(exc), 400)
            if "已完成" in exam.status and "待重考" not in exam.status:
                return self._error("该考试已完成，先点「重考」再用自动考试", 400)
            if websocket is None:
                return self._error("缺少 websocket-client 依赖", 400)
            if not _edge_path():
                return self._error("没有找到 Microsoft Edge", 400)
            if ai_from_config() is None:
                return self._error("请先在 AI 接口页保存 API Key", 400)
            with STATE.lock:
                if STATE.client is not client:
                    return self._error("会话已切换，请重试", 409)
                session_id = STATE.session_id
                STATE.exam_auto_running = True
                STATE.exam_auto_stop.clear()
                STATE.exam_auto_logs.clear()
                STATE.exam_auto_seq = 0
                STATE.exam_auto_percent = 0
                STATE.exam_auto_current = "准备"
                STATE.exam_auto_summary = None
                STATE.exam_cache.pop(_course_key(course), None)
            threading.Thread(
                target=_exam_auto_worker,
                args=(client, course, exam, session_id),
                daemon=True,
                name="exam-auto",
            ).start()
            return self._json({"ok": True})

        if route == "/api/exam/auto/status":
            try:
                since = int((query.get("since") or ["0"])[0])
            except ValueError:
                since = 0
            return self._json(STATE.exam_auto_snapshot(since))

        if route == "/api/exam/auto/stop":
            with STATE.lock:
                STATE.exam_auto_stop.set()
            return self._json({"ok": True})

        if route == "/api/exam/retake":
            client = self._require_client()
            with STATE.lock:
                if STATE.task_active():
                    return self._error("有任务在运行，请先停止", 409)
                courses = list(STATE.courses)
            try:
                index = int(payload.get("course_index"))
                course = courses[index]
            except (TypeError, ValueError, IndexError):
                return self._error("课程索引无效，请刷新考试列表", 400)
            exam_id = str(payload.get("exam_id") or "")
            try:
                exam = _find_exam(client, course, exam_id)
                result = client.restart_exam(course, exam)
            except chaoxing.NotLoggedIn:
                raise
            except (chaoxing.ChaoxingError, chaoxing.ExamError, OSError) as exc:
                return self._error(str(exc), 400)
            with STATE.lock:
                STATE.exam_cache.pop(_course_key(course), None)
                STATE.exam_papers.pop(exam_id, None)
            return self._json({"ok": True, **result})

        if route == "/api/exam/start":
            client = self._require_client()
            with STATE.lock:
                if STATE.task_active():
                    return self._error("已有任务在运行，请先停止或等待结束", 409)
                STATE.exam_starting = True
                request_session = STATE.session_id
                courses = list(STATE.courses)
            try:
                try:
                    index = int(payload.get("course_index"))
                    course = courses[index]
                except (TypeError, ValueError, IndexError):
                    return self._error("课程索引无效，请刷新考试列表", 400)
                exam_id = str(payload.get("exam_id") or "")
                code = str(payload.get("code") or "")
                with STATE.lock:
                    existing = STATE.exam_papers.get(exam_id)
                if existing is not None:
                    return self._json({"ok": True, "paper": _exam_payload(existing), "resumed": True})
                try:
                    exam = _find_exam(client, course, exam_id)
                    paper = client.start_exam(course, exam, code)
                except chaoxing.NotLoggedIn:
                    raise
                except (chaoxing.ChaoxingError, OSError) as exc:
                    return self._error(str(exc), 400)
                with STATE.lock:
                    if (STATE.client is not client
                            or STATE.session_id != request_session):
                        return self._error("会话已切换，请重试", 409)
                    STATE.exam_papers[paper.exam_id] = paper
                return self._json({"ok": True, "paper": _exam_payload(paper), "resumed": False})
            finally:
                with STATE.lock:
                    STATE.exam_starting = False

        if route == "/api/exam/answer":
            client = self._require_client()
            exam_id = str(payload.get("exam_id") or "")
            question_id = str(payload.get("question_id") or "")
            with STATE.lock:
                paper = STATE.exam_papers.get(exam_id)
            if paper is None:
                return self._error("考试会话已失效，请重新进入考试", 404)
            question = next((item for item in paper.questions if item.id == question_id), None)
            if question is None:
                return self._error("题目已变化，请重新进入考试", 400)
            index = next(i for i, item in enumerate(paper.questions) if item.id == question_id)
            answer = payload.get("answer")
            if answer is None:
                answer = ""
            try:
                client.save_exam_answer(paper, index, question, answer)
            except chaoxing.ExamError as exc:
                return self._error(str(exc), 409)
            except (chaoxing.ChaoxingError, OSError) as exc:
                return self._error(str(exc), 400)
            return self._json({
                "ok": True,
                "saved": True,
                "saved_ids": sorted(paper.saved_ids),
            })

        if route == "/api/exam/submit":
            client = self._require_client()
            exam_id = str(payload.get("exam_id") or "")
            with STATE.lock:
                paper = STATE.exam_papers.pop(exam_id, None)
            if paper is None:
                return self._error("考试会话已失效，请重新进入考试", 404)
            answers = payload.get("answers") or {}
            if not isinstance(answers, dict):
                with STATE.lock:
                    STATE.exam_papers[exam_id] = paper
                return self._error("答案格式不正确", 400)
            try:
                if payload.get("pre_saved"):
                    result = client.finalize_exam(paper)
                else:
                    result = client.submit_exam(paper, answers)
            except chaoxing.NotLoggedIn:
                with STATE.lock:
                    STATE.exam_papers[exam_id] = paper
                raise
            except Exception as exc:  # noqa: BLE001 - 任何失败都必须保留可重试状态
                with STATE.lock:
                    STATE.exam_papers[exam_id] = paper
                status = 409 if isinstance(exc, chaoxing.ExamError) else 400
                return self._error(str(exc), status)
            with STATE.lock:
                STATE.exam_cache.pop((paper.course_id, paper.clazz_id, paper.cpi), None)
            return self._json({"ok": True, **result})

        if route == "/api/quizzes/scan":
            client = self._require_client()
            with STATE.lock:
                all_courses = list(STATE.courses)
                request_session = STATE.session_id
            raw = payload.get("indices") or []
            if isinstance(raw, str):
                raw = [item for item in raw.split(",") if item]
            entries = []
            for part in raw:
                try:
                    index = int(part)
                except (TypeError, ValueError):
                    continue
                if 0 <= index < len(all_courses):
                    entries.append((index, all_courses[index]))
            if not entries:
                return self._error("请先在刷课页勾选要读取的课程", 400)
            with STATE.lock:
                if (STATE.client is not client
                        or STATE.session_id != request_session):
                    return self._error("会话已切换，请重试", 409)
                if STATE.task_active():
                    return self._error("已有任务在运行，请稍候", 409)
                session_id = STATE.session_id
                STATE.scan_running = True
                STATE.scan_logs.clear()
                STATE.scan_seq = 0
                STATE.scan_percent = 0
                STATE.scan_current = "准备"
                STATE.scan_result = None
            threading.Thread(
                target=_scan_worker,
                args=(client, entries, bool(payload.get("force")), session_id),
                daemon=True,
                name="quiz-scan",
            ).start()
            return self._json({"ok": True})

        if route == "/api/qrcode/start":
            if STATE.task_active():
                return self._error("已有任务在运行，请先停止或等待结束", 409)
            client = CLIENT_FACTORY()
            image = client.qr_start()
            with STATE.lock:
                STATE.qr_client = client
                STATE.qr_created = time.time()
            if image[:8] == b"\x89PNG\r\n\x1a\n":
                mime = "image/png"
            elif image[:2] == b"\xff\xd8":
                mime = "image/jpeg"
            else:
                mime = "image/png"
            return self._json({
                "ok": True,
                "image": base64.b64encode(image).decode("ascii"),
                "mime": mime,
                "expires_in": QR_TTL,
            })

        if route == "/api/qrcode/cancel":
            with STATE.lock:
                STATE.qr_client = None
            return self._json({"ok": True})

        if route == "/api/logout":
            with STATE.lock:
                if STATE.task_active():
                    return self._error("已有任务在运行，请先停止或等待结束", 409)
                STATE.client = None
                STATE.restore_attempted = True
                STATE.session_id += 1
                STATE.reset_session()
            session_store.clear()
            return self._json({"ok": True})

        if route == "/api/diagnose":
            client = self._require_client()
            with STATE.lock:
                if STATE.running:
                    return self._error("正在刷课，请先停止", 409)
            result = diagnose(client)
            return self._json({"ok": True, "passed": result["passed"], "report": result["report"]})

        if route == "/api/brush":
            client = self._require_client()
            with STATE.lock:
                indices = list(payload.get("indices") or [])
                all_courses = list(STATE.courses)
                request_session = STATE.session_id
            courses = []
            for raw in indices:
                try:
                    index = int(raw)
                except (TypeError, ValueError):
                    continue
                if 0 <= index < len(all_courses):
                    courses.append(all_courses[index])
            if not courses:
                return self._error("请先选择要刷的课程")
            try:
                options = chaoxing.Options.from_dict(payload.get("options") or {})
            except (TypeError, ValueError) as exc:
                return self._error(str(exc), 400)
            with STATE.lock:
                if (STATE.client is not client
                        or STATE.session_id != request_session):
                    return self._error("会话已切换，请重试", 409)
                if STATE.task_active():
                    return self._error("已有任务在运行，请稍候", 409)
                if STATE.stop_event.is_set():
                    STATE.stop_event.clear()
                STATE.running = True
                STATE.phase = "running"
                STATE.percent = 0
                STATE.current = "准备中"
                STATE.stats = {"done": 0, "failed": 0, "skipped": 0}
                STATE.summary = None
                session_id = STATE.session_id
            STATE.add_log("info", f"开始任务：{len(courses)} 门课程，{options.speed:g}× 倍速")
            thread = threading.Thread(
                target=_brush_worker, args=(client, courses, options, session_id), daemon=True,
                name="brush-worker",
            )
            try:
                thread.start()
            except Exception:
                with STATE.lock:
                    STATE.running = False
                    STATE.phase = "idle"
                raise
            return self._json({"ok": True})

        if route == "/api/stop":
            with STATE.lock:
                if not STATE.running:
                    return self._json({"ok": True, "running": False})
                STATE.stop_event.set()
                STATE.phase = "stopping"
            STATE.add_log("warn", "收到停止指令，正在收尾…")
            return self._json({"ok": True})

        return self._error("Not found", 404)

    def _require_client(self) -> chaoxing.Client:
        with STATE.lock:
            client = STATE.client
        if client is None or not client.uid:
            raise chaoxing.NotLoggedIn("请先登录")
        return client


def create_server(port: int = 8765) -> tuple[ThreadingHTTPServer, int]:
    for offset in range(0, 20):
        chosen = port + offset
        try:
            httpd = ThreadingHTTPServer(("127.0.0.1", chosen), Handler)
        except OSError:
            continue
        httpd.daemon_threads = True
        return httpd, chosen
    raise SystemExit(f"端口 {port}~{port + 19} 都被占用了，请用 --port 指定其它端口")


def start_background(port: int = 8765) -> tuple[ThreadingHTTPServer, int]:
    """给桌面窗口用：起服务但不阻塞当前线程。"""
    httpd, chosen = create_server(port)
    threading.Thread(
        target=httpd.serve_forever,
        kwargs={"poll_interval": 0.3},
        daemon=True,
        name="http-server",
    ).start()
    return httpd, chosen


def run(port: int = 8765, open_browser: bool = True) -> None:
    httpd, chosen = create_server(port)
    url = f"http://127.0.0.1:{chosen}/"
    print(f"学习通刷课助手已启动：{url}")
    print("按 Ctrl+C 停止服务。")
    if open_browser:
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    try:
        httpd.serve_forever(poll_interval=0.3)
    except KeyboardInterrupt:
        print("\n已停止。")
    finally:
        httpd.shutdown()
        httpd.server_close()


def _selftest() -> None:
    import chaoxing as cx

    cx._selftest()
    state = AppState()
    state.add_log("info", "hello")
    snapshot = state.snapshot(0)
    assert snapshot["logs"][0]["text"] == "hello"
    assert state.snapshot(1)["logs"] == []
    print("server selftest OK")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="学习通刷课助手")
    parser.add_argument("--port", type=int, default=8765, help="监听端口")
    parser.add_argument("--no-browser", action="store_true", help="不自动打开浏览器")
    parser.add_argument("--selftest", action="store_true", help="运行自检")
    args = parser.parse_args()
    if args.selftest:
        _selftest()
    else:
        run(args.port, not args.no_browser)
