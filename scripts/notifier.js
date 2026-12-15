"use strict";

// 수집기가 본 문제를 슬랙으로 알린다. scripts/collector.js 가 회차마다 부른다.
//
// 보내는 것은 세 가지다.
//   1) 오류가 생긴 순간 한 번, 풀린 순간 한 번(복구). 풀리지 않으면 3시간마다 다시.
//   2) 하루 한 번 아침 점검(기본 08:00 KST, SLACK_REPORT_AT 으로 바꾼다). "지금 정상인가"만
//      이 아니라 "지난 24시간 동안 계속 제대로 돌았는가"를 적는다 — 수집이 끊긴 구간, 오류
//      알림 건수, 서점 원본 대조 결과, 서점이 순위를 덜 내줘 직전 순위를 유지한 구간
//      (새벽 예스24), 못 받았다가 다시 받은 목록. 그 기록은 일이 생겼을 때만 state.day 에
//      적어 두므로, 조용한 날에는 상태를 다시 쓰지 않는다.
//   3) 수집기가 한동안 멈췄다가 다시 떴을 때, 얼마나 비었는지.
//
// "오류"로 치는 것과 그 기준(전부 아래 상수):
//   - 목록을 못 받음   같은 목록이 연달아 2번, 또는 한 회차에 한 서점에서 10개 이상
//                       (서점이 막았거나 내려간 것).
//                       목록 몇 개가 한 번 시간 초과 나는 것은 흔하고, 실패한 목록은 2분·5분
//                       뒤에 저절로 다시 받으므로(server.js fetchFailedAt) 5분 가까이 거듭 안
//                       되면 알린다. 처음에는 3개부터 바로 알렸는데, 2026-12-03 에 전수 수집
//                       84개 중 4개가 시간 초과 난 것만으로 알림이 갔다 — 화면의 순위는 멀쩡했다.
//   - 저장 실패        한 건이라도 바로.
//   - 회차 실패        5분 가까이 연달아(STREAK_MIN_MS — 회차가 1분이라 횟수만 세지 않는다).
//   - 알라딘 요청 실패 5분 가까이 연달아. Actions 수집기는 알라딘을 Vercel 에 부탁한다.
//   - 화면 응답 없음   /api/dashboard/meta 가 연달아 2번 안 열림(5분 간격으로 묻는다).
//   - 순위 불일치      check-ranks.js 가 1 로 끝남(방금 받은 값이 서점과 다름).
//   - 수집 지연        check-ranks.js 가 본 묵은 목록이 2시간 넘게, 두 검사 연속.
//   - 서점보다 늦음    check-ranks.js 가 같은 책·같은 목록의 순위를 두 검사 연속(한 시간 넘게)
//                       "우리 값이 묵어서 다르다"고 봄. 서점이 바꾼 것을 5분마다 따라가므로
//                       (server.js followStores) 한 번은 막 바뀐 순간일 수 있어도 두 번은 놓친 것이다.
//   - 장시간 보류      서점이 목록을 끝까지 안 내줘 직전 값을 붙든 지 3시간
//                       (server.js findHoldReason). 단 예스24 일간은 매일 자정 무렵부터
//                       새벽 5시 무렵까지 새 날짜 순위를 1쪽만 내줘서 네다섯 시간씩 붙드는
//                       것이 정상이다 — 이건 07:00 KST 가 지나도 그대로일 때만 알린다
//                       (heldAlertAt). 예전에는 3시간만 봐서 매일 03시 반쯤 알림이 갔다.
//
// 수집기가 아예 죽어 있으면 여기는 돌지 않는다. 그건 밖에서 보는 감시가 알린다
// (scripts/watchdog.js, .github/workflows/watchdog.yml).
//
// 지켜야 하는 것: 이 파일의 어떤 실패도 수집을 멈추지 않는다. 밖으로 내놓는 함수는
// 전부 오류를 삼키고 한 줄만 찍는다. 슬랙·화면에 가는 요청에는 전부 시간 제한이 있다.
//
// 열려 있는 오류는 Supabase source_snapshots 의 한 행(collect-alerts)에 적어 둔다.
// 수집기는 5시간 반마다(또는 예약이 뜰 때마다) 새 프로세스로 바뀌는데, 기억이 없으면
// 그때마다 같은 오류를 새로 알리고, 그 사이에 풀린 오류의 복구는 영영 못 알린다.

const { postSlack, escapeSlack } = require("./slack.js");

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const KST_OFFSET_MS = 9 * HOUR;

const STATE_ID = "collect-alerts";
const STATE_TTL_MS = 30 * 24 * HOUR;

const REMIND_MS = 3 * HOUR;
const HELD_LIMIT_MS = 3 * HOUR;
// 예스24 일간의 새벽 대기(한국 시각, 분). 이 사이에 붙들기 시작한 예스24 일간 목록은 그
// 새벽의 07:00 전에는 "장시간 보류"로 알리지 않는다(heldAlertAt).
//
// 예스24 는 자정이 지나면 일간 순위를 아직 집계 전인 새 날짜로 내주는데, 그 날짜에 줄 것이
// 없어 어느 쪽을 물어도 직전 날짜의 1쪽(1~24위)을 준다(server.js joinYes24Pages). 집계는
// 새벽 5시 무렵 올라온다 — 2026-12-15 에는 00:31 부터 붙들어 05:03 에 새 순위로 바뀌었다.
// 그동안 화면은 직전 날짜의 100위까지를 "이전 값"으로 보여 준다(정상). 07시는 그 5시에
// 두 시간 여유를 둔 것이고, 08:00 아침 점검보다는 앞이다.
const YES24_DAWN_HOLD_FROM_KST = 23 * 60;
const YES24_DAWN_HOLD_UNTIL_KST = 7 * 60;
const GAP_LIMIT_MS = 20 * MINUTE;
const REPORT_WINDOW_MS = 3 * HOUR;
const FORGET_MS = 24 * HOUR;
const LAG_OVER_MINUTES = 120;
const STORE_BURST = 10;
const REPEAT = 2;
// "연달아 실패"로 치려면 처음 실패한 때부터 이만큼은 지나 있어야 한다.
//
// 수집 회차가 5분이던 때는 "연달아 2번"이 곧 5분 넘게 안 된 것이었다. 회차가 1분이 된 뒤로
// (2026-12-03) 횟수만 세면 서점이나 Vercel 이 2분 삐끗한 것으로 알림이 간다. 그래서 횟수와
// 시간을 같이 본다 — 5분 회차에서는 예전과 똑같이 두 번째 실패에, 1분 회차에서는 다섯 번쯤
// 연달아 실패했을 때 알린다. 어느 쪽이든 "5분 가까이 계속 안 됨"이다.
const STREAK_MIN_MS = 4.5 * MINUTE;
// 화면이 열리는지는 회차마다 묻지 않고 이 간격으로 묻는다(연달아 2번이면 10분쯤).
const SITE_CHECK_EVERY_MS = 4.5 * MINUTE;
const SITE_TIMEOUT_MS = 15 * 1000;
const DASHBOARD_TIMEOUT_MS = 30 * 1000;

