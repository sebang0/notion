/* ══════════════════════════════════════════════════════════════════════
   [Notion 동기화 실행기] GitHub Actions에서 실행 (.github/workflows/notion-sync.yml)
   - 입력 : data 브랜치 sync.json (앱이 동기화 키로 암호화한 일자별 할일 행)
   - 처리 : ① Secrets의 동기화 키로 해독 → ② Notion 데이터베이스 열 준비(없으면 자동 생성)
            → ③ 대상 월(지난달~다음달) 기존 행 조회 → ④ 추가 · 수정(바뀐 행만) · 보관(앱에서 사라진 행)
   - 출력 : data 브랜치 sync-status.json (결과 건수 · API 사용량, 업무 내용 없음)
   - 보안 : 공개 저장소라 Actions 로그가 누구에게나 보임 → 업무명·메모 등 내용은 절대 출력하지 않음 (건수만)
   - 환경 변수
       NOTION_TOKEN     Notion 통합 토큰 (Secrets)
       NOTION_DB_ID     Notion 데이터베이스 ID 또는 주소 (Secrets)
       NOTION_SYNC_KEY  앱 [🔗 Notion 동기화] 창의 동기화 키 (Secrets)
       DATA_DIR         data 브랜치를 내려받은 폴더 (기본 databranch)
       TRIGGER          실행 계기 (repository_dispatch · schedule · workflow_dispatch)
       NOTION_API_BASE  (시험용) Notion API 주소 바꾸기
   ══════════════════════════════════════════════════════════════════════ */
import { readFile, writeFile } from "node:fs/promises";
import { createHash, webcrypto } from "node:crypto";

/* ━━━━ [0] 설정 ━━━━ */
const env = process.env;
const DATA_DIR = env.DATA_DIR || "databranch";
const API = (env.NOTION_API_BASE || "https://api.notion.com/v1").replace(/\/$/, "");
const NOTION_VERSION = "2022-06-28";
const MIN_GAP_MS = 400;               // 호출 간격 ≥ 0.4초 → 평균 2.5회/초 이하 (Notion 한도 평균 3회/초)
const T0 = Date.now();
const kstIso = () => new Date(Date.now() + 9 * 3600e3).toISOString();
const TODAY = kstIso().slice(0, 10);  // KST 오늘 (상태 계산 기준)
const MONTH = TODAY.slice(0, 7);
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* 내용이 없는 오류: 로그·상태 파일에 그대로 남겨도 안전한 문구만 담음 */
class SafeError extends Error {
  constructor(message, hint) { super(message); this.hint = hint || ""; }
}

/* ━━━━ [1] 이전 상태 읽기 → 사용량 누적 (일·월이 바뀌면 0부터) ━━━━ */
let prev = {};
try { prev = JSON.parse(await readFile(`${DATA_DIR}/sync-status.json`, "utf8")); } catch { prev = {}; }
const u0 = prev.usage || {};
const sameMonth = u0.month === MONTH;
const usage = {
  day: TODAY,
  dayCalls: u0.day === TODAY ? (u0.dayCalls || 0) : 0,
  month: MONTH,
  monthCalls: sameMonth ? (u0.monthCalls || 0) : 0,
  monthRuns: (sameMonth ? (u0.monthRuns || 0) : 0) + 1,
  monthMinutes: sameMonth ? (u0.monthMinutes || 0) : 0,
  maxRpsMonth: sameMonth ? (u0.maxRpsMonth || 0) : 0,   // 이번 달 실행별 평균 속도 중 최대 (회/초)
  lastRunCalls: 0,
  lastRunRps: 0,                                         // 지난 실행 평균 속도 (회/초)
};
const status = {
  format: "sebang-notion-status", v: 1,
  lastRunAt: new Date().toISOString(),
  trigger: env.TRIGGER || "",
  result: "error",
  seq: prev.seq || 0,
  counts: { created: 0, updated: 0, archived: 0, unchanged: 0, total: 0 },
  error: "",
  usage,
};

