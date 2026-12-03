"use strict";

// 슬랙 Incoming Webhook 으로 글 한 건을 보낸다.
//
//   node scripts/slack.js "보낼 글"          # 워크플로의 셸에서 한 줄 보낼 때
//
// 주소는 환경변수 SLACK_WEBHOOK_URL 에서만 읽는다. 이 리포는 공개라 주소를 코드나
// 로그에 남기면 누구나 그 채널에 글을 쓸 수 있다 — 그래서 오류를 찍을 때도 주소는
// 찍지 않는다.
//
// 어떤 경우에도 던지지 않는다. 알림을 못 보낸 것으로 수집이 멈추면 안 된다
// (collect.yml 제1 규칙). 결과는 { ok, skipped, error } 로 돌려준다.

const TIMEOUT_MS = 10 * 1000;

// 슬랙은 & < > 를 서식 문자로 읽는다. 서점이 돌려준 오류 문구에 HTML 이 섞여 오면
// 글이 깨지거나 엉뚱한 링크가 되므로, 밖에서 온 글은 이걸 거쳐 넣는다.
function escapeSlack(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

async function postSlack(text, options = {}) {
  const webhook = String(options.webhook ?? process.env.SLACK_WEBHOOK_URL ?? "").trim();

  if (!webhook) {
    return { ok: false, skipped: true, error: "SLACK_WEBHOOK_URL 없음" };
  }

  try {
    const response = await fetch(webhook, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: String(text || "") }),
      signal: AbortSignal.timeout(options.timeoutMs || TIMEOUT_MS)
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      return { ok: false, error: `슬랙 응답 HTTP ${response.status} ${body.slice(0, 80)}`.trim() };
    }

    return { ok: true };
  } catch (error) {
    // fetch 오류 문구에는 주소가 들어가지 않는다(이름만 온다: "fetch failed", "TimeoutError").
    return { ok: false, error: `슬랙 요청 실패 — ${error && error.name ? error.name : "오류"}` };
  }
}

module.exports = { postSlack, escapeSlack };

if (require.main === module) {
  const text = process.argv.slice(2).join(" ").trim();

  if (!text) {
    console.error("보낼 글이 없습니다. 예: node scripts/slack.js \"시험\"");
    process.exit(0);
  }

  postSlack(text).then((result) => {
    console.log(
      result.ok
        ? "슬랙으로 보냈다."
        : result.skipped
          ? "슬랙 알림 건너뜀 — SLACK_WEBHOOK_URL 이 없다."
          : `슬랙으로 보내지 못했다: ${result.error}`
    );
    // 못 보냈어도 0 이다. 이 명령을 부르는 쪽(수집 순환)을 멈추면 안 된다.
    process.exit(0);
  });
}