// 아침 점검에 적는 "지난 24시간" 기록(state.day)의 기준.
//
// 회차는 5분마다 시작한다. 성공한 회차의 시작 시각 사이가 8분 넘게 벌어지면 한 회차를
// 건너뛴 것이라 적어 두고(요약에 "가장 오래 빈 때"로 나온다), 14분 넘게 벌어지면 두 회차
// 이상 빈 것이라 "끊겼다"고 말한다. 순환을 갈아 끼우거나 코드를 올려 다시 켤 때 한 회차쯤
// 비는 것은 설계된 일이라 끊김으로 치지 않는다.
const GAP_NOTE_MS = 8 * MINUTE;
const GAP_BREAK_MS = 14 * MINUTE;
// 고정 목록이 직전의 4분의 3 이하로 줄어든 채 받아들여지면 적어 둔다. 절반 이하는
// server.js(findHoldReason)가 붙들므로, 여기 걸리는 것은 그 사이이거나 12시간을 붙들다
// 받아들인 경우다. 붙드는 장치를 비껴간 것이 있어도 아침에는 보이게 하려는 것이다.
const SHRINK_NOTE_RATIO = 0.75;
const SHRINK_NOTE_MIN = 20;
// 같은 서점에서 30분 안에 이어진 일은 한 줄로 묶는다(새벽 예스24 일간 28개가 한 묶음).
const CLUSTER_GAP_MS = 30 * MINUTE;
const DAY_LOG_LIMIT = 400;

const STORE_LABEL = { kyobo: "교보", yes24: "예스24", aladin: "알라딘" };
const storeLabel = (id) => STORE_LABEL[id] || id;

function newState() {
  return {
    version: 1,
    announced: false,
    // 지금 열려 있는 오류. key → { name, detail, hint, since, notifiedAt }
    open: {},
    // 못 받고 있는 목록. id → { storeId, name, error, count, since, seen }
    failing: {},
    // 직전 값을 붙들고 있는 목록. id → { storeId, name, reason, since, seen }
    held: {},
    // Vercel 에 부탁한 서점. storeId → { streak, line }
    remote: {},
    // roundSince 는 회차가 연달아 실패하기 시작한 때(STREAK_MIN_MS).
    streak: { round: 0, site: 0, lag: 0, roundSince: 0 },
    roundError: "",
    siteError: "",
    // Vercel 이 사이트를 멈춘 것을 처음 본 때(지출 한도). 풀리면 0.
    sitePaused: 0,
    saveFailed: 0,
    lagDetail: [],
    // 순위 대조에서 "우리 값이 묵어서 다르다"고 나온 자리. 책·목록 → { count, line }
    drift: {},
    rank: null,
    lastReportSlot: "",
    // 지금 도는 수집기가 쓰는 요약 시각. 알림에는 쓰지 않는다 — 시각을 바꾼 뒤 수집기가
    // 새 설정으로 떴는지 저장소에서 확인하려고 적어 둔다.
    reportAt: "",
    // 오류 알림을 보낸 시각들(지난 24시간 것만). 하루 요약에 건수로 적는다.
    sent: [],
    // 슬랙이 안 받아 못 보낸 복구 소식. 다음 회차에 다시 보낸다.
    unsentResolved: [],
    // 아침 점검에 적을 지난 24시간의 일들.
    day: newDay()
  };
}

function newDay() {
  return {
    // 이 기록을 적기 시작한 시각. 24시간이 안 됐으면 요약에 "언제부터"인지 밝힌다.
    since: 0,
    // 성공한 회차 사이가 벌어진 구간. { from, to }
    gaps: [],
    // 직전 값을 붙들었다가 새 값으로 바뀐 목록. { storeId, name, from, to }
    held: [],
    // 못 받았다가 다시 받은 목록. { storeId, name, from, to }
    failed: [],
    // 눈에 띄게 줄어든 채 받아들여진 고정 목록. { storeId, name, before, items, at }
    shrunk: [],
    // 순위 대조 검사. { at, status, ok, bad, drift }
    checks: [],
    // 서점이 일간·주간·월간 순위를 새로 올린 것을 알아챈 때. { label, at }
    flips: [],
    // 전수 수집(6시간마다 전부 다시 받아 견줌). { at, late, unsure? } — late 는 그제야 찾은
    // 변화 수, unsure 는 견줄 값을 다 읽지 못해 일부 서점을 확인하지 못했다는 표시.
    sweeps: [],
    // 전수 수집이 그제야 찾은 변화. { storeId, name, group, at }
    late: []
  };
}

function mergeDay(loaded) {
  const base = newDay();

  if (!loaded || typeof loaded !== "object") {
    return base;
  }

  const list = (value) => (Array.isArray(value) ? value.filter((entry) => entry && typeof entry === "object") : []);

  return {
    since: Number(loaded.since) > 0 ? Number(loaded.since) : 0,
    gaps: list(loaded.gaps),
    held: list(loaded.held),
    failed: list(loaded.failed),
    shrunk: list(loaded.shrunk),
    checks: list(loaded.checks),
    flips: list(loaded.flips),
    sweeps: list(loaded.sweeps),
    late: list(loaded.late)
  };
}

// 같은 서점에서 시간이 이어진 기록을 한 묶음으로. [{ storeId, from, to, count }]
function clusterByStore(entries) {
  const sorted = [...entries].sort(
    (a, b) => String(a.storeId).localeCompare(String(b.storeId)) || a.from - b.from
  );
  const groups = [];

  for (const entry of sorted) {
    const last = groups[groups.length - 1];

    if (last && last.storeId === entry.storeId && entry.from <= last.to + CLUSTER_GAP_MS) {
      last.to = Math.max(last.to, entry.to);
      last.names.add(entry.name);
      last.error = last.error || entry.error || "";
    } else {
      groups.push({
        storeId: entry.storeId,
        from: entry.from,
        to: entry.to,
        names: new Set([entry.name]),
        error: entry.error || ""
      });
    }
  }

  return groups
    .map((group) => ({
      storeId: group.storeId,
      from: group.from,
      to: group.to,
      count: group.names.size,
      error: group.error
    }))
    .sort((a, b) => a.from - b.from);
}

function mergeState(loaded) {
  const base = newState();

  if (!loaded || typeof loaded !== "object") {
    return base;
  }

  return {
    ...base,
    ...loaded,
    streak: { ...base.streak, ...(loaded.streak || {}) },
    open: { ...(loaded.open || {}) },
    failing: { ...(loaded.failing || {}) },
    held: { ...(loaded.held || {}) },
    remote: { ...(loaded.remote || {}) },
    sent: Array.isArray(loaded.sent) ? loaded.sent : [],
    unsentResolved: Array.isArray(loaded.unsentResolved) ? loaded.unsentResolved : [],
    lagDetail: Array.isArray(loaded.lagDetail) ? loaded.lagDetail : [],
    drift: loaded.drift && typeof loaded.drift === "object" ? { ...loaded.drift } : {},
    day: mergeDay(loaded.day)
  };
}

// ── 시각을 사람이 읽는 글로 ────────────────────────────────────────────

function kstParts(ms) {
  const d = new Date(ms + KST_OFFSET_MS);

  return {
    y: d.getUTCFullYear(),
    mo: d.getUTCMonth() + 1,
    d: d.getUTCDate(),
    h: d.getUTCHours(),
    mi: d.getUTCMinutes()
  };
}

const two = (n) => String(n).padStart(2, "0");

function hm(ms) {
  const p = kstParts(ms);
  return `${two(p.h)}:${two(p.mi)}`;
}

function dateTime(ms) {
  const p = kstParts(ms);
  return `${p.mo}/${p.d} ${two(p.h)}:${two(p.mi)}`;
}

// 같은 날이면 시각만, 날이 다르면 날짜까지.
function when(ms, nowMs) {
  const a = kstParts(ms);
  const b = kstParts(nowMs);
  return a.y === b.y && a.mo === b.mo && a.d === b.d ? hm(ms) : dateTime(ms);
}