/* ━━━━ [2] Notion API 호출: 간격 유지 · 429/5xx 재시도 · 호출 수 집계 ━━━━ */
let lastCall = 0;
const callTimes = [];
const HINTS = {
  401: "NOTION_TOKEN이 올바른지 확인하세요.",
  403: "Notion 통합에 데이터베이스 편집 권한이 있는지 확인하세요.",
  404: "Notion 데이터베이스를 통합에 연결했는지(데이터베이스 ⋯ > 연결), NOTION_DB_ID가 맞는지 확인하세요.",
  400: "Notion 데이터베이스 열 이름과 형식을 확인하세요.",
  409: "Notion 쪽 저장 충돌입니다. 다시 동기화하세요.",
};
async function notion(method, path, body) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const wait = lastCall + MIN_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();
    callTimes.push(lastCall);
    usage.dayCalls++; usage.monthCalls++; usage.lastRunCalls++;
    const res = await fetch(`${API}${path}`, {
      method,
      headers: { "Authorization": `Bearer ${env.NOTION_TOKEN}`, "Notion-Version": NOTION_VERSION, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 429 || res.status >= 500) {
      const ra = Number(res.headers.get("retry-after")) || 2 ** attempt;
      await sleep(Math.min(ra, 30) * 1000);
      continue;
    }
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new SafeError(`Notion ${res.status} ${j.code || ""}`.trim(), HINTS[res.status] || "");
    return j;
  }
  throw new SafeError("Notion 재시도 초과", "잠시 후 다시 동기화하세요.");
}
// 실행 중 평균 속도 (회/초, 소수 1자리) → 사용량 표시: Notion 한도 평균 3회/초 대비
function avgRps() {
  if (callTimes.length < 2) return callTimes.length;
  const sec = (callTimes[callTimes.length - 1] - callTimes[0]) / 1000;
  return Math.round(((callTimes.length - 1) / Math.max(sec, 0.001)) * 10) / 10;
}

/* ━━━━ [3] 동기화 사본 해독 (AES-256-GCM, 동기화 키) ━━━━ */
async function loadPayload() {
  let raw;
  try { raw = await readFile(`${DATA_DIR}/sync.json`, "utf8"); }
  catch { throw new SafeError("동기화 사본 없음", "앱에서 [🔗 Notion 동기화]를 켜고 저장하면 생깁니다."); }
  const box = JSON.parse(raw);
  if (box.format !== "sebang-notion-sync" || !box.iv || !box.ct) throw new SafeError("sync.json 형식 오류", "앱에서 [⚡ 지금 동기화]를 다시 누르세요.");
  const keyBytes = Buffer.from(String(env.NOTION_SYNC_KEY).trim(), "base64");
  if (keyBytes.length !== 32) throw new SafeError("동기화 키 형식 오류", "앱의 동기화 키를 그대로 복사해 NOTION_SYNC_KEY에 등록하세요.");
  const key = await webcrypto.subtle.importKey("raw", keyBytes, { name: "AES-GCM" }, false, ["decrypt"]);
  let pt;
  try { pt = await webcrypto.subtle.decrypt({ name: "AES-GCM", iv: Buffer.from(box.iv, "base64") }, key, Buffer.from(box.ct, "base64")); }
  catch { throw new SafeError("동기화 키 불일치", "앱의 동기화 키와 GitHub Secrets NOTION_SYNC_KEY가 같은지 확인하세요."); }
  const data = JSON.parse(Buffer.from(pt).toString("utf8"));
  if (!Array.isArray(data.rows) || !Array.isArray(data.months)) throw new SafeError("동기화 사본 내용 오류", "앱에서 [⚡ 지금 동기화]를 다시 누르세요.");
  return { seq: Number(box.seq) || 0, months: data.months, rows: data.rows };
}

