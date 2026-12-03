"use strict";

// GitHub Actions 수집기. 교보·예스24 를 모으고 화면이 읽는 스냅샷을 만든다.
// 알라딘은 해외 접속을 막아서 이 러너에서는 못 받는다. 회차마다 Vercel(서울)에게
// 알라딘을 받아 달라고 부탁하고(collectRemoteRows), Vercel 이 남긴 알라딘 행이
// 바뀌었는지 보고 스냅샷에 싣는다(server.js "누가 어느 서점을 모으는가" 참고).
//
//   node scripts/collector.js --until <마감 epoch초> [--first-scope all] [--problems <파일>]
//   node scripts/collector.js --forever     마감 없이 계속 돈다(EKS 파드).
//   node scripts/collector.js --once        한 회차만 돌고 끝낸다(로컬 확인).
//
// COLLECT_DRY_RUN=1 이면 서점은 실제로 긁되 Supabase 에는 쓰지 않는다(server.js isDryRun).
// COLLECT_ALIVE_FILE 을 주면 회차마다 그 파일을 갱신한다 — 파드 liveness 검사가 본다.
// SLACK_WEBHOOK_URL 을 주면 오류와 하루 요약을 슬랙으로 보낸다(scripts/notifier.js).
//
// 한 프로세스가 마감까지 살아 있으면서 5분마다 돈다. 회차마다 새로 띄우면 메모리가
// 비어서 매번 Supabase 에서 목록 230여 개(약 11MB)를 다시 읽게 된다.
//
// 제1 규칙은 collect.yml 과 같다: 어떤 실패도 이 순환을 끝내지 않는다. 문제는
// 모아 두었다가 마감 때 --problems 파일에 적고, 판정(실행을 빨갛게 할지)은
// 워크플로가 한다. 이 프로세스는 마감에 닿았을 때만 0 으로 끝난다.

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const server = require("../server.js");
const { createCollectorNotifier, isPausedAnswer } = require("./notifier.js");

function parseArgs(argv) {
  const args = {};

  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];

    if (!key.startsWith("--")) {
      continue;
    }

    const next = argv[index + 1];

    // 값 없는 스위치(--once, --forever)도 받는다.
    if (next === undefined || next.startsWith("--")) {
      args[key.slice(2)] = true;
    } else {
      args[key.slice(2)] = next;
      index += 1;
    }
  }

  return args;
}

const args = parseArgs(process.argv.slice(2));

// 시계의 경계에서 조금 지나 깨운다(1분 주기면 매분 15초). 딱 경계(0초)에 두면 서점이 순위를
// 갈아 끼우는 순간과 겹쳐 이전 기준을 받을 수 있다.
// (5분 주기이던 때는 경계 + 60초, 곧 :01 :06 :11 … 이었다.)
const INTERVAL_MS = server.COLLECT_INTERVAL_MINUTES * 60 * 1000;
const OFFSET_MS = Math.min(60 * 1000, INTERVAL_MS / 4);

// 전부 다시 받는 전수 수집은 6시간에 한 번(UTC 00·06·12·18시 = 한국 09·15·21·03시).
//
// 일간·주간·월간은 이제 이때만 받는 것이 아니다. 회차마다 서점이 새 집계를 올렸는지 보고
// 올렸으면 그 회차에 받는다(server.js followStores). 전수 수집은 그러고도 놓친 것이 있는지
// 세는 검사로 남는다 — 여기서야 바뀐 것이 보인 목록 수가 아침 슬랙 점검에 적힌다.
//
// ⚠ 한국 시간 10시대에는 전수 수집을 두지 않는다. admin-v3.1 배치
// "출판 상품 랭킹 v2 크롤링"이 매일 10:00 에 같은 세 서점의 베스트셀러를 긁는다
// (보통 7분, 길면 20분 · 실패 서점은 10분 간격 재수집). 이 수집기(EKS)와 admin 배치
// 서버는 같은 NAT 로 나가서 서점에는 한 IP(54.180.x.x)로 보인다 — 둘이 겹치면 요청이
// 한 IP 로 몰려 서점이 막을 수 있고, 막히면 둘 다 멈춘다.
// admin 의 매시 40분 ISBN 보강(9~11시 제외)과도 겹치지 않게 정각 직후에 둔다.
// 이 값을 바꿀 때는 admin-v3.1 apps/batch/src/modules/publish-rank-v2-schedule 의 시각을 같이 본다.
const ALL_SCOPE_HOURS = new Set([0, 6, 12, 18]);

