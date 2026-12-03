"use strict";

// 수집기 밖에서 대시보드를 들여다보는 감시. 수집기가 죽어 있으면 수집기 안의 알림
// (scripts/notifier.js)도 같이 죽어 있으므로, 그때 슬랙에 알릴 것이 따로 있어야 한다.
//
//   node scripts/watchdog.js [--base <주소>] [--test]
//
// 보는 것은 두 가지뿐이다.
//   1) 화면이 열리는가           /api/dashboard/meta 가 답하는가
//   2) 수집이 돌고 있는가        거기 적힌 lastCheckedAt(수집기가 5분마다 남기는 기록)이
//                                 STALE_MINUTES 안인가
// 목록 하나하나의 오류는 수집기가 직접 알린다. 여기서 또 보면 같은 오류가 두 번 간다.
//
// 기억이 없다. 멈춰 있는 동안에는 뜰 때마다 다시 알린다 — GitHub 예약은 적어 둔 것보다
// 훨씬 드물게 뜨므로(collect.yml 머리말: 하루 96번 적으면 10번쯤) 그 정도가 "아직 안
// 고쳐졌다"는 재촉으로 알맞다. 다시 돌기 시작한 것은 수집기가 뜨면서 스스로 알린다.
//
// --test 는 지금 상태를 무조건 한 번 보낸다. 슬랙 주소를 넣은 뒤 연결을 확인할 때 쓴다.
//
// 종료 코드: 문제가 있는데 슬랙으로도 못 알렸을 때만 1 이다(실행이 빨개져 흔적이 남는다).
// 알렸으면 0 — 알린 것을 GitHub 실패 메일로 또 받을 필요는 없다.

const { postSlack, escapeSlack } = require("./slack.js");

const STALE_MINUTES = 25;
const ATTEMPTS = 3;
const RETRY_MS = 15 * 1000;
const TIMEOUT_MS = 20 * 1000;
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

function arg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : process.argv[index + 1];
}

const BASE = String(arg("--base", process.env.BASE_URL || process.env.DASHBOARD_BASE_URL || ""))
  .trim()
  .replace(/\/+$/, "");
const TEST = process.argv.includes("--test");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function kst(ms) {
  const d = new Date(ms + KST_OFFSET_MS);
  const two = (n) => String(n).padStart(2, "0");
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`;
}

function span(minutes) {
  if (minutes < 60) {
    return `${minutes}분`;
  }

  const rest = minutes % 60;
  return rest ? `${Math.floor(minutes / 60)}시간 ${rest}분` : `${Math.floor(minutes / 60)}시간`;
}

async function readMeta() {
  let last = "응답 없음";

  // 한 번 삐끗한 것으로 "화면이 죽었다"고 보내지 않는다.
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    try {
      const response = await fetch(`${BASE}/api/dashboard/meta`, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(TIMEOUT_MS)
      });

      if (response.ok) {
        const body = await response.json().catch(() => null);

        if (body && body.generatedAt) {
          return { ok: true, body };
        }

        last = "순위표 정보가 비어 있음";
      } else {
        last = `HTTP ${response.status}`;
      }
    } catch (error) {
      last =
        error && error.name === "TimeoutError"
          ? `${TIMEOUT_MS / 1000}초 안에 응답 없음`
          : (error && error.cause && error.cause.code) || (error && error.message) || "요청 실패";
    }

    if (attempt < ATTEMPTS) {
      await sleep(RETRY_MS);
    }
  }

  return { ok: false, error: last };
}

async function main() {
  if (!BASE) {
    console.error("볼 주소가 없습니다. --base 나 BASE_URL 을 주세요.");
    process.exit(1);
  }

  const now = Date.now();
  const meta = await readMeta();
  const collectUrl =
    process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY
      ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/workflows/collect.yml`
      : "";
  const links = [`<${BASE}|대시보드 열기>`, collectUrl ? `<${collectUrl}|순위 수집 실행 기록>` : ""]
    .filter(Boolean)
    .join(" · ");
  let problem = "";
  let status = "";

  if (!meta.ok) {
    problem =
      `🚨 *도서 순위 대시보드 화면이 열리지 않습니다* (${kst(now)})\n` +
      `• ${BASE} — ${escapeSlack(meta.error)}\n` +
      `• ${ATTEMPTS}번 물어봤는데 모두 같았습니다. 화면이 안 열리면 수집이 도는지도 여기서는 볼 수 없습니다.`;
  } else {
    const checked = Date.parse(meta.body.lastCheckedAt || "");
    const minutes = Number.isFinite(checked) ? Math.round((now - checked) / 60000) : null;

    status =
      minutes === null
        ? "수집 기록 시각을 읽지 못했습니다."
        : `마지막 수집 확인 ${kst(checked)} (${span(Math.max(0, minutes))} 전)`;

    if (minutes === null || minutes > STALE_MINUTES) {
      problem =
        `🚨 *순위 수집이 멈춰 있습니다* (${kst(now)})\n` +
        `• ${status} — 평소에는 5분마다 남습니다.\n` +
        "• 화면은 열리지만 순위가 그 시각에 멈춰 있습니다.\n" +
        "• GitHub Actions의 “순위 수집”에서 Run workflow를 누르면 다시 켜집니다. 그래도 안 되면 IT팀에 문의해 주세요.";
    }
  }

  console.log(problem ? problem.replace(/\*/g, "") : `정상 — ${status}`);

  if (!problem && !TEST) {
    return;
  }

  const text = problem
    ? `${problem}\n${links}`
    : `🔔 *슬랙 알림 시험* (${kst(now)})\n• 화면: 정상 응답\n• ${status}\n${links}`;
  const sent = await postSlack(text);

  console.log(
    sent.ok
      ? "슬랙으로 보냈다."
      : sent.skipped
        ? "슬랙 주소(SLACK_WEBHOOK_URL)가 없어 보내지 못했다."
        : `슬랙으로 보내지 못했다: ${sent.error}`
  );

  if (!sent.ok && (problem || TEST)) {
    process.exit(1);
  }
}

main().catch((error) => {
  console.error("감시 자체가 실패했습니다:", error);
  process.exit(1);
});