/* ━━━━ [4] 데이터베이스 열 준비: 없으면 추가, 제목 열은 '업무명'으로 ━━━━ */
const TYPE_KO = { date: "날짜", select: "선택", checkbox: "체크박스", rich_text: "텍스트" };
const PROPS = {
  "일정": { date: {} },
  "구분": { select: { options: [{ name: "정례", color: "blue" }, { name: "SPOT", color: "orange" }, { name: "연차", color: "gray" }, { name: "회사 휴무", color: "brown" }] } },
  "카테고리": { select: { options: [{ name: "선행", color: "gray" }, { name: "실적", color: "blue" }, { name: "표준원가", color: "green" }, { name: "회의체", color: "purple" }, { name: "SPOT", color: "orange" }] } },
  "상태": { select: { options: [{ name: "예정", color: "gray" }, { name: "진행 중", color: "yellow" }, { name: "지연", color: "red" }, { name: "완료", color: "green" }, { name: "종료", color: "default" }] } },
  "완료": { checkbox: {} },
  "마감 단계": { rich_text: {} },
  "메모": { rich_text: {} },
  "월": { rich_text: {} },
  "동기화 ID": { rich_text: {} },
  "동기화 해시": { rich_text: {} },
};
async function ensureSchema(dbId) {
  const db = await notion("GET", `/databases/${dbId}`);
  const props = db.properties || {};
  const patch = {};
  const titleName = Object.keys(props).find(k => props[k].type === "title");
  if (titleName !== "업무명") {
    if (props["업무명"]) throw new SafeError("열 형식 불일치: 업무명", "'업무명' 열을 제목 열로 쓰거나 다른 이름으로 바꿔 주세요.");
    patch[titleName] = { name: "업무명" };
  }
  for (const [name, def] of Object.entries(PROPS)) {
    const type = Object.keys(def)[0];
    if (!props[name]) patch[name] = def;
    else if (props[name].type !== type) throw new SafeError(`열 형식 불일치: ${name}`, `Notion의 '${name}' 열을 ${TYPE_KO[type]} 형식으로 바꾸거나 이름을 바꿔 주세요.`);
  }
  if (Object.keys(patch).length) await notion("PATCH", `/databases/${dbId}`, { properties: patch });
}

/* ━━━━ [5] 행 → Notion 속성 ━━━━ */
// 상태: 연차·휴무는 없음 / 완료 / 시작 전 예정 / 기간 중 진행 중 / 마감 지남 지연 (선행 업무는 '종료')
function statusOf(r) {
  if (r.kind === "연차" || r.kind === "회사 휴무") return null;
  if (r.done) return "완료";
  if (TODAY < r.start) return "예정";
  if (TODAY > r.end) return r.ext ? "종료" : "지연";
  return "진행 중";
}
const rt = s => (s ? [{ type: "text", text: { content: String(s).slice(0, 1900) } }] : []);
const sel = s => (s ? { name: String(s).replace(/,/g, " ").slice(0, 90) } : null);
function toProps(r, st, hash) {
  const memo = [r.memo, r.leave ? `⚠ 마감일 ${r.leave}` : ""].filter(Boolean).join("\n");
  return {
    "업무명": { title: rt(r.name || "(이름 없음)") },
    "일정": { date: { start: r.start, end: r.end && r.end !== r.start ? r.end : null } },
    "구분": { select: sel(r.kind) },
    "카테고리": { select: sel(r.cat) },
    "상태": { select: sel(st) },
    "완료": { checkbox: !!r.done },
    "마감 단계": { rich_text: rt(r.endLabel) },
    "메모": { rich_text: rt(memo) },
    "월": { rich_text: rt(r.ym) },
    "동기화 ID": { rich_text: rt(r.sid) },
    "동기화 해시": { rich_text: rt(hash) },
  };
}
// 행 해시: 내용·상태가 같으면 수정 호출 생략 (호출 수 절약)
const rowHash = (r, st) => createHash("sha256")
  .update(JSON.stringify([r.name, r.start, r.end, r.kind, r.cat, st, !!r.done, r.endLabel, r.memo, r.leave, r.ym]))
  .digest("hex").slice(0, 16);
const plain = p => (p && Array.isArray(p.rich_text) ? p.rich_text.map(x => x.plain_text || "").join("") : "");