// 순위 대조 검사는 서점 페이지를 여러 장 여는 일이라 한 시간에 한 번.
const CHECK_TIMEOUT_MS = 10 * 60 * 1000;
// 그 검사를 돌리는 때(매시 이 분 이후 첫 회차). 검사가 도는 1~2분 동안은 수집 회차가 쉬는데,
// 정각 직후에 두면 서점이 실시간 순위를 갈아 끼우는 때(교보 :02, 알라딘 :12 무렵)와 겹쳐
// 그 변화를 늦게 알아챈다. 분야 목록이 따라오는 것(10분 재확인)까지 끝난 뒤, admin 의 매시
// 40분 작업보다는 앞에 둔다.
const CHECK_MINUTE = 25;

// 이 러너가 직접 못 받는 서점은 Vercel(서울)에게 받아 달라고 한다. 지금은 알라딘이다
// — 해외 접속을 막아 이 러너(미국)에서는 403 이지만 Vercel 에서는 받아진다.
// Vercel 은 받은 것을 목록 행으로만 남기고, 스냅샷은 이 수집기가 그 행을 읽어 만든다.
// Vercel 함수 상한(300초) 안에서 끝나야 한다. 전수 수집이 1분 남짓이다.
const REMOTE_STORES = String(process.env.VERCEL_COLLECT_STORES || "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
const REMOTE_TIMEOUT_MS = 280 * 1000;

const problems = new Set();
let staleWarn = false;
let remoteFailStreak = 0;
let remoteSkipLogged = false;

// Vercel 이 "서점이 막아서 쉰다"고 알려 온 서점과 그 끝. 그동안은 Vercel 을 부르지 않는다.
// Vercel 은 요청마다 새로 뜰 수 있어 "쉬는 중"이라는 기억이 이어진다는 보장이 없다 — 막힌
// 서점을 1분마다 다시 두드리지 않으려면 오래 떠 있는 이쪽이 지켜야 한다. 거듭 막히면 더 길게
// 쉰다(server.js 의 HOST_REST_STEPS_MS 와 같은 걸음).
const REMOTE_REST_STEPS_MS = [2, 5, 15, 30].map((minutes) => minutes * 60 * 1000);
const REMOTE_REST_FORGET_MS = 60 * 60 * 1000;
const remoteRest = new Map();

// Vercel 의 답에 실려 온 "쉬는 서점"을 받아 적는다. 쉬기로 했으면 그 끝(ms), 아니면 0.
function noteRemoteRest(store, rest, now = Date.now()) {
  const entries = (Array.isArray(rest) ? rest : []).filter(
    (entry) => entry && Number(entry.until) > now
  );

  if (!entries.length) {
    return 0;
  }

  const known = remoteRest.get(store) || { until: 0, level: 0 };
  const level = known.until && now - known.until > REMOTE_REST_FORGET_MS ? 0 : known.level;
  const step = REMOTE_REST_STEPS_MS[Math.min(level, REMOTE_REST_STEPS_MS.length - 1)];
  const asked = Math.max(...entries.map((entry) => Number(entry.until)));
  // Vercel 이 알려 준 끝과 이쪽 걸음 가운데 더 긴 쪽. 한 시간을 넘기지는 않는다.
  const until = Math.min(now + 60 * 60 * 1000, Math.max(asked, now + step));

  remoteRest.set(store, { until, level: level + 1, reason: String(entries[0].reason || "") });
  return until;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 로그 시각은 한국 시간으로 날짜까지 찍는다. 파드 로그는 며칠씩 이어지고, 보는 사람이
// 서점 순위가 바뀐 시각(한국 시간)과 바로 견줄 수 있어야 한다.
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

function kst(ms = Date.now()) {
  return new Date(ms + KST_OFFSET_MS).toISOString().slice(0, 19).replace("T", " ");
}

function stamp() {
  return `${kst()} KST`;
}

const STORE_LABEL = { kyobo: "교보", yes24: "예스24", aladin: "알라딘" };

// 이 회차에 서점에서 받은 목록과 Supabase 쓰기를 줄여 찍는다(server.js takeRoundStats).
//   서점  교보 3/3 · 예스24 2/2 · 알라딘 1/1        받은 목록/시도한 목록
//   저장  source_snapshots 3 · rank_history 1      (dry-run 이면 "건너뜀")
//   보류  [예스24] 일별 베스트셀러 외 27개 — 예스24가 1쪽(24위까지)만 내줬습니다. …
//   ✖ 실패 [교보] kyobo-realtime (교보 실시간) 4.1초 — HTTP 503 … · 대신 쓴 값: 메모리 값
function logRoundStats(stats) {
  const byStore = new Map();

  for (const entry of stats.fetched) {
    const row = byStore.get(entry.storeId) || { tried: 0, ok: 0, items: 0 };
    row.tried += 1;
    row.ok += entry.ok ? 1 : 0;
    row.items += entry.items || 0;
    byStore.set(entry.storeId, row);
  }

  const stores = [...byStore.entries()]
    .map(([id, row]) => `${STORE_LABEL[id] || id} ${row.ok}/${row.tried}(${row.items}권)`)
    .join(" · ");
  console.log(`    서점  ${stores || "받은 목록 없음(바뀐 서점 없음)"}`);

  const writes = Object.entries(stats.writes);
  if (writes.length) {
    const dry = server.isDryRun();
    const text = writes
      .map(([table, n]) => {
        const parts = [];
        if (n.ok) parts.push(`${n.ok}`);
        if (n.skipped) parts.push(`${n.skipped} 건너뜀`);
        if (n.failed) parts.push(`${n.failed} 실패`);
        return `${table} ${parts.join("/")}`;
      })
      .join(" · ");
    console.log(`    저장  ${text}${dry ? "  (dry-run)" : ""}`);
  }

  // 받기는 했는데 서점 목록이 정말로 빈 경우(예: 새벽의 예스24 전집·인물 실시간).
  // 실패가 아니므로 실패 수에 넣지 않고, 어떤 목록이 비었는지만 한 줄로 남긴다.
  const empty = stats.fetched.filter((entry) => entry.ok && entry.items === 0);
  if (empty.length) {
    const names = empty
      .map((entry) => `[${STORE_LABEL[entry.storeId] || entry.storeId}] ${entry.name}`)
      .join(" · ");
    console.log(`    빈 목록  ${names}  (서점 목록이 비어 있음, 실패 아님)`);
  }

  // 서점이 목록을 끝까지 내주지 않아 직전 목록을 붙든 경우(server.js findHoldReason).
  // 예스24 일간이 새벽마다 이렇다 — 28개가 한꺼번에 걸리므로 목록마다 한 줄씩 찍지 않고
  // 이유별로 묶는다. 실패가 아니라서 실패 수에도 넣지 않는다.
  const held = stats.fetched.filter((entry) => entry.held);
  const heldByReason = new Map();
  for (const entry of held) {
    const group = heldByReason.get(entry.held) || [];
    group.push(entry);
    heldByReason.set(entry.held, group);
  }
  for (const [reason, group] of heldByReason) {
    const first = group[0];
    const others = group.length > 1 ? ` 외 ${group.length - 1}개` : "";
    console.log(
      `    보류  [${STORE_LABEL[first.storeId] || first.storeId}] ${first.name}${others} — ${reason} 직전 목록을 유지하고 잠시 뒤 다시 받는다`
    );
  }

  const failed = stats.fetched.filter((entry) => !entry.ok && !entry.held);
  for (const entry of failed) {
    console.log(
      `    ✖ 실패 [${STORE_LABEL[entry.storeId] || entry.storeId}] ${entry.id} (${entry.name}) ${(entry.ms / 1000).toFixed(1)}초 — ${entry.error} · 대신 쓴 값: ${entry.fallback}`
    );
  }

  const writeFailed = writes.reduce((sum, [, n]) => sum + n.failed, 0);
  // wrote 는 실제로 보낸 쓰기(성공+실패)다. 알림이 "저장이 다시 된다"를 이걸로 안다.
  const wrote = writes.reduce((sum, [, n]) => sum + n.ok + n.failed, 0);
  return { failedLists: failed.length, writeFailed, wrote, tried: stats.fetched.length };
}

// 한 시간마다 지난 한 시간을 한 줄로 묶는다. 로그를 위로 넘겨 보지 않아도
// "이 시간대에 몇 번 돌았고 몇 번 실패했는지"를 바로 본다.
const hourly = { rounds: 0, failedRounds: 0, failedLists: 0, writeFailed: 0, maxMs: 0 };

function logHourly(label) {
  if (!hourly.rounds) {
    return;
  }

  console.log(
    `${stamp()} ■ 지난 1시간(${label}) 회차 ${hourly.rounds} · 실패 회차 ${hourly.failedRounds} · 실패 목록 ${hourly.failedLists} · 저장 실패 ${hourly.writeFailed} · 가장 긴 회차 ${(hourly.maxMs / 1000).toFixed(1)}초`
  );
  Object.assign(hourly, { rounds: 0, failedRounds: 0, failedLists: 0, writeFailed: 0, maxMs: 0 });
}

// 어디서 던져진 것이든 순환을 끝내지 않는다. 기록만 한다.
process.on("unhandledRejection", (error) => {
  console.error(`${stamp()} 처리되지 않은 거부:`, error);
});

function describeResult(result) {
  if (!result.ok) {
    return `실패 — ${result.error || result.storageError || "알 수 없음"}`;
  }

  const probe = (result.probe || [])
    .map((entry) => `${entry.storeId}:${entry.ok ? (entry.changed ? "바뀜" : "같음") : "실패"}`)
    .join(" ");
  const foreign = (result.foreignChanged || []).length
    ? ` · 다른 수집기 행 ${result.foreignChanged.length}개 바뀜`
    : "";
  const action = result.skipped
    ? "건너뜀"
    : server.isDryRun()
      ? "스냅샷 만듦(dry-run, 저장 안 함)"
      : "스냅샷 다시 씀";

  return `${action}${probe ? ` · ${probe}` : ""}${foreign}`;
}

// 서점 따라가기(server.js followStores)가 이 회차에 한 일을 한 줄로. 한 일이 없으면 "".
//   교보 일간(2026.12.03) 바뀜 → 분야 27개 · 새로 27 · 뒤처진 것 7 · 재확인 20 · 실패 1
function describeFollow(follow) {
  if (!follow || typeof follow !== "object") {
    return "";
  }

  const parts = [];

  // Vercel 이 돌려준 값일 수 있다. 모양이 어긋난 답 하나로 수집 순환이 죽으면 안 된다.
  for (const flip of Array.isArray(follow.flips) ? follow.flips : []) {
    if (!flip || !flip.label) {
      continue;
    }

    parts.push(
      `${flip.label}${flip.stamp ? `(${flip.stamp})` : ""} 바뀜${flip.members ? ` → 분야 ${flip.members}개` : ""}`
    );
  }

  const reloaded = follow.reloaded || {};
  const names = {
    new: "새로",
    behind: "뒤처진 것",
    settle: "그대로인지",
    confirm: "재확인",
    retry: "실패해서 다시",
    rotate: "돌려 보기"
  };

  for (const [key, label] of Object.entries(names)) {
    if (reloaded[key]) {
      parts.push(`${label} ${reloaded[key]}`);
    }
  }

  if (follow.changed) {
    parts.push(`바뀐 목록 ${follow.changed}`);
  }

  if (follow.failed) {
    parts.push(`실패 ${follow.failed}`);
  }

  if (follow.deferred) {
    parts.push(`미룸 ${follow.deferred}`);
  }

  return parts.join(" · ");
}

// 전수 수집이 그제야 찾은 변화(server.js followLateChanges). 따라가기가 놓친 것이다.
function describeLate(late) {
  if (!Array.isArray(late) || !late.length) {
    return "";
  }

  const shown = late
    .slice(0, 5)
    .filter(Boolean)
    .map((entry) => `[${STORE_LABEL[entry.storeId] || entry.storeId}] ${entry.name}`);

  return `${late.length}개 — ${shown.join(", ")}${late.length > 5 ? ` 외 ${late.length - 5}개` : ""}`;
}

// Vercel 에게 맡은 서점(알라딘)을 받아 달라고 한다. 실패해도 이 회차의 교보·예스24
// 수집은 그대로 한다. 연속으로 실패하면 마감 때 빨간 표시로 알린다.
// 돌려주는 것은 서점별 결과 [{ store, ok, line }] 다 — 알림이 연속 실패를 센다.
async function collectRemoteRows(scope) {
  const results = [];

  if (!REMOTE_STORES.length) {
    return results;
  }

  const base = String(process.env.BASE_URL || "").trim().replace(/\/$/, "");
  const secret = String(process.env.COLLECT_SECRET || "").trim();

  if (!base || !secret) {
    if (!remoteSkipLogged) {
      remoteSkipLogged = true;
      console.log(`${stamp()} Vercel 수집 건너뜀 — BASE_URL 이나 COLLECT_SECRET 이 없다`);
      problems.add("Vercel 에 알라딘 수집을 부탁하지 못했다(BASE_URL 또는 COLLECT_SECRET 없음).");
    }
    return REMOTE_STORES.map((store) => ({
      store,
      ok: false,
      line: "수집을 부탁할 주소(BASE_URL)나 비밀값(COLLECT_SECRET)이 없음"
    }));
  }

  for (const store of REMOTE_STORES) {
    let line;
    let ok = false;
    let follow = null;
    // 전수 수집에서 놓친 변화. 답을 못 받았으면 null 로 둔다 — "없었다"([])와 다르다.
    let late = null;
    // Vercel 이 프로젝트를 멈췄다고 답했다(지출 한도). 알림이 기다리지 않고 바로 간다.
    let paused = false;

    // 서점이 막아서 쉬는 중이면 부르지 않는다. 실패로 세므로 이어지면 알림이 간다.
    const resting = remoteRest.get(store);

    if (resting && resting.until > Date.now()) {
      line = `부르지 않음 — 서점이 요청을 막아 ${kst(resting.until).slice(11, 16)} KST 까지 쉰다${resting.reason ? ` (${resting.reason})` : ""}`;
      console.log(`${stamp()} vercel:${store.padEnd(6)} scope=${scope.padEnd(8)} ${line}`);
      results.push({ store, ok: false, line, follow: null, late: null });
      continue;
    }

    try {
      const response = await fetch(
        `${base}/api/collect-rows?store=${encodeURIComponent(store)}&scope=${scope}`,
        {
          headers: { authorization: `Bearer ${secret}` },
          signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS)
        }
      );
      const raw = await response.text().catch(() => "");
      let body = {};

      try {
        body = JSON.parse(raw) || {};
      } catch (error) {
        body = {};
      }

      ok = response.ok && body.ok === true;
      paused = isPausedAnswer(response.status, response.headers.get("x-vercel-error"), raw);
      const what = scope === "all" ? "전부 받음" : body.changed ? "바뀜, 다시 받음" : "같음";
      line = paused
        ? `HTTP ${response.status} · 사이트가 멈춰 있다(DEPLOYMENT_PAUSED — 버셀 지출 한도)`
        : `HTTP ${response.status} · ${((body.elapsedMs || 0) / 1000).toFixed(1)}초 · ${ok ? what : body.error || "실패"}`;
      follow = body.follow && typeof body.follow === "object" ? body.follow : null;
      late = ok && Array.isArray(body.late) ? body.late : null;

      const restUntil = noteRemoteRest(store, body.rest);

      if (restUntil) {
        line += ` · 서점이 요청을 막아 ${kst(restUntil).slice(11, 16)} KST 까지 쉰다`;
      }
    } catch (error) {
      line = `요청 실패 — ${error.message}`;
    }

    remoteFailStreak = ok ? 0 : remoteFailStreak + 1;
    console.log(`${stamp()} vercel:${store.padEnd(6)} scope=${scope.padEnd(8)} ${line}`);

    try {
      const followed = describeFollow(follow);

      if (followed) {
        console.log(`    따라감 ${followed}`);
      }

      if (late && late.length) {
        console.log(`    늦게 찾음 ${describeLate(late)}`);
      }
    } catch (error) {
      // 적는 것이 실패해도 수집은 그대로 간다.
      console.error(`${stamp()} vercel:${store} 따라가기 결과를 적지 못했다:`, error.message);
    }

    results.push({ store, ok, line, follow, late, paused });

    if (remoteFailStreak >= 5) {
      problems.add("Vercel 의 알라딘 수집이 5회 넘게 연속 실패한 적이 있다.");
    }
  }

  return results;
}

// 서점 페이지를 직접 열어 배포된 화면의 순위와 견준다. 결과로 순환을 멈추지 않는다
// — 검사가 수집을 멈추게 했다가 네 번 당했다(collect.yml 맨 위 설명).
//
// 돌려주는 것은 { status, report } 다. report 는 검사기가 --report 파일에 적은 숫자와
// 어긋난 줄이고, 알림이 슬랙에 그대로 옮긴다. 검사를 안 돌렸으면 null.
function runRankCheck() {
  const base = String(process.env.BASE_URL || "").trim();

  if (!base) {
    console.log("--- 순위 대조 검사 건너뜀 (BASE_URL 없음)");
    return null;
  }

  console.log("--- 순위 대조 검사");
  const reportFile = path.join(os.tmpdir(), `check-ranks-${process.pid}.json`);
  // 지난 검사가 남긴 파일을 이번 결과로 읽지 않게 먼저 지운다.
  fs.rmSync(reportFile, { force: true });
  const result = spawnSync(
    process.execPath,
    [path.join(__dirname, "check-ranks.js"), "--base", base, "--books", "4", "--report", reportFile],
    { stdio: "inherit", timeout: CHECK_TIMEOUT_MS }
  );
  let report = null;

  try {
    report = JSON.parse(fs.readFileSync(reportFile, "utf8"));
    fs.rmSync(reportFile, { force: true });
  } catch (error) {
    // 검사기가 적기 전에 죽었거나 시간 초과. 종료 코드만으로 판단한다.
    report = null;
  }

  switch (result.status) {
    case 0:
      console.log("--- 검사 통과");
      staleWarn = false;
      break;
    case 3:
      console.log("--- 값이 묵었거나 묵은 값이 어긋난다. 기록만 하고 계속 수집한다.");
      staleWarn = true;
      break;
    case 1:
      console.log("--- 방금 가져온 값이 서점과 어긋난다. 기록만 하고 계속 수집한다.");
      problems.add("방금 가져온 값이 서점과 어긋난 적이 있다.");
      break;
    default:
      // 2(검사기가 배포나 서점 페이지를 못 엶)이거나 시간 초과. 수집의 문제가 아니다.
      console.log(`--- 검사기를 끝까지 돌리지 못했다(${result.status ?? "시간 초과"}). 계속 수집한다.`);
  }

  return { status: result.status, report };
}

// 회차가 끝날 때마다 갱신한다. 서점 요청이 어딘가에서 영영 걸려 루프가 멈추면
// 이 파일이 낡고, 파드의 liveness 검사가 컨테이너를 다시 띄운다.
function touchAliveFile() {
  const file = process.env.COLLECT_ALIVE_FILE;

  if (!file) {
    return;
  }

  try {
    fs.writeFileSync(file, `${new Date().toISOString()}\n`);
  } catch (error) {
    console.error(`${stamp()} alive 파일을 쓰지 못했다:`, error.message);
  }
}

function writeProblems() {
  if (staleWarn) {
    problems.add("마지막 검사에서 데이터가 묵어 있었다.");
  }

  if (args.problems && problems.size) {
    fs.appendFileSync(args.problems, [...problems].map((line) => `${line}\n`).join(""));
  }
}

async function main() {
  await server.ensureEnv();

  const deadline = args.forever
    ? Number.POSITIVE_INFINITY
    : Number(args.until) > 0
      ? Number(args.until) * 1000
      : Date.now() + 330 * 60 * 1000;
  const until = Number.isFinite(deadline) ? `${kst(deadline).slice(11, 16)} KST 까지` : "마감 없음";
  let round = 0;
  let lastSummaryHour = new Date(Date.now() + KST_OFFSET_MS).getUTCHours();
  let scope = args["first-scope"] === "all" ? "all" : "realtime";
  let lastAllHour = -1;
  let lastCheckHour = -1;
  let failStreak = 0;

  console.log(
    `${stamp()} 수집기 시작 — ${server.describeCollectRole()} · ${args.once ? "한 회차만" : `${INTERVAL_MS / 60000}분 간격 · ${until}`}`
  );

  // 첫 회차(전수면 2분쯤)가 끝나기 전에 liveness 가 낡았다고 보지 않게 먼저 한 번 남긴다.
  touchAliveFile();

  // 슬랙 알림. 주소가 없으면 아무것도 하지 않는 것이 온다. 여기서 무엇이 실패해도
  // 수집은 그대로 간다(notifier.js 가 오류를 삼킨다).
  const notifier = createCollectorNotifier(server);
  await notifier.start();

  // 직전 수집기가 못 받고 있던 목록을 첫 회차가 바로 다시 받게 한다. 실패한 목록은 프로세스가
  // 기억하는데(server.js fetchFailedAt), 수집기가 다시 뜨면 그 기억이 사라진다 — 알림 상태에
  // 남은 것을 넘겨준다. 여기서 무엇이 잘못돼도 수집은 그대로 간다.
  try {
    const pending = typeof notifier.failingIds === "function" ? notifier.failingIds() : [];
    const taken = server.rememberFailedSources(pending);

    if (taken) {
      console.log(`${stamp()} 못 받고 있던 목록 ${taken}개를 첫 회차에 다시 받는다`);
    }
  } catch (error) {
    console.error(`${stamp()} 못 받고 있던 목록을 넘겨받지 못했다:`, error.message);
  }

  for (;;) {
    const hour = new Date().getUTCHours();
    const kstHour = new Date(Date.now() + KST_OFFSET_MS).getUTCHours();

    if (kstHour !== lastSummaryHour) {
      logHourly(`${String(lastSummaryHour).padStart(2, "0")}시대`);
      lastSummaryHour = kstHour;
    }

    // 같은 시간에 두 번 돌지 않는다.
    if (ALL_SCOPE_HOURS.has(hour) && lastAllHour !== hour) {
      scope = "all";
      lastAllHour = hour;
    }

    round += 1;
    const roundStartedAt = Date.now();
    let roundOk = false;
    let roundError = "";
    let follow = null;
    // 전수 수집에서 놓친 변화. 견주지 못했으면 null 로 둔다 — "없었다"([])와 다르다.
    let late = null;
    console.log(`${stamp()} ▶ 회차 #${round} 시작 scope=${scope}`);
    server.takeRoundStats(); // 회차 사이에 쌓인 것은 버리고 이 회차 것만 센다.

    // 알라딘을 먼저 받아 둔다. 그래야 바로 뒤의 스냅샷이 이번 회차의 알라딘을 싣는다.
    // 여기서 무엇이 잘못돼도 순환은 죽지 않는다 — 이 회차의 교보·예스24 는 그대로 받는다.
    const remote = await collectRemoteRows(scope).catch((error) => {
      console.error(`${stamp()} Vercel 수집 요청을 처리하지 못했다:`, error);

      return REMOTE_STORES.map((store) => ({
        store,
        ok: false,
        line: `요청 실패 — ${(error && error.message) || error}`,
        follow: null,
        late: null
      }));
    });

    try {
      const result = await server.runCollection({ scope });
      roundOk = Boolean(result.ok);
      roundError = roundOk ? "" : result.error || result.storageError || "";
      console.log(
        `${stamp()} ${roundOk ? "✔" : "✖"} 회차 #${round} ${roundOk ? "끝" : "실패"} scope=${scope} ${(result.elapsedMs / 1000 || 0).toFixed(1)}초 · ${describeResult(result)}`
      );
      failStreak = roundOk ? 0 : failStreak + 1;
      follow = result.follow || null;
      late = Array.isArray(result.late) ? result.late : null;

      const followed = describeFollow(follow);

      if (followed) {
        console.log(`    따라감 ${followed}`);
      }

      if (late && late.length) {
        console.log(`    늦게 찾음 ${describeLate(late)}`);
      }
    } catch (error) {
      failStreak += 1;
      roundError = (error && error.message) || String(error);
      console.error(`${stamp()} ✖ 회차 #${round} 실패 scope=${scope}:`, error);
    }

    const stats = server.takeRoundStats();
    const counted = logRoundStats(stats);
    hourly.rounds += 1;
    hourly.failedRounds += roundOk ? 0 : 1;
    hourly.failedLists += counted.failedLists;
    hourly.writeFailed += counted.writeFailed;
    hourly.maxMs = Math.max(hourly.maxMs, Date.now() - roundStartedAt);

    // 목록 하나가 실패한 것으로는 실행을 빨갛게 하지 않는다. 로그(✖ 실패 줄)와 시간 요약에만
    // 남긴다 — 서점 한 쪽의 일시적 시간 초과는 흔하고, 다음 회차가 다시 받는다.

    // 연속 실패해도 멈추지 않는다. 계속 두드리다 상대가 돌아오면 그 순간 이어서
    // 모은다. 빨간 표시는 마감 때 낸다.
    if (failStreak >= 5) {
      problems.add("수집이 5회 넘게 연속 실패한 적이 있다.");
    }

    touchAliveFile();

    await notifier.afterRound({
      startedAt: roundStartedAt,
      roundOk,
      roundError,
      fetched: stats.fetched,
      writeFailed: counted.writeFailed,
      wrote: counted.wrote,
      remote,
      // 서점 따라가기가 한 일과, 전수 수집이 그제야 찾은 변화. 아침 점검에 적는다.
      follow: [follow, ...remote.map((entry) => entry.follow)].filter(Boolean),
      sweep: scope === "all" && roundOk,
      // 맡은 서점과 Vercel(알라딘) 양쪽을 다 견줬을 때만 true. 한쪽이라도 못 견줬으면
      // 아침 점검이 "놓친 변화 없음"이라고 적지 않는다.
      compared: Array.isArray(late) && remote.every((entry) => Array.isArray(entry.late)),
      late: [...(late || []), ...remote.flatMap((entry) => entry.late || [])]
    });

    if (args.once) {
      break;
    }

    // 한 시간에 한 번, 매시 CHECK_MINUTE 분 이후 첫 회차 뒤에. 막 뜬 수집기는 그 시각을
    // 기다리지 않고 첫 회차 뒤에 한 번 돌린다(코드를 올린 직후 서점과 맞는지 바로 본다).
    if (lastCheckHour !== hour && (lastCheckHour === -1 || new Date().getUTCMinutes() >= CHECK_MINUTE)) {
      lastCheckHour = hour;
      await notifier.afterRankCheck(runRankCheck());
    }

    scope = "realtime";

    const now = Date.now();
    let next = Math.floor(now / INTERVAL_MS) * INTERVAL_MS + OFFSET_MS;

    // 회차가 길어져 경계를 지났으면 그다음 경계로 — 폴링 시각이 :01 :06 :11 … 에서
    // 벗어나지 않는다.
    while (next <= now) {
      next += INTERVAL_MS;
    }

    if (next >= deadline) {
      break;
    }

    console.log(`    다음  ${kst(next).slice(11, 16)} KST`);
    await sleep(next - now);
  }

  logHourly("마감 전까지");
  console.log(`${stamp()} 수집기 마감 — 회차 ${round}번`);
  writeProblems();
  process.exit(args.once && failStreak > 0 ? 1 : 0);
}

main().catch((error) => {
  // 여기까지 왔으면 시작 자체가 실패한 것이다. 워크플로가 다시 띄운다.
  console.error(`${stamp()} 수집기가 시작하지 못했습니다:`, error);
  writeProblems();
  process.exit(1);
});