function span(ms) {
  const minutes = Math.max(1, Math.round(ms / MINUTE));

  if (minutes < 60) {
    return `${minutes}분`;
  }

  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}시간 ${rest}분` : `${hours}시간`;
}

const isYes24DailyId = (id) => id === "yes24-day" || String(id).startsWith("yes24-daily-");

// 예스24 일간의 새벽 대기로 붙든 목록인가(YES24_DAWN_HOLD_*). 그렇다면 그 새벽이 끝나는
// 시각(07:00 KST, ms)을, 아니면 0 을 돌려준다.
function yes24DawnHoldEnd(id, since) {
  if (!isYes24DailyId(id) || !(since > 0)) {
    return 0;
  }

  const p = kstParts(since);
  const minutes = p.h * 60 + p.mi;

  if (minutes >= YES24_DAWN_HOLD_UNTIL_KST && minutes < YES24_DAWN_HOLD_FROM_KST) {
    return 0;
  }

  // 그날 00:00 KST. 23시대에 붙들기 시작했으면 다음 날 아침이 끝이다.
  const midnight = Date.UTC(p.y, p.mo - 1, p.d) - KST_OFFSET_MS;
  const nextDay = minutes >= YES24_DAWN_HOLD_FROM_KST ? 24 * HOUR : 0;

  return midnight + nextDay + YES24_DAWN_HOLD_UNTIL_KST * MINUTE;
}

// 붙든 목록을 "장시간 보류"로 알릴 수 있게 되는 시각.
function heldAlertAt(id, entry) {
  const since = Number(entry && entry.since) || 0;

  return Math.max(since + HELD_LIMIT_MS, yes24DawnHoldEnd(id, since));
}

// "08:00" 또는 "08:00,18:00". 못 읽으면 08:00 하나.
//
// 처음에는 09:10 이었다(09시 전수 수집 직후). 2026-12-03 에 사용자가 "늦다, 8시로"라고 해서
// 옮겼다. 새벽에 붙든 예스24 일간은 그 전에 새 순위로 바뀌어 있을 시각이다(예스24 집계는
// 05시 전에 끝나 있었고, 스냅샷은 새벽에도 한 시간에 두 번쯤 다시 만든다). 아직 붙들고
// 있으면 요약의 "지금 직전 순위 유지 중" 줄에 나온다.
function parseReportAt(value) {
  const slots = String(value || "")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => /^([01]?\d|2[0-3]):[0-5]\d$/.test(part))
    .map((part) => {
      const [h, m] = part.split(":").map(Number);
      return `${two(h)}:${two(m)}`;
    });

  return slots.length ? [...new Set(slots)].sort() : ["08:00"];
}

// 지금 보내야 하는 요약 자리. 자리 시각이 지났고 3시간이 안 됐으면 그 자리다 —
// 수집기가 그 시각에 마침 갈아 끼워지는 중이어도 뜨는 대로 보내고, 오후에 처음 뜬
// 수집기가 아침 요약을 뒤늦게 보내지는 않는다.
function dueReportSlot(nowMs, reportAt) {
  let best = null;

  for (const dayOffset of [0, -1]) {
    const p = kstParts(nowMs + dayOffset * 24 * HOUR);

    for (const slot of reportAt) {
      const [h, m] = slot.split(":").map(Number);
      const at = Date.UTC(p.y, p.mo - 1, p.d, h, m) - KST_OFFSET_MS;

      if (nowMs >= at && nowMs - at < REPORT_WINDOW_MS && (!best || at > best.at)) {
        best = { at, id: `${p.y}-${two(p.mo)}-${two(p.d)} ${slot}` };
      }
    }
  }

  return best ? best.id : "";
}

// Vercel 은 멈춘 프로젝트의 운영 주소에 "503 DEPLOYMENT_PAUSED" 를 돌려준다(Vercel 문서의
// Spend Management·Pausing a project). 프로젝트는 지출 한도에 닿으면 자동으로 멈추게 해
// 두었으므로(2026-12-03, 추가 요금 $1), 이 답은 곧 "한도에 닿았다"는 뜻이다. 문서는 그 표시가
// 헤더에 오는지 본문에 오는지 말하지 않아 둘 다 본다. scripts/collector.js 도 이것을 쓴다.
function isPausedAnswer(status, errorHeader, text) {
  return (
    Number(status) === 503 &&
    (String(errorHeader || "").toUpperCase() === "DEPLOYMENT_PAUSED" ||
      String(text || "").includes("DEPLOYMENT_PAUSED"))
  );
}

async function defaultFetchJson(url, timeoutMs) {
  try {
    const response = await fetch(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs)
    });
    const text = await response.text();
    let body = null;

    try {
      body = JSON.parse(text);
    } catch (error) {
      body = null;
    }

    return {
      ok: response.ok,
      status: response.status,
      body,
      // Vercel 이 프로젝트를 멈췄다(지출 한도에 닿으면 자동으로 멈추게 해 두었다).
      paused: isPausedAnswer(response.status, response.headers.get("x-vercel-error"), text),
      error: response.ok ? "" : `HTTP ${response.status}`
    };
  } catch (error) {
    const reason =
      error && error.name === "TimeoutError"
        ? `${Math.round(timeoutMs / 1000)}초 안에 응답 없음`
        : (error && error.cause && error.cause.code) || (error && error.message) || "요청 실패";

    return { ok: false, status: 0, body: null, error: reason };
  }
}

// ── 알림기 ──────────────────────────────────────────────────────────────

function createNotifier(deps) {
  const now = deps.now || (() => Date.now());
  const log = deps.log || ((line) => console.log(line));
  const fetchJson = deps.fetchJson || defaultFetchJson;
  const baseUrl = String(deps.baseUrl || "").trim().replace(/\/+$/, "");
  const runUrl = String(deps.runUrl || "").trim();
  const reportAt = parseReportAt(deps.reportAt);
  const intervalMinutes = deps.intervalMinutes || 5;

  let state = newState();
  let savedJson = "";
  // 마지막으로 성공한 회차가 시작한 시각. 수집기가 뜰 때는 저장소에 남은 마지막 수집
  // 기록으로 채운다 — 그래야 수집기가 꺼져 있던 동안도 "빈 구간"으로 잡힌다.
  let lastOkAt = 0;

  // 지난 24시간보다 오래된 기록을 버린다.
  function pruneDay(t) {
    const day = state.day;
    const recent = (at) => t - at < FORGET_MS;

    day.gaps = day.gaps.filter((entry) => recent(entry.to)).slice(-DAY_LOG_LIMIT);
    day.held = day.held.filter((entry) => recent(entry.to)).slice(-DAY_LOG_LIMIT);
    day.failed = day.failed.filter((entry) => recent(entry.to)).slice(-DAY_LOG_LIMIT);
    day.shrunk = day.shrunk.filter((entry) => recent(entry.at)).slice(-DAY_LOG_LIMIT);
    day.checks = day.checks.filter((entry) => recent(entry.at)).slice(-DAY_LOG_LIMIT);
    day.flips = day.flips.filter((entry) => recent(entry.at)).slice(-DAY_LOG_LIMIT);
    day.sweeps = day.sweeps.filter((entry) => recent(entry.at)).slice(-DAY_LOG_LIMIT);
    day.late = day.late.filter((entry) => recent(entry.at)).slice(-DAY_LOG_LIMIT);
  }

  async function safely(what, fn) {
    try {
      await fn();
    } catch (error) {
      log(`    알림  ${what} 중 오류 — 수집은 그대로 간다: ${error && error.message}`);
    }
  }

  async function send(text, what) {
    const result = await deps.post(text);

    log(
      result.ok
        ? `    알림  슬랙으로 보냄 — ${what}`
        : `    알림  슬랙으로 못 보냄(${what}) — ${result.error || "알 수 없음"}. 다음 회차에 다시 보낸다`
    );

    return Boolean(result.ok);
  }

  async function persist() {
    const t = now();
    state.sent = state.sent.filter((at) => t - at < FORGET_MS);
    pruneDay(t);
    const json = JSON.stringify(state);

    if (json === savedJson) {
      return;
    }

    await deps.saveState(state);
    savedJson = json;
  }

  function footer() {
    const links = [];

    if (baseUrl) {
      links.push(`<${baseUrl}|대시보드 열기>`);
    }

    if (runUrl) {
      links.push(`<${runUrl}|수집 기록 보기>`);
    }

    return links.length ? `\n${links.join(" · ")}` : "";
  }

  function forget(map, t) {
    for (const [id, entry] of Object.entries(map)) {
      if (t - (entry.seen || entry.since || 0) > FORGET_MS) {
        delete map[id];
      }
    }
  }

  // 이번에 본 것(active)과 열려 있던 것을 견줘, 새로 생긴 것·오래 가는 것·풀린 것을
  // 한 글로 묶어 보낸다. owned 는 "이번 확인이 판정할 수 있는 오류인가"다 — 회차가
  // 끝날 때는 순위 대조 결과를 모르므로 그쪽 오류를 닫으면 안 된다.
  async function settle(owned, active, t) {
    const opened = [];
    const reminded = [];
    const resolved = state.unsentResolved.splice(0);

    for (const [key, condition] of active) {
      const current = state.open[key];

      if (!current) {
        state.open[key] = { ...condition, since: t, notifiedAt: 0 };
        opened.push(key);
      } else {
        Object.assign(current, condition);

        if (!current.notifiedAt) {
          opened.push(key);
        } else if (t - current.notifiedAt >= REMIND_MS) {
          reminded.push(key);
        }
      }
    }

    for (const key of Object.keys(state.open)) {
      if (!owned(key) || active.has(key)) {
        continue;
      }

      const current = state.open[key];
      delete state.open[key];

      // 알린 적이 없는 오류는 복구도 알리지 않는다.
      if (current.notifiedAt) {
        resolved.push({ name: current.name, since: current.since, until: t });
      }
    }

    if (!opened.length && !reminded.length && !resolved.length) {
      return;
    }

    const lines = [];
    const title = opened.length
      ? "🚨 *도서 순위 대시보드 — 오류 발생*"
      : reminded.length
        ? "⏳ *도서 순위 대시보드 — 아직 풀리지 않은 오류*"
        : "✅ *도서 순위 대시보드 — 복구됨*";
    lines.push(`${title} (${dateTime(t)})`);

    for (const key of opened) {
      const c = state.open[key];
      lines.push(`• *${c.name}*`);
      lines.push(`   ${c.detail}`);

      if (c.hint) {
        lines.push(`   ${c.hint}`);
      }
    }

    for (const key of reminded) {
      const c = state.open[key];
      lines.push(`• *${c.name}* — ${when(c.since, t)}부터 ${span(t - c.since)}째`);
      lines.push(`   ${c.detail}`);
    }

    if (resolved.length) {
      if (opened.length || reminded.length) {
        lines.push("");
        lines.push("✅ 복구된 것");
      }

      for (const r of resolved) {
        lines.push(
          `• ${r.name} — ${when(r.since, t)}~${when(r.until, t)} (${span(r.until - r.since)})`
        );
      }

      if (!opened.length && !reminded.length) {
        const rest = Object.values(state.open).filter((c) => c.notifiedAt);
        lines.push(
          rest.length
            ? `아직 열려 있는 오류 ${rest.length}건: ${rest.map((c) => c.name).join(", ")}`
            : "지금 열려 있는 오류는 없습니다."
        );
      }
    }

    const what = [
      opened.length ? `새 오류 ${opened.length}건` : "",
      reminded.length ? `다시 알림 ${reminded.length}건` : "",
      resolved.length ? `복구 ${resolved.length}건` : ""
    ]
      .filter(Boolean)
      .join(" · ");

    if (await send(lines.join("\n") + footer(), what)) {
      for (const key of [...opened, ...reminded]) {
        state.open[key].notifiedAt = t;
      }

      if (opened.length) {
        state.sent.push(t);
      }
    } else {
      // 새 오류는 notifiedAt 이 0 인 채로 남아 다음 회차에 다시 "새 오류"로 나간다.
      state.unsentResolved.push(...resolved);
    }
  }

  // ── 회차가 끝날 때 보는 것 ────────────────────────────────────────────

  function roundConditions(t) {
    const active = new Map();

    if (state.streak.round >= REPEAT && t - (state.streak.roundSince || t) >= STREAK_MIN_MS) {
      active.set("round", {
        name: "수집 회차 연속 실패",
        detail: `${state.streak.round}회 연속 실패 — ${escapeSlack(state.roundError || "원인 문구 없음")}`,
        hint: "이 동안 화면의 순위가 새로 바뀌지 않습니다."
      });
    }

    const failingByStore = new Map();

    for (const entry of Object.values(state.failing)) {
      const group = failingByStore.get(entry.storeId) || [];
      group.push(entry);
      failingByStore.set(entry.storeId, group);
    }

    for (const [storeId, group] of failingByStore) {
      if (
        group.length < STORE_BURST &&
        !group.some((entry) => entry.count >= REPEAT && t - entry.since >= STREAK_MIN_MS)
      ) {
        continue;
      }

      group.sort((a, b) => a.since - b.since || String(a.name).localeCompare(String(b.name)));
      const names = group.slice(0, 3).map((entry) => entry.name).join(", ");
      const more = group.length > 3 ? ` 외 ${group.length - 3}개` : "";

      active.set(`store:${storeId}`, {
        name: `${storeLabel(storeId)} 목록 수집 실패`,
        detail: `${group.length}개 목록을 못 받고 있습니다 — ${escapeSlack(names)}${more} · 오류: ${escapeSlack(group[0].error || "문구 없음")}`,
        hint: "화면에는 직전에 받은 순위가 그대로 남아 있습니다. 저절로 다시 받아 봅니다(처음 2분 뒤, 거듭 안 되면 20분 간격)."
      });
    }

    if (state.saveFailed > 0) {
      active.set("save", {
        name: "수집한 값 저장 실패",
        detail: `이번 회차에 ${state.saveFailed}건을 저장하지 못했습니다(Supabase).`,
        hint: "저장이 안 되면 화면이 갱신되지 않거나 순위 변동 기록이 빕니다."
      });
    }

    for (const [storeId, remote] of Object.entries(state.remote)) {
      if ((remote.streak || 0) < REPEAT || t - (remote.since || t) < STREAK_MIN_MS) {
        continue;
      }

      active.set(`remote:${storeId}`, {
        name: `${storeLabel(storeId)} 수집 실패`,
        detail: `${remote.streak}회 연속 실패 — ${escapeSlack(remote.line || "응답 없음")}`,
        hint: `${storeLabel(storeId)} 순위가 갱신되지 않고 있습니다.`
      });
    }

    const heldByStore = new Map();

    for (const [id, entry] of Object.entries(state.held)) {
      if (t < heldAlertAt(id, entry)) {
        continue;
      }

      const group = heldByStore.get(entry.storeId) || [];
      group.push({ ...entry, dawn: yes24DawnHoldEnd(id, entry.since) > 0 });
      heldByStore.set(entry.storeId, group);
    }

    for (const [storeId, group] of heldByStore) {
      const oldest = group.reduce((min, entry) => Math.min(min, entry.since), Infinity);

      active.set(`held:${storeId}`, {
        name: `${storeLabel(storeId)} 목록 장시간 보류`,
        detail: `${group.length}개 목록이 ${span(t - oldest)}째 직전 순위에 머물러 있습니다 — ${escapeSlack(group[0].reason || "")}`,
        hint: group.some((entry) => entry.dawn)
          ? "예스24 일간은 보통 새벽 5시 무렵 새 날짜 순위를 올리는데, 07시가 지나도 아직 다 올라오지 않았습니다. 화면에는 직전 날짜 순위가 “이전 값”으로 표시됩니다."
          : "서점이 목록을 끝까지 내주지 않는 상태입니다. 화면에는 “이전 값”으로 표시됩니다."
      });
    }

    if (state.streak.site >= REPEAT) {
      active.set("site", {
        name: "대시보드 화면 응답 없음",
        detail: `${baseUrl} — ${escapeSlack(state.siteError || "응답 없음")}`,
        hint:
          "사이트가 열리지 않거나, 열려도 저장된 순위를 읽지 못하는 상태입니다. " +
          "버셀 지출 한도에 닿아 자동으로 멈춘 것일 수도 있으니 버셀 → 프로젝트 → Settings → General 의 Pause Project 칸도 확인하세요."
      });
    }

    // Vercel 이 사이트를 멈췄다. 추가 요금이 한도에 닿으면 멈추게 해 두었으므로 기다리지 않고
    // 바로 알린다. 같은 일로 "화면 응답 없음"·"알라딘 수집 실패"까지 따로 가지 않게 그 둘은 뺀다.
    if (state.sitePaused) {
      active.delete("site");

      for (const key of [...active.keys()]) {
        if (key.startsWith("remote:")) {
          active.delete(key);
        }
      }

      active.set("paused", {
        name: "버셀 지출 한도 도달 — 사이트가 자동으로 멈춤",
        detail: `${baseUrl} 이 정지 상태입니다(503 DEPLOYMENT_PAUSED). 버셀 추가 요금이 설정해 둔 한도에 닿으면 이렇게 멈춥니다.`,
        hint:
          "멈춘 동안 대시보드는 열리지 않고 알라딘 순위는 갱신되지 않습니다(교보·예스24 수집은 계속됩니다). " +
          "다시 켜려면 버셀 → 프로젝트 → Settings → General → Resume Project. " +
          "켜기 전에 Settings → Billing 에서 사용량이 왜 늘었는지 먼저 보세요 — 그대로 켜면 요금이 더 나옵니다."
      });
    }

    return active;
  }

  const ROUND_KINDS = ["round", "save", "site", "paused"];
  const ROUND_PREFIXES = ["store:", "remote:", "held:"];
  const ownedByRound = (key) =>
    ROUND_KINDS.includes(key) || ROUND_PREFIXES.some((prefix) => key.startsWith(prefix));

  function observeRound(observed, t) {
    if (observed.roundOk) {
      state.streak.round = 0;
      state.streak.roundSince = 0;
    } else {
      state.streak.round += 1;
      // 시작한 때를 모르는 채 이어지던 실패(이 값을 적기 전의 기록)는 이미 오래된 것으로 친다.
      state.streak.roundSince =
        state.streak.roundSince || (state.streak.round > 1 ? t - STREAK_MIN_MS : t);
    }

    state.day.since = state.day.since || t;

    if (!observed.roundOk) {
      state.roundError = String(observed.roundError || "").slice(0, 200);
    } else {
      // 성공한 회차 사이가 벌어졌으면 적어 둔다. 실패한 회차는 "수집이 된 때"가 아니므로
      // 건너뛴다 — 연달아 실패하면 그만큼 구간이 길어진다.
      const startedAt = Number(observed.startedAt) > 0 ? Number(observed.startedAt) : t;

      if (lastOkAt && startedAt - lastOkAt > GAP_NOTE_MS) {
        state.day.gaps.push({ from: lastOkAt, to: startedAt });
      }

      lastOkAt = Math.max(lastOkAt, startedAt);
    }

    for (const entry of observed.fetched || []) {
      if (!entry || !entry.id) {
        continue;
      }

      const label = { storeId: entry.storeId, name: entry.name || entry.id };

      if (entry.ok) {
        // 풀린 것은 아침 점검에 적으려고 남긴다.
        // 실패 문구도 남긴다. 풀린 뒤에는 state.failing 이 지워져서, 2026-12-06 교보가 새벽
        // 8시간 반 동안 못 받힌 이유를 아침에 아무 데서도 찾을 수 없었다.
        if (state.failing[entry.id]) {
          state.day.failed.push({
            ...label,
            from: state.failing[entry.id].since,
            to: t,
            error: String(state.failing[entry.id].error || "").slice(0, 120)
          });
        }

        if (state.held[entry.id]) {
          state.day.held.push({ ...label, from: state.held[entry.id].since, to: t });
        }

        const before = Number(entry.before);
        const items = Number(entry.items);

        if (
          entry.fixed === true &&
          before >= SHRINK_NOTE_MIN &&
          Number.isFinite(items) &&
          items <= before * SHRINK_NOTE_RATIO
        ) {
          state.day.shrunk.push({ ...label, before, items, at: t });
        }
      }

      if (entry.held) {
        const current = state.held[entry.id];
        state.held[entry.id] = {
          storeId: entry.storeId,
          name: entry.name || entry.id,
          reason: String(entry.held).slice(0, 200),
          since: current ? current.since : t,
          seen: t
        };
        delete state.failing[entry.id];
      } else if (entry.ok) {
        delete state.failing[entry.id];
        delete state.held[entry.id];
      } else {
        const current = state.failing[entry.id];
        state.failing[entry.id] = {
          storeId: entry.storeId,
          name: entry.name || entry.id,
          error: String(entry.error || "").slice(0, 160),
          count: current ? current.count + 1 : 1,
          since: current ? current.since : t,
          seen: t
        };
      }
    }

    forget(state.failing, t);
    forget(state.held, t);

    // 쓰기가 한 건도 없던 회차(순위가 그대로라 건너뜀)는 저장이 됐는지 말해 주지 않는다.
    if (observed.writeFailed > 0) {
      state.saveFailed = observed.writeFailed;
    } else if (observed.wrote > 0) {
      state.saveFailed = 0;
    }

    for (const remote of observed.remote || []) {
      const current = state.remote[remote.store] || { streak: 0 };
      state.remote[remote.store] = remote.ok
        ? { streak: 0, line: "" }
        : {
            streak: (current.streak || 0) + 1,
            line: String(remote.line || "").slice(0, 200),
            // 연달아 실패하기 시작한 때. 모르는 채 이어지던 실패는 이미 오래된 것으로 친다.
            since: current.streak ? current.since || t - STREAK_MIN_MS : t
          };

      // Vercel 이 "멈춘 프로젝트"라고 답했다. 다시 정상으로 답하면 푼다.
      if (remote.paused) {
        state.sitePaused = state.sitePaused || t;
      } else if (remote.ok) {
        state.sitePaused = 0;
      }
    }

    // 서점이 일간·주간·월간을 새로 올린 것을 알아챈 때(server.js followStores).
    for (const follow of observed.follow || []) {
      for (const flip of follow && Array.isArray(follow.flips) ? follow.flips : []) {
        if (flip && flip.label) {
          state.day.flips.push({ label: String(flip.label).slice(0, 40), at: t });
        }
      }
    }

    // 전수 수집이 그제야 찾은 변화(server.js followLateChanges). 따라가기가 놓친 것이다.
    if (observed.sweep) {
      const late = (observed.late || []).filter((entry) => entry && entry.id);
      const sweep = { at: t, late: late.length };

      // 견줄 값을 읽지 못한 서점이 있었다. 이때는 "놓친 변화 없음"이라고 말할 수 없다.
      if (observed.compared === false) {
        sweep.unsure = true;
      }

      state.day.sweeps.push(sweep);

      for (const entry of late.slice(0, 60)) {
        state.day.late.push({
          storeId: entry.storeId,
          name: String(entry.name || entry.id).slice(0, 60),
          group: String(entry.group || "").slice(0, 40),
          at: t
        });
      }
    }
  }

  let lastSiteCheckAt = 0;

  async function checkSite(t) {
    if (!baseUrl) {
      return;
    }

    // 회차마다(1분) 묻지 않는다. 화면이 열리는지는 5분에 한 번이면 충분하다.
    if (t - lastSiteCheckAt < SITE_CHECK_EVERY_MS) {
      return;
    }

    lastSiteCheckAt = t;

    const result = await fetchJson(`${baseUrl}/api/dashboard/meta`, SITE_TIMEOUT_MS);
    const ok = result.ok && result.body && Boolean(result.body.generatedAt);

    state.streak.site = ok ? 0 : state.streak.site + 1;

    if (!ok) {
      state.siteError = result.error || "순위표 정보가 비어 있음";
    }

    if (result.paused) {
      state.sitePaused = state.sitePaused || t;
    } else if (ok) {
      state.sitePaused = 0;
    }
  }

  // ── 상태 요약 ─────────────────────────────────────────────────────────

  async function listSummary() {
    if (!baseUrl) {
      return "";
    }

    const result = await fetchJson(`${baseUrl}/api/dashboard`, DASHBOARD_TIMEOUT_MS);
    const sections = result.ok && result.body && Array.isArray(result.body.sections)
      ? result.body.sections
      : null;

    if (!sections) {
      return `• 서점 목록: 확인하지 못했습니다(${escapeSlack(result.error || "응답이 비어 있음")})`;
    }

    let troubled = 0;
    const parts = sections.map((section) => {
      // 파생 목록은 같은 수집을 다시 담은 것이라 세지 않는다(server.js buildStoreStatus).
      const lists = (section.lists || []).filter((list) => !list.derived);
      const stale = lists.filter((list) => list.stale).length;
      const failed = lists.filter((list) => list.error).length;
      const notes = [stale ? `이전 값 ${stale}` : "", failed ? `오류 ${failed}` : ""].filter(Boolean);

      troubled += stale + failed;
      return `${storeLabel(section.id)} ${lists.length}개${notes.length ? `(${notes.join(", ")})` : ""}`;
    });

    return `• 서점 목록: ${parts.join(" · ")} — ${troubled ? "일부가 최신이 아닙니다" : "모두 최신"}`;
  }

  function rankSummary(t) {
    const rank = state.rank;

    if (!rank) {
      return "• 서점 원본 대조: 이 수집기가 뜬 뒤로 아직 검사 전(한 시간에 한 번)";
    }

    const at = `${when(rank.at, t)} 검사`;

    switch (rank.status) {
      case 0:
        return `• 서점 원본 대조: 일치${rank.ok == null ? "" : ` ${rank.ok}건`}, 불일치 없음 (${at})`;
      case 1:
        return `• 서점 원본 대조: *불일치 ${rank.bad == null ? "" : `${rank.bad}건`}* (${at})`;
      case 3:
        return `• 서점 원본 대조: 일치${rank.ok == null ? "" : ` ${rank.ok}건`} · 일부 값은 다음 수집 대기 중 (${at})`;
      default:
        return `• 서점 원본 대조: 검사를 끝까지 돌리지 못했습니다 (${at})`;
    }
  }

  // 지난 24시간(기록을 시작한 지 24시간이 안 됐으면 그때부터) 동안 있었던 일.
  // troubled 는 "사람이 한 번 봐야 하는 일이 있었는가"다 — 끊긴 구간, 오류 알림, 순위
  // 불일치, 크게 줄어든 목록. 직전 순위를 유지하다 바뀐 것과 못 받았다가 다시 받은 것은
  // 장치가 제대로 일한 것이라 넣지 않는다.
  function daySummary(t) {
    pruneDay(t);

    const day = state.day;
    const since = day.since || t;
    const whole = t - since >= FORGET_MS - 10 * MINUTE;
    const from = whole ? t - FORGET_MS : since;
    const label = whole ? "지난 24시간" : `${when(since, t)}부터 지금까지`;
    const range = (entry) => `${when(entry.from, t)}~${when(entry.to, t)}`;
    const lines = [];
    let troubled = false;

    const breaks = day.gaps.filter((gap) => gap.to - gap.from >= GAP_BREAK_MS);

    if (breaks.length) {
      troubled = true;
      const shown = breaks.slice(-3).map((gap) => `${range(gap)}(${span(gap.to - gap.from)})`);
      const more = breaks.length > 3 ? ` 외 ${breaks.length - 3}번` : "";
      lines.push(`• 수집: *끊긴 구간 ${breaks.length}번* — ${shown.join(", ")}${more}`);
    } else {
      const longest = day.gaps.reduce((max, gap) => Math.max(max, gap.to - gap.from), 0);
      lines.push(
        `• 수집: 끊김 없이 돌았습니다${longest ? ` (가장 오래 빈 때 ${span(longest)})` : ""}`
      );
    }

    const alerts = state.sent.filter((at) => at >= from && t - at < FORGET_MS).length;

    if (alerts) {
      troubled = true;
    }

    lines.push(`• 오류 알림: ${alerts ? `*${alerts}건* — 그때 보낸 알림을 봐 주세요` : "0건"}`);

    if (day.checks.length) {
      const bad = day.checks.filter((check) => check.status === 1).length;
      // 3 은 두 가지다. 견준 순위가 서점보다 늦었던 것(drift)과, 견준 순위는 맞는데 어떤
      // 목록이 예정 시각을 넘겨 안 들어온 것. 앞의 것만 "화면이 서점과 달랐다"이다.
      const behind = day.checks.filter((check) => check.status === 3 && check.drift > 0).length;
      const late = day.checks.filter((check) => check.status === 3 && !(check.drift > 0)).length;
      const broken = day.checks.filter((check) => ![0, 1, 3].includes(check.status)).length;
      const notes = [
        bad ? `*불일치 ${bad}번*` : "불일치 없음",
        behind ? `검사 순간 화면이 서점보다 늦었던 때 ${behind}번` : "",
        late ? `일부 목록이 다음 수집을 기다리던 때 ${late}번` : "",
        broken ? `검사를 못 돌린 때 ${broken}번` : ""
      ].filter(Boolean);

      if (bad) {
        troubled = true;
      }

      lines.push(`• 서점 원본 대조: ${day.checks.length}번 검사 — ${notes.join(" · ")}`);
    } else if (whole && state.rank) {
      // 한 시간에 한 번 도는 검사가 하루 동안 한 번도 안 돌았다. 옛 결과를 오늘 것처럼 적지 않는다.
      lines.push(
        `• 서점 원본 대조: 이 기간에는 검사가 돌지 않았습니다 (마지막 검사 ${when(state.rank.at, t)})`
      );
    } else {
      lines.push(rankSummary(t));
    }

    // 서점이 새 순위를 올린 것을 알아챈 때. 같은 목록이 하루에 여러 번 바뀌면 횟수와 마지막 시각.
    if (day.flips.length) {
      const byLabel = new Map();

      for (const flip of day.flips) {
        const entry = byLabel.get(flip.label) || { count: 0, at: 0 };
        entry.count += 1;
        entry.at = Math.max(entry.at, flip.at);
        byLabel.set(flip.label, entry);
      }

      const shown = [...byLabel.entries()]
        .sort((a, b) => a[1].at - b[1].at)
        .map(([name, entry]) =>
          entry.count > 1
            ? `${escapeSlack(name)} ${entry.count}번(마지막 ${when(entry.at, t)})`
            : `${escapeSlack(name)} ${when(entry.at, t)}`
        );

      lines.push(
        `• 서점 따라가기: 서점이 일간·주간 순위를 새로 올린 것을 ${day.flips.length}번 알아채 그 회차에 반영했습니다 — ${shown.slice(-8).join(" · ")}`
      );
    } else if (day.sweeps.length || whole) {
      lines.push("• 서점 따라가기: 이 기간에 서점이 일간·주간 순위를 새로 올린 것을 보지 못했습니다");
    }

    // 6시간마다 전부 다시 받아 견준 결과. 따라가기가 제대로 돌면 여기서 새로 찾는 것이 없다.
    if (day.sweeps.length) {
      const lateCount = day.sweeps.reduce((sum, sweep) => sum + (Number(sweep.late) || 0), 0);
      // 견줄 값을 다 읽지 못한 때. 그때는 놓친 것이 없었는지 알 수 없으므로 따로 적는다.
      const unsure = day.sweeps.filter((sweep) => sweep.unsure).length;
      const unsureNote = unsure
        ? ` · 다만 그중 ${unsure}번은 견줄 값을 다 읽지 못해 일부 서점은 확인하지 못했습니다`
        : "";

      if (lateCount) {
        const byGroup = new Map();

        for (const entry of day.late) {
          const key = entry.group || storeLabel(entry.storeId);
          byGroup.set(key, (byGroup.get(key) || 0) + 1);
        }

        const shown = [...byGroup.entries()].map(([name, count]) => `${escapeSlack(name)} ${count}개`);

        lines.push(
          `• 전수 대조(6시간마다 전부 다시 받아 견줌): ${day.sweeps.length}번 — *그제야 찾은 변화 ${lateCount}개*(${shown.join(" · ")}). 이 목록들은 그때까지 화면이 서점보다 늦었습니다${unsureNote}`
        );
      } else if (unsure === day.sweeps.length) {
        lines.push(
          `• 전수 대조(6시간마다 전부 다시 받아 견줌): ${day.sweeps.length}번 — 견줄 값을 다 읽지 못해 놓친 변화가 없었는지 확인하지 못했습니다`
        );
      } else {
        lines.push(
          `• 전수 대조(6시간마다 전부 다시 받아 견줌): ${day.sweeps.length}번 — 놓친 변화 없음${unsureNote}`
        );
      }
    }

    const heldGroups = clusterByStore(day.held);

    for (const group of heldGroups.slice(-3)) {
      lines.push(
        `• 직전 순위 유지: ${storeLabel(group.storeId)} ${group.count}개 목록 ${range(group)} — 서점이 새 순위를 다 올리기 전이라 직전 순위를 보여 주다가, 올라온 뒤 바꿨습니다(정상)`
      );
    }

    const holding = clusterByStore(
      Object.values(state.held).map((entry) => ({ ...entry, from: entry.since, to: t }))
    );

    for (const group of holding) {
      lines.push(
        `• 지금 직전 순위 유지 중: ${storeLabel(group.storeId)} ${group.count}개 목록 (${when(group.from, t)}부터)`
      );
    }

    const failedGroups = clusterByStore(day.failed);

    for (const group of failedGroups.slice(-3)) {
      lines.push(
        `• 못 받았다가 다시 받은 목록: ${storeLabel(group.storeId)} ${group.count}개 (${range(group)})` +
          (group.error ? ` — 오류: ${escapeSlack(group.error)}` : "")
      );
    }

    if (day.shrunk.length) {
      troubled = true;
      const shown = day.shrunk
        .slice(-3)
        .map(
          (entry) =>
            `${storeLabel(entry.storeId)} ${escapeSlack(entry.name)} ${entry.before}권→${entry.items}권(${when(entry.at, t)})`
        );
      const more = day.shrunk.length > 3 ? ` 외 ${day.shrunk.length - 3}개` : "";
      lines.push(`• *크게 줄어든 채 들어온 목록 ${day.shrunk.length}개*: ${shown.join(", ")}${more}`);
    }

    return { label, lines, troubled };
  }

  async function composeStatus(t) {
    const open = Object.values(state.open);
    const day = daySummary(t);
    const lines = [];

    lines.push(
      open.length
        ? `⚠️ *도서 순위 대시보드 — 확인이 필요한 오류 ${open.length}건* (${dateTime(t)} 기준)`
        : day.troubled
          ? `🟡 *도서 순위 대시보드 — 지금은 정상, 그동안 확인할 일이 있었습니다* (${dateTime(t)} 기준)`
          : `✅ *도서 순위 대시보드 정상* (${dateTime(t)} 기준)`
    );

    for (const c of open) {
      lines.push(`• *${c.name}* — ${when(c.since, t)}부터 ${span(t - c.since)}째`);
      lines.push(`   ${c.detail}`);
    }

    lines.push("");
    lines.push(`*${day.label}*`);
    lines.push(...day.lines);
    lines.push("");
    lines.push("*지금*");
    lines.push(
      `• 수집: ${intervalMinutes}분마다 도는 중 · 방금 회차 ${state.streak.round ? "실패" : "정상"}`
    );

    const lists = await listSummary();

    if (lists) {
      lines.push(lists);
    }

    if (baseUrl) {
      lines.push(
        `• 화면 서버: ${state.streak.site ? `응답 없음(${escapeSlack(state.siteError)})` : "정상 응답"}`
      );
    }

    return lines.join("\n") + footer();
  }

  async function reportIfDue(t) {
    const slot = dueReportSlot(t, reportAt);

    if (!state.announced) {
      const hello =
        "🔔 *슬랙 알림이 연결됐습니다*\n" +
        `오류가 생기면 바로 알리고, 매일 ${reportAt.join(", ")}에 지난 하루 동안 수집이 제대로 됐는지 정리해 보냅니다.\n\n`;

      if (await send(hello + (await composeStatus(t)), "연결 인사")) {
        state.announced = true;
        // 인사에 상태가 들어 있다. 같은 자리의 요약을 곧바로 또 보내지 않는다.
        state.lastReportSlot = slot || state.lastReportSlot;
      }

      return;
    }

    if (slot && slot !== state.lastReportSlot) {
      if (await send(await composeStatus(t), `상태 요약 ${slot}`)) {
        state.lastReportSlot = slot;
      }
    }
  }

  // 마지막으로 수집이 돈 시각. 저장소에 남는 수집 기록(collect-heartbeat)을 먼저 보고,
  // 그걸 못 읽으면 화면 서버가 알려 주는 값으로 갈음한다. 둘 다 안 되면 NaN.
  async function lastCollectedAt() {
    if (deps.lastCollectedAt) {
      try {
        const at = Number(await deps.lastCollectedAt());

        if (Number.isFinite(at) && at > 0) {
          return at;
        }
      } catch (error) {
        // 아래 화면 서버 값으로 넘어간다.
      }
    }

    if (!baseUrl) {
      return NaN;
    }

    const meta = await fetchJson(`${baseUrl}/api/dashboard/meta`, SITE_TIMEOUT_MS);

    return meta.ok ? Date.parse((meta.body && meta.body.lastCheckedAt) || "") : NaN;
  }

  // ── 밖으로 내놓는 것 ──────────────────────────────────────────────────

  return {
    // 지금 못 받고 있다고 적혀 있는 목록. 다시 뜬 수집기가 첫 회차에 다시 받으려고 읽는다.
    failingIds() {
      return Object.keys((state && state.failing) || {});
    },

    // 수집기가 뜰 때 한 번. 적어 둔 상태를 읽고, 한동안 수집이 비었으면 알린다.
    async start() {
      await safely("상태 읽기", async () => {
        state = mergeState(await deps.loadState());
        savedJson = JSON.stringify(state);
        // savedJson 을 잡은 뒤에 바꾼다. 달라졌으면 첫 회차에서 저장된다.
        state.reportAt = reportAt.join(",");
        const open = Object.keys(state.open).length;
        log(`    알림  슬랙 알림 켜짐 — 열려 있는 오류 ${open}건 · 요약 ${reportAt.join(", ")} KST`);
      });

      await safely("공백 확인", async () => {
        const t = now();
        state.day.since = state.day.since || t;

        const last = await lastCollectedAt();

        if (!Number.isFinite(last) || last <= 0 || last > t) {
          return;
        }

        // 수집기가 꺼져 있던 동안도 첫 회차에서 "빈 구간"으로 잡히게 한다(observeRound).
        lastOkAt = last;

        // 처음 연결할 때는 지난 공백을 알리지 않는다. 인사가 먼저다.
        if (!state.announced || t - last <= GAP_LIMIT_MS) {
          return;
        }

        const text =
          `⚠️ *순위 수집이 멈춰 있었습니다* (${dateTime(t)})\n` +
          `• ${when(last, t)}부터 ${span(t - last)} 동안 수집 기록이 없습니다.\n` +
          "• 지금 수집기가 다시 떠서 이번 회차부터 이어서 모읍니다." +
          footer();

        if (await send(text, "수집 공백")) {
          state.sent.push(t);
        }

        await persist();
      });
    },

    // 회차가 끝날 때마다. observed = { roundOk, roundError, fetched, writeFailed, wrote, remote }
    async afterRound(observed) {
      await safely("회차 알림", async () => {
        const t = now();

        observeRound(observed || {}, t);
        await checkSite(t);
        await settle(ownedByRound, roundConditions(t), t);
        await reportIfDue(t);
        await persist();
      });
    },

    // 순위 대조 검사가 끝날 때마다. check = { status, report } 또는 null(검사를 안 돌림).
    async afterRankCheck(check) {
      if (!check) {
        return;
      }

      await safely("대조 알림", async () => {
        const t = now();
        const report = check.report && typeof check.report === "object" ? check.report : null;
        const mismatches = report && Array.isArray(report.fixedProblems) ? report.fixedProblems : [];
        const active = new Map();

        // "우리 값이 묵어서 다르다"고 나온 줄. 줄 끝의 "(우리 값 N분 전)"은 검사마다 달라지므로
        // " → " 앞(책 · 서점 · 목록)으로 같은 자리인지 가린다.
        //
        // 서점이 목록을 덜 내줘 직전 값을 붙들고 있는 목록(held)은 뺀다. 그 목록이 서점과
        // 다른 것은 알고 그러는 것이고, 오래가면 "장시간 보류"가 알린다.
        const drifted = (
          report && Array.isArray(report.staleDriftDetail)
            ? report.staleDriftDetail.filter((entry) => entry && !entry.held).map((entry) => entry.line)
            : report && Array.isArray(report.staleDrift)
              ? report.staleDrift
              : []
        ).map(String);
        const driftNow = {};

        for (const line of drifted) {
          const where = line.split(" → ")[0].slice(0, 120);
          const before = state.drift[where];

          driftNow[where] = { count: before ? before.count + 1 : 1, line: line.slice(0, 200) };
        }

        // 검사를 끝까지 못 돌린 때(report 없음)는 지난 기록을 그대로 둔다.
        if (report) {
          state.drift = driftNow;
        }

        state.rank = {
          status: check.status,
          at: t,
          ok: report && Number.isFinite(report.fixedOk) ? report.fixedOk : null,
          bad: report ? mismatches.length : null
        };
        state.day.checks.push({ ...state.rank, drift: drifted.length });

        if (check.status === 1) {
          const shown = mismatches.slice(0, 5).map((line) => escapeSlack(line));
          const more = mismatches.length > 5 ? `\n   … ${mismatches.length - 5}건 더` : "";

          active.set("rank", {
            name: "순위 불일치 — 화면 순위가 서점과 다름",
            detail: shown.length
              ? shown.join("\n   ") + more
              : "어느 책인지는 수집 기록의 “순위 대조 검사” 부분에 있습니다.",
            hint: "방금 수집한 값인데도 서점 페이지와 다릅니다. 수집 코드 점검이 필요합니다."
          });
        } else if (check.status !== 0 && state.open.rank) {
          // 판정을 못 내린 검사(값이 묵었거나 검사기가 못 돎)로는 불일치를 닫지 않는다.
          const { name, detail, hint } = state.open.rank;
          active.set("rank", { name, detail, hint });
        }

        if (report && Array.isArray(report.lag)) {
          // 이전 값 표시가 붙은 목록은 위의 "수집 실패"·"장시간 보류"가 이미 맡고 있다.
          const late = report.lag.filter(
            (group) => group && !group.stale && group.over >= LAG_OVER_MINUTES
          );

          state.streak.lag = late.length ? state.streak.lag + 1 : 0;
          state.lagDetail = late
            .slice(0, 6)
            .map((group) => `${group.where} ${span(group.age * MINUTE)} 전 수집(예정보다 ${span(group.over * MINUTE)} 늦음)`);
        }

        if (state.streak.lag >= REPEAT) {
          active.set("lag", {
            name: "수집 지연",
            detail: escapeSlack(state.lagDetail.join(" · ")),
            hint: "수집은 돌고 있지만 이 목록들이 예정 시각을 넘겨도 새로 들어오지 않습니다."
          });
        }

        const stuck = Object.values(state.drift).filter((entry) => entry.count >= REPEAT);

        if (stuck.length) {
          const shown = stuck.slice(0, 5).map((entry) => escapeSlack(entry.line));
          const more = stuck.length > 5 ? `\n   … ${stuck.length - 5}건 더` : "";

          active.set("drift", {
            name: "화면 순위가 서점보다 한 시간 넘게 늦음",
            detail: shown.join("\n   ") + more,
            hint: "서점이 바꾼 순위를 두 검사 연속 따라가지 못했습니다. 수집은 돌고 있으므로 따라가는 규칙을 손봐야 하는 경우입니다."
          });
        }

        await settle((key) => key === "rank" || key === "lag" || key === "drift", active, t);
        await persist();
      });
    }
  };
}

const OFF = {
  failingIds() {
    return [];
  },
  async start() {},
  async afterRound() {},
  async afterRankCheck() {}
};

// 수집기용. 슬랙 주소가 없거나 dry-run 이면 아무것도 하지 않는 것을 돌려준다 —
// dry-run 수집기(EKS 시험 가동)는 실제 수집기와 나란히 돌기 때문에, 둘 다 보내면
// 같은 오류가 두 번씩 온다.
function createCollectorNotifier(server) {
  try {
    return buildCollectorNotifier(server);
  } catch (error) {
    // 알림을 못 차렸다고 수집기가 못 뜨면 안 된다.
    console.log(`    알림  슬랙 알림 꺼짐 — 준비 중 오류: ${error && error.message}`);
    return OFF;
  }
}

function buildCollectorNotifier(server) {
  const webhook = String(process.env.SLACK_WEBHOOK_URL || "").trim();

  if (!webhook) {
    console.log("    알림  슬랙 알림 꺼짐 — SLACK_WEBHOOK_URL 이 없다");
    return OFF;
  }

  if (server.isDryRun()) {
    console.log("    알림  슬랙 알림 꺼짐 — dry-run 수집기는 보내지 않는다");
    return OFF;
  }

  const runUrl =
    process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
      ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
      : "";

  return createNotifier({
    post: (text) => postSlack(text, { webhook }),
    baseUrl: process.env.BASE_URL || "",
    runUrl,
    reportAt: process.env.SLACK_REPORT_AT || "",
    intervalMinutes: server.COLLECT_INTERVAL_MINUTES,
    async lastCollectedAt() {
      return Date.parse((await server.readCollectHeartbeat()) || "");
    },
    async loadState() {
      const entry = await server.readPersistedSource(STATE_ID);
      return entry && entry.payload ? entry.payload.state : null;
    },
    async saveState(state) {
      // items 는 비워 둔다. readPersistedSource 가 items 배열이 있는 행만 읽는다.
      await server.writePersistedSource(
        STATE_ID,
        { items: [], checkedAt: new Date().toISOString(), state },
        Date.now() + STATE_TTL_MS
      );
    }
  });
}

module.exports = {
  createNotifier,
  createCollectorNotifier,
  isPausedAnswer,
  dueReportSlot,
  parseReportAt,
  heldAlertAt,
  STATE_ID
};