/* ━━━━ [6] 대상 월 기존 행 조회 (동기화 ID → 페이지) ━━━━ */
async function queryExisting(dbId, months) {
  const map = new Map();
  const dupes = [];
  let cursor;
  do {
    const body = { page_size: 100, filter: { or: months.map(m => ({ property: "월", rich_text: { equals: m } })) } };
    if (cursor) body.start_cursor = cursor;
    const j = await notion("POST", `/databases/${dbId}/query`, body);
    for (const pg of j.results || []) {
      const sid = plain(pg.properties["동기화 ID"]);
      if (!sid) continue;   // 손으로 만든 행은 건드리지 않음
      if (map.has(sid)) dupes.push(pg.id);
      else map.set(sid, { id: pg.id, hash: plain(pg.properties["동기화 해시"]) });
    }
    cursor = j.has_more ? j.next_cursor : undefined;
  } while (cursor);
  return { map, dupes };
}

/* ━━━━ [7] 데이터베이스 ID: 주소나 ID 문자열에서 32자리 추출 ━━━━ */
function normalizeId(v) {
  const hex = String(v || "").replace(/-/g, "").match(/[0-9a-f]{32}/gi);
  if (!hex) throw new SafeError("NOTION_DB_ID 형식 오류", "Notion 데이터베이스 주소의 32자리 ID를 등록하세요.");
  const h = hex[hex.length - 1].toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/* ━━━━ [8] 실행 ━━━━ */
try {
  if (!env.NOTION_TOKEN || !env.NOTION_DB_ID || !env.NOTION_SYNC_KEY)
    throw new SafeError("설정 필요", "GitHub Secrets에 NOTION_TOKEN, NOTION_DB_ID, NOTION_SYNC_KEY를 등록하세요.");
  const dbId = normalizeId(env.NOTION_DB_ID);
  const p = await loadPayload();
  status.seq = p.seq;
  await ensureSchema(dbId);
  const { map, dupes } = await queryExisting(dbId, p.months);
  const c = status.counts;
  c.total = p.rows.length;
  for (const r of p.rows) {
    if (!r || !r.sid || !r.start) continue;
    const st = statusOf(r);
    const hash = rowHash(r, st);
    const cur = map.get(r.sid);
    if (cur) {
      map.delete(r.sid);
      if (cur.hash === hash) { c.unchanged++; continue; }
      await notion("PATCH", `/pages/${cur.id}`, { properties: toProps(r, st, hash) });
      c.updated++;
    } else {
      await notion("POST", "/pages", { parent: { database_id: dbId }, properties: toProps(r, st, hash) });
      c.created++;
    }
  }
  // 앱에서 사라진 행(삭제한 SPOT·연차 등)과 중복 행 → 보관(휴지통)
  for (const id of [...[...map.values()].map(x => x.id), ...dupes]) {
    await notion("PATCH", `/pages/${id}`, { archived: true });
    c.archived++;
  }
  status.result = "ok";
  console.log(`완료: 추가 ${c.created} · 수정 ${c.updated} · 보관 ${c.archived} · 변경 없음 ${c.unchanged} (전체 ${c.total}행)`);
} catch (e) {
  if (e instanceof SafeError) {
    status.error = [e.message, e.hint].filter(Boolean).join(" · ");
    console.log(`실패: ${status.error}`);
  } else {
    // 예상하지 못한 오류: 메시지에 데이터 일부가 섞일 수 있어 종류와 코드 위치만 출력
    status.error = `예상하지 못한 오류 (${e && e.name ? e.name : "Error"}) · Actions 실행 로그를 확인하세요.`;
    console.log(`실패: ${e && e.name}`, String((e && e.stack) || "").split("\n").slice(1, 4).map(s => s.trim()).join(" | "));
  }
} finally {
  /* ━━━━ [9] 사용량 마무리 · 상태 파일 저장 ━━━━ */
  usage.lastRunRps = avgRps();
  usage.maxRpsMonth = Math.max(usage.maxRpsMonth, usage.lastRunRps);
  usage.monthMinutes += Math.max(1, Math.ceil((Date.now() - T0) / 60000));   // Actions는 분 단위 올림 집계 (근사)
  status.finishedAt = new Date().toISOString();
  await writeFile(`${DATA_DIR}/sync-status.json`, JSON.stringify(status, null, 2) + "\n");
  console.log(`Notion 호출 ${usage.lastRunCalls}회 · 평균 ${usage.lastRunRps}회/초 · 이번 달 ${usage.monthCalls}회`);
  if (status.result !== "ok") process.exitCode = 1;
}
