"use strict";

const { AsyncLocalStorage } = require("node:async_hooks");
const crypto = require("node:crypto");
const http = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");
const { URL } = require("node:url");

// 환경변수 값에 BOM(U+FEFF)이나 앞뒤 공백·줄바꿈이 함께 따라오는 일이 있다. Windows에서
// UTF-8 BOM으로 저장된 파일에서 복사해 붙여넣으면 그렇게 된다. 눈으로는 값이 멀쩡해
// 보이는데 URL은 파싱이 깨지고, 키는 헤더에 넣는 순간
// "Cannot convert argument to a ByteString ... value of 65279" 으로 터진다.
// 실제로 이 배포가 그 상태였고, 값이 보이는 대로가 아니어서 원인 찾기가 오래 걸렸다.
const UTF8_BOM = String.fromCharCode(0xfeff);

function cleanEnvValue(value) {
  const text = String(value == null ? "" : value);

  return (text.startsWith(UTF8_BOM) ? text.slice(UTF8_BOM.length) : text).trim();
}

async function loadEnvFile() {
  try {
    const raw = await fs.readFile(path.join(__dirname, ".env"), "utf8");
    // BOM으로 저장된 .env는 첫 줄의 키 이름이 BOM으로 시작해 그 변수만 조용히 사라진다.
    const body = raw.startsWith(UTF8_BOM) ? raw.slice(UTF8_BOM.length) : raw;

    for (const line of body.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) {
        continue;
      }

      const index = trimmed.indexOf("=");
      if (index <= 0) {
        continue;
      }

      const key = trimmed.slice(0, index).trim();
      let value = trimmed.slice(index + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }

      if (process.env[key] === undefined) {
        process.env[key] = value;
      }
    }
  } catch (error) {
    // .env is optional until Supabase keys are configured.
  }
}

const HOST = process.env.HOST || "0.0.0.0";
const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, "public");
const SOURCE_CACHE_DIR = path.join(__dirname, ".cache", "rankings");
// Vercel 함수의 파일 시스템은 읽기 전용이고, 써진다 해도 호출마다 사라진다.
// 그 환경에서는 파일 캐시를 건너뛰고 Supabase만 쓴다.
const FILE_CACHE_ENABLED = !process.env.VERCEL;
const DASHBOARD_SNAPSHOT_ID = "latest";

// ── 누가 어느 서점을 모으는가 ─────────────────────────────────────────────
//
// 2026-11-06 Vercel 이 배포를 통째로 멈췄다. 무료 한도인 Active CPU 4시간을
// 수집이 6시간 25분 써서다. 그래서 Vercel 은 화면만 보여 주고 수집은 밖으로 뺐다.
//
// 그런데 밖(GitHub Actions 러너, 미국)에서 시험해 보니 교보 59/59·예스24 84/84 는
// 받아졌지만 알라딘은 91/91 이 403 이었다. 알라딘은 해외에서 오는 접속을
// CloudFront 에서 막는다 — 같은 주소가 한국에서는 원 서버(IIS)가 바로 답한다.
// 그래서 수집이 둘로 나뉜다.
//
//   GitHub Actions  교보·예스24 를 모으고, 화면이 읽는 스냅샷을 만든다.
//   Vercel(서울)     화면 요청으로는 서점에 가지 않는다. Actions 가 회차마다 인증을 붙여
//                   /api/collect-rows 를 부를 때만 알라딘과 상상스퀘어 신간 목록(알라딘
//                   검색을 쓴다)을 받아 목록 행으로 남긴다. 스냅샷은 쓰지 않는다.
//
// 처음(11-06 오전)에는 알라딘을 PC 로컬 서버가 맡았는데, 그러면 PC 를 끄는 순간
// 알라딘만 멈춘다. 재 보니 알라딘만 받는 데 드는 CPU 는 한 달 1~2시간이라
// (평소 확인 0.03초, 순위가 바뀐 회차 0.9초, 6시간마다 전수 5.5초 — 알라딘 실시간은
// 한 시간에 한 번쯤 바뀐다) 무료 한도 안에서 Vercel 에 맡길 수 있다. PC 로컬 서버는
// 이제 COLLECT_STORES=none 으로 보기만 한다.
// "Vercel(서울)"은 2026-12-21 에야 사실이 됐다. 그 전 함수는 기본 지역인 미국(iad1)에서
// 돌았고, 그날 11:06 부터 알라딘이 그 함수의 접속 주소만 403 으로 막았다(같은 iad1 의 새 함수,
// 서울 함수, 이 PC 는 모두 200). 그래서 vercel.json 의 regions 로 함수를 서울(icn1)에 고정했다.
// 2026-12-03 부터는 회차마다 알라딘 일간·주간의 첫 쪽도 보고 상상스퀘어 책이 있는 목록을
// 돌아가며 다시 받는다(followStores). 한 쪽을 읽어 순위로 바꾸는 CPU 는 2.3ms 라, 하루
// 1,500쪽쯤 늘어도 한 달 몇 분이다.
//
// 스냅샷을 쓰는 곳은 하나여야 한다. 둘이 쓰면 순위 이력이 몇 분 간격으로 두 번
// 남아 ▲▼ 의 비교 기준이 "방금"으로 당겨진다. 맡지 않은 서점의 값은 그 서점을
// 맡은 쪽이 남긴 행을 읽어서 쓴다.
//
// 둘 다 환경변수로 정한다. .env 는 서버가 뜬 뒤에 읽히므로 상수로 굳히지 않고
// 그때그때 읽는다.
//   COLLECT_STORES   이 프로세스가 서점에서 직접 받아 오는 서점(쉼표로 구분).
//                    비우면 전부 — 단 Vercel 에서는 비우면 없음. "none" 은 없음.
//   SNAPSHOT_WRITER  0 이면 스냅샷을 쓰지 않는다. 비우면 Vercel 만 0.
const ON_VERCEL = Boolean(process.env.VERCEL);

// 상상스퀘어 신간 목록은 알라딘 검색에서 온다. 알라딘을 맡은 쪽이 같이 맡는다.
const CATALOG_STORE_ID = "aladin";

// 요청 하나 동안만 역할을 바꿔 끼운다. Vercel 은 평소 읽기만 하지만, GitHub Actions 가
// 인증을 붙여 /api/collect-rows 를 부르는 동안에는 알라딘을 받아 목록 행으로 남긴다
// (Vercel 은 서울에 있어 알라딘이 막지 않는다). 그래서 PC 가 꺼져 있어도 알라딘이 돈다.
//
// 환경변수를 바꾸지 않고 이렇게 하는 이유: Vercel 은 한 인스턴스가 요청 여러 개를
// 동시에 처리한다. 프로세스 전체의 역할을 바꾸면 그 사이에 들어온 화면 요청까지
// 알라딘을 맡은 것처럼 굴어 서점에 간다. AsyncLocalStorage 는 이 요청의 흐름에만 붙는다.
const collectScope = new AsyncLocalStorage();

function collectStoreIds() {
  const scoped = collectScope.getStore();

  if (scoped) {
    return scoped.stores;
  }

  const raw = cleanEnvValue(process.env.COLLECT_STORES).toLowerCase();

  if (!raw) {
    // null 은 "전부"다.
    return ON_VERCEL ? new Set() : null;
  }

  if (raw === "none") {
    return new Set();
  }

  return new Set(
    raw
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean)
  );
}

function ownsStore(storeId) {
  const owned = collectStoreIds();
  return owned === null || owned.has(storeId);
}

function ownsAnyStore() {
  const owned = collectStoreIds();
  return owned === null || owned.size > 0;
}

function isSnapshotWriter() {
  const scoped = collectScope.getStore();

  if (scoped) {
    return scoped.writer === true;
  }

  const raw = cleanEnvValue(process.env.SNAPSHOT_WRITER).toLowerCase();

  if (!raw) {
    return !ON_VERCEL;
  }

  return !["0", "false", "no", "off"].includes(raw);
}

function describeCollectRole() {
  const owned = collectStoreIds();
  const stores = owned === null ? "전부" : owned.size ? [...owned].join(",") : "없음";

  const writer = isSnapshotWriter() ? (isDryRun() ? "만들되 저장 안 함(dry-run)" : "씀") : "안 씀";

  return `서점=${stores} 스냅샷=${writer}`;
}

// 화면에 "얼마나 자주 가져오는지"로 적히는 값이자, 실제 수집 주기다.
// GitHub Actions 수집기(scripts/collector.js)와 PC 의 알라딘 수집이 모두 이 값을
// 읽어 시계의 경계에 맞춰 돈다. 아래 REALTIME_REFRESH_MS 는 캐시가 언제
// 낡는지를 정하는 값일 뿐이다 — 예전에는 배지가 그 값을 수집 주기인 양
// "실시간 60분"이라고 적었다.
//
// 1분이다(2026-12-03 까지는 5분). 서점은 순위를 바꿔도 알려 주지 않으므로 "바뀐 즉시"는
// 곧 "얼마나 자주 들여다보느냐"다. 조용한 회차는 서점마다 요청 서너 건(종합 실시간 1,
// 종합 일간·주간·월간 2~4)이고, 순위가 그대로면 행도 다시 쓰지 않는다(loadSource 의
// lazyWrite). 이 값을 더 줄이거나 회차에 하는 일을 늘릴 때는 서점 한 곳에 1분에 몇 건이
// 가는지부터 센다 — EKS 수집기는 admin 배치와 같은 IP 로 나간다(scripts/collector.js).
const COLLECT_INTERVAL_MINUTES = 1;

// 서점 실시간은 약 1시간, 일·주간은 더 느리게 바뀌므로 캐시 수명을 맞춤.
// 수집 트리거는 이 값과 무관하게 loadSource(force) 로 강제 갱신한다.
const REALTIME_REFRESH_MS = 60 * 60 * 1000;
const STANDARD_REFRESH_MS = 6 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 15_000;
// 지난 날짜의 순위는 다시 바뀌지 않으므로 한 번 받으면 오래 들고 있는다.
// 오늘·이번 달은 아직 집계가 끝나지 않았으니 STANDARD_REFRESH_MS를 쓴다.
const HISTORY_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const HOUR_MS = 60 * 60 * 1000;

// 화면에 적는 "다음 갱신 예정". 캐시 수명과는 다른 값이라 따로 센다.
//
// 예전에는 이 자리에 "지금부터 60분"을 적었다. 그러면 10:28 에 한 번 가져온 뒤로
// 11:28, 12:28 … 이 되어 :28 에 눌러앉는데, 서점은 매시 정각에 기준을 갈아 끼우므로
// 화면이 서점과 어긋나 보였다. 실시간은 다음 정각이 맞다.
//
// 캐시 수명에까지 이 값을 쓰면 안 된다. 정각이 지나는 순간 세 서점의 실시간 목록이
// 한꺼번에 만료되고, 스냅샷을 다시 만들 때 순위가 바뀌지 않은 서점까지 다시 긁어
// 수집 시각이 지금으로 당겨진다 — 그러면 "이 값이 언제 바뀐 것인지"를 잃는다.
// 실제 갱신은 서점별로 순위가 바뀐 것을 확인했을 때만 한다(probeRealtimeSources).
function nextRefreshFor(definition, nowMs) {
  if (!definition.realtime) {
    return nowMs + definition.ttlMs;
  }

  return Math.floor(nowMs / HOUR_MS) * HOUR_MS + HOUR_MS;
}

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36";
const ACCEPT_LANGUAGE = "ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7";
const KYOBO_API_KEY =
  "eyJhbGciOiJkaXIiLCJlbmMiOiJBMjU2R0NNIn0..x7JMnrhPjxKEljN6." +
  "_uV_zR5yMFoizFJ-exMkbYdExhGnI9L-C6mJOkHGw_XH2cq-vTBomkyhSFPhzL1e_" +
  "KDxiKL12lmOLwTW76XGFYk21Rv9Wwg0KHzk1v0pk2k_N6GBrrlkIxhB01ASoKU42w" +
  "Fghx0O.LovE487VgIlkk_1NZcEp_w";
const STANDARD_LIMIT = 20;
const RANK_LIMIT = 100;
const HOST_CONCURRENCY = 4;
// 예스24는 한 페이지에 24권, 알라딘은 50권만 내려준다.
const YES24_PAGE_SIZE = 24;
const YES24_PAGES_FOR_100 = 5;
const ALADIN_PAGES_FOR_100 = 2;

// 서점이 목록을 끝까지 내주지 않았을 때(joinYes24Pages, findHoldReason) 직전에
// 온전히 받은 목록을 붙들고 있는 시간과, 그동안 다시 받아 보는 간격.
//
// 간격: 붙든 목록은 스냅샷을 다시 만들 때마다 새로 받으려 든다. 예스24 일간은 목록이
// 28개 × 5쪽이라, 간격이 없으면 서점이 순위를 올리는 두어 시간 동안 회차마다 140쪽을
// 두드린다.
// 한도: 서점이 정말로 그만큼만 내주게 바뀐 것이라면 언제까지나 옛 목록을 보여 줄 수는
// 없다. 전수 수집 두 번(12시간)이 지나도 그대로면 받은 대로 싣는다.
//
// 받다가 실패한 목록도 같은 간격 뒤에 다시 받는다(loadSource 의 catch).
const INCOMPLETE_RETRY_MS = 20 * 60 * 1000;
const INCOMPLETE_HOLD_LIMIT_MS = 12 * 60 * 60 * 1000;
// 끊긴 흔적이 없어도 "절반 아래로 줄었다"만으로 붙드는 조건(findHoldReason)을 적용할
// 최소 권수. 열 권 남짓한 작은 분야 목록은 하루 사이에 정말로 절반이 되기도 한다.
const SHRINK_MIN_ITEMS = 20;
const PERIOD_LABELS = {
  realtime: "실시간",
  daily: "일간",
  weekly: "주간",
  monthly: "월간"
};
// 서점이 순위를 실제로 어떤 기준으로 집계하는지. 우리 수집 주기와 다른 값이며,
// 이걸 보여 주지 않으면 "최근 업데이트 12:29"가 순위가 12:29 기준이라는 뜻으로
// 읽힌다. 교보는 API 스탬프(실시간 12:00 정각, 일간 전일, 주간 수~화, 월간 전월)로,
// 예스24는 페이지 문구로 확인했다. 알라딘은 어느 페이지에도 기준을 적지 않는다.
const STORE_CADENCE = {
  kyobo: {
    realtime: "매시 정각 기준",
    daily: "전일 판매 집계",
    weekly: "수~화 1주 집계",
    monthly: "전월 집계"
  },
  yes24: {
    realtime: "1시간 단위 업데이트",
    daily: "전일 판매 집계",
    // 과거 주를 조회할 수 있는 주별 목록으로 옮겼다. 종합 목록의 "최근 7일을 매일
    // 재집계"가 아니라 월~일로 끊은 고정 주다 — 표시도 그에 맞춰 바꿨다.
    weekly: "월~일 1주 집계"
  },
  // 알라딘은 어느 페이지에도 집계 기준을 적지 않아 관측으로 확인했다.
  // 두 번의 정시 경계(12시, 14시)에서 상위 20위 지문이 바뀌었고, 그 사이
  // 13~18분 구간은 완전히 고정이었다. 서점이 공표한 값이 아니라 관측값이므로
  // 화면에도 "관측"이라고 밝힌다.
  aladin: {
    realtime: "시간 단위로 관측됨"
  }
};

function getStoreCadence(storeId, period, realtime) {
  const table = STORE_CADENCE[storeId];

  if (!table) {
    return "";
  }

  return table[period || (realtime ? "realtime" : "")] || "";
}

const YES24_PERIOD_PATHS = {
  realtime: "realtimebestseller",
  daily: "daybestseller",
  // 주별 목록만 과거 주를 조회할 수 있다(saleYear·weekNo). 종합 베스트셀러
  // 경로(bestseller)는 날짜 파라미터를 받지 않는다.
  weekly: "weekbestseller"
};
const ALADIN_PERIOD_TYPES = {
  realtime: "NowBest",
  daily: "DailyBest",
  weekly: "Bestseller"
};
const WATCH_PUBLISHER_NAME = "상상스퀘어";
const WATCH_PUBLISHER_KEY = normalizePublisherKey(WATCH_PUBLISHER_NAME);
// 알라딘 출판사 검색으로 신간 목록을 받아 순위권 밖 도서까지 추적한다.
// 아래 목록은 수집과 저장된 캐시가 모두 실패했을 때만 쓰는 최소 목록이다.
const FOCUS_BOOK_TITLES = [
  "인생을 위한 최소한의 생각",
  "AI, 신의 탄생 인간의 종말",
  "스페이스X 일론 머스크"
];
const FOCUS_CATALOG_ID = "publisher-catalog";

// 첫 화면 맨 앞에 고정할 도서. 적은 순서가 화면 순서다. 여기 없는 책은 그
// 아래에서 출간 최신순으로 선다.
//
// 제목은 서점마다 부제·판형이 붙어 조금씩 다르므로(예: "문해내공" vs
// "문해내공(양장)") 정확히 같은지 대신 "앞에서부터 일치하는지"로 본다.
// 카탈로그가 준 제목이 기준이다.
// 제목은 카탈로그 표기를 그대로 적는다. normalizeTitleKey 는 공백만 지우고
// 문장부호는 남기므로, "AI, 신의 탄생"의 쉼표를 빠뜨리면 앞부분 일치가 깨져
// 그 책만 조용히 고정되지 않는다.
const FOCUS_PINNED_TITLES = [
  "기억 잘하는 뇌",
  // "듀얼 브레인 2.0"으로 적어야 한다. 앞부분 일치라서 "듀얼 브레인"만 적으면
  // 2025년 원작 "듀얼 브레인"까지 같이 고정된다.
  "듀얼 브레인 2.0",
  "아멘 이펙트",
  "너에게 최고의 고등학교를 줄게",
  "부자의 5가지 철학",
  "읽는 인간",
  "인생을 위한 최소한의 생각",
  "가브리엘의 왕초보 영어회화",
  "문해내공",
  "옥스브리지의 철학 수업",
  "AI, 신의 탄생 인간의 종말"
];

const FOCUS_PINNED_KEYS = FOCUS_PINNED_TITLES.map((title) =>
  normalizeTitleKey(title)
);

// 고정 목록에서 몇 번째인지. 없으면 고정 도서 전체보다 뒤로 보낸다.
function focusPinRank(title) {
  const key = normalizeTitleKey(title);
  const index = FOCUS_PINNED_KEYS.findIndex(
    (pinned) => key === pinned || key.startsWith(pinned)
  );

  return index === -1 ? FOCUS_PINNED_KEYS.length : index;
}
// 첫 화면에 세울 도서의 출간일 하한. 이 날짜 이후에 나온 책은 순위에 들었든
// 안 들었든 전부 카드로 세운다.
//
// 예전에는 "최신 몇 종"(20종)으로 잘랐다. 그러면 출판사가 책을 내는 속도에
// 따라 화면이 덮는 기간이 멋대로 바뀐다 — 실제로 2026년 신간이 33종 쌓이자
// 2025년 책이 통째로 밀려났다. 기간으로 자르면 그 경계가 흔들리지 않는다.
const FOCUS_CATALOG_SINCE = "2025-01";

// 알라딘 출판사 검색은 한 쪽에 50종까지 준다. 상상스퀘어는 지금 135종이고
// 2025-01 이후만 75종이라 두 쪽으로는 모자란다.
const FOCUS_CATALOG_PAGE_SIZE = 50;
const FOCUS_CATALOG_PAGES = 3;

// 안전장치. 하한을 옛 연도로 내리거나 출판사가 갑자기 수백 종을 올려도,
// 한 권당 보강 요청이 2건(알라딘 상세 + 교보 검색)이라 그만큼 곱해진다.
const FOCUS_CATALOG_LIMIT = 120;
const FOCUS_CATALOG_TTL_MS = 6 * 60 * 60 * 1000;
const FOCUS_CATALOG_RETRY_MS = 10 * 60 * 1000;

// 일간·주간은 분야 코드로 직접 조회하지만, 교보문고는 분야별 실시간을 제공하지
// 않아 실시간만 전체 TOP 100을 분류 코드 앞 두 자리로 나눠서 만든다.
// 교보 베스트셀러 페이지(국내도서)의 분야 선택기를 그대로 옮긴 것이다. 27개.
// 코드는 /bestseller/online/{period}/domestic/{code} 경로에 들어가는 값이고,
// 화면의 분야를 하나씩 눌러 URL에서 읽어 확인했다. 이름도 그 페이지 표기 그대로다.
// 서점이 분야를 바꾸면 여기도 바뀌어야 한다 — 확인은 그 페이지에서 한다.
const KYOBO_CATEGORIES = [
  { name: "소설", code: "01" },
  { name: "시/에세이", code: "03" },
  { name: "인문", code: "05" },
  { name: "가정/육아", code: "07" },
  { name: "요리", code: "08" },
  { name: "건강", code: "09" },
  { name: "취미/실용/스포츠", code: "11" },
  { name: "경제/경영", code: "13" },
  { name: "자기계발", code: "15" },
  { name: "정치/사회", code: "17" },
  { name: "역사/문화", code: "19" },
  { name: "종교", code: "21" },
  { name: "예술/대중문화", code: "23" },
  { name: "중/고등참고서", code: "25" },
  { name: "기술/공학", code: "26" },
  { name: "외국어", code: "27" },
  { name: "과학", code: "29" },
  { name: "취업/수험서", code: "31" },
  { name: "여행", code: "32" },
  { name: "컴퓨터/IT", code: "33" },
  { name: "잡지", code: "35" },
  { name: "청소년", code: "38" },
  { name: "초등참고서", code: "39" },
  { name: "유아(0~7세)", code: "41" },
  { name: "어린이(초등)", code: "42" },
  { name: "만화", code: "47" },
  { name: "한국소개도서", code: "53" }
];
const KYOBO_CATEGORY_NOTE =
  "교보문고는 분야별 실시간 순위를 제공하지 않습니다. 전체 실시간 TOP 100에 든 책을 분야로 나눈 목록이며, 순위는 종합 순위 기준입니다.";
// 교보 실시간 API 응답 하나를 종합 목록과 분야 목록 서른 개가 나눠 쓰려고 잠깐 들고 있는다.
// 수집 주기(1분)보다 짧아야 한다 — 60초로 두면 다음 회차가 지난 회차의 응답을 그대로 받아,
// 서점이 바꾼 것을 한 회차 건너 알아챈다.
const KYOBO_REALTIME_SNAPSHOT_TTL_MS = 20 * 1000;

// 예스24 국내도서 분야 27개. categoryNumber는 베스트셀러 페이지의
// Product/Category/Display/001001XXX 링크에서 읽었고, 이름도 그 표기 그대로다
// (예: "경제 경영" — 붙여 쓰지 않는다).
const YES24_CATEGORIES = [
  { name: "가정 살림", categoryNumber: "001001001" },
  { name: "자연과학", categoryNumber: "001001002" },
  { name: "IT 모바일", categoryNumber: "001001003" },
  { name: "국어 외국어 사전", categoryNumber: "001001004" },
  { name: "청소년", categoryNumber: "001001005" },
  { name: "예술", categoryNumber: "001001007" },
  { name: "만화", categoryNumber: "001001008" },
  { name: "여행", categoryNumber: "001001009" },
  { name: "역사", categoryNumber: "001001010" },
  { name: "건강 취미", categoryNumber: "001001011" },
  { name: "대학교재", categoryNumber: "001001014" },
  { name: "수험서 자격증", categoryNumber: "001001015" },
  { name: "어린이", categoryNumber: "001001016" },
  { name: "인문", categoryNumber: "001001019" },
  { name: "인물", categoryNumber: "001001020" },
  { name: "종교", categoryNumber: "001001021" },
  { name: "사회 정치", categoryNumber: "001001022" },
  { name: "전집", categoryNumber: "001001023" },
  { name: "잡지", categoryNumber: "001001024" },
  { name: "경제 경영", categoryNumber: "001001025" },
  { name: "자기계발", categoryNumber: "001001026" },
  { name: "유아", categoryNumber: "001001027" },
  { name: "초등참고서", categoryNumber: "001001044" },
  { name: "소설/시/희곡", categoryNumber: "001001046" },
  { name: "에세이", categoryNumber: "001001047" },
  { name: "중등참고서", categoryNumber: "001001049" },
  { name: "고등참고서", categoryNumber: "001001050" }
];

// 알라딘 베스트셀러 페이지의 분야 30개. CID는 그 페이지의 wbest.aspx 링크에서
// 읽었다. "종합"(CID=0)은 이미 종합 목록으로 따로 수집하므로 넣지 않는다.
const ALADIN_CATEGORIES = [
  { name: "건강/취미", cid: "55890" },
  { name: "경제경영", cid: "170" },
  { name: "고전", cid: "2105" },
  { name: "과학", cid: "987" },
  { name: "달력/기타", cid: "4395" },
  { name: "대학교재/전문서적", cid: "8257" },
  { name: "만화/라이트노벨", cid: "2551" },
  { name: "사회과학", cid: "798" },
  { name: "소설/시/희곡", cid: "1" },
  { name: "수험서/자격증", cid: "1383" },
  { name: "어린이", cid: "1108" },
  { name: "에세이", cid: "55889" },
  { name: "여행", cid: "1196" },
  { name: "역사", cid: "74" },
  { name: "예술/대중문화", cid: "517" },
  { name: "외국어", cid: "1322" },
  { name: "요리/살림", cid: "1230" },
  { name: "유아", cid: "13789" },
  { name: "인문학", cid: "656" },
  { name: "자기계발", cid: "336" },
  { name: "잡지", cid: "2913" },
  { name: "장르소설", cid: "112011" },
  { name: "전집/중고전집", cid: "17195" },
  { name: "종교/역학", cid: "1237" },
  { name: "좋은부모", cid: "2030" },
  { name: "청소년", cid: "1137" },
  { name: "컴퓨터/모바일", cid: "351" },
  { name: "초등학교참고서", cid: "50246" },
  { name: "중학교참고서", cid: "76000" },
  { name: "고등학교참고서", cid: "76001" }
];

const cache = new Map();

const STORES = [
  {
    id: "kyobo",
    name: "교보문고",
    accent: "#2d8b57",
    softAccent: "rgba(45, 139, 87, 0.12)"
  },
  {
    id: "yes24",
    name: "예스24",
    accent: "#2156c9",
    softAccent: "rgba(33, 86, 201, 0.12)"
  },
  {
    id: "aladin",
    name: "알라딘",
    accent: "#a33c3c",
    softAccent: "rgba(163, 60, 60, 0.12)"
  }
];

// 서점끼리 같은 분야를 짝지은 표. 실시간·일간·주간처럼 세 서점을 나란히 보려면
// "이 분야"가 세 서점에서 각각 무엇인지 알아야 하는데, 서점마다 이름도 쪼갠
// 방식도 다르다 — 교보 "시/에세이"는 예스24·알라딘에서 "에세이"이고, 교보
// "중/고등참고서" 하나가 다른 두 서점에서는 중등·고등으로 갈린다(그래서 교보 25는
// 두 묶음에 함께 쓴다).
//
// 한 서점에만 있는 분야도 버리지 않는다. 빈 칸으로 두면 그 서점 자리만 비고
// 나머지는 그대로 보인다 — 알라딘 장르소설, 교보 한국소개도서가 그런 경우다.
const CATEGORY_GROUPS = [
  { key: "novel", label: "소설", kyobo: "01", yes24: "001001046", aladin: "1" },
  { key: "essay", label: "시·에세이", kyobo: "03", yes24: "001001047", aladin: "55889" },
  { key: "humanities", label: "인문", kyobo: "05", yes24: "001001019", aladin: "656" },
  { key: "economy", label: "경제·경영", kyobo: "13", yes24: "001001025", aladin: "170" },
  { key: "self", label: "자기계발", kyobo: "15", yes24: "001001026", aladin: "336" },
  { key: "society", label: "정치·사회", kyobo: "17", yes24: "001001022", aladin: "798" },
  { key: "history", label: "역사", kyobo: "19", yes24: "001001010", aladin: "74" },
  { key: "religion", label: "종교", kyobo: "21", yes24: "001001021", aladin: "1237" },
  { key: "art", label: "예술·대중문화", kyobo: "23", yes24: "001001007", aladin: "517" },
  { key: "science", label: "과학", kyobo: "29", yes24: "001001002", aladin: "987" },
  { key: "language", label: "외국어", kyobo: "27", yes24: "001001004", aladin: "1322" },
  { key: "it", label: "컴퓨터·IT", kyobo: "33", yes24: "001001003", aladin: "351" },
  { key: "travel", label: "여행", kyobo: "32", yes24: "001001009", aladin: "1196" },
  { key: "health", label: "건강·취미", kyobo: "09", yes24: "001001011", aladin: "55890" },
  { key: "home", label: "가정·육아", kyobo: "07", yes24: "001001001", aladin: "2030" },
  { key: "cooking", label: "요리", kyobo: "08", yes24: "", aladin: "1230" },
  { key: "magazine", label: "잡지", kyobo: "35", yes24: "001001024", aladin: "2913" },
  { key: "teen", label: "청소년", kyobo: "38", yes24: "001001005", aladin: "1137" },
  { key: "kids", label: "어린이", kyobo: "42", yes24: "001001016", aladin: "1108" },
  { key: "baby", label: "유아", kyobo: "41", yes24: "001001027", aladin: "13789" },
  { key: "comic", label: "만화", kyobo: "47", yes24: "001001008", aladin: "2551" },
  { key: "exam", label: "수험서·자격증", kyobo: "31", yes24: "001001015", aladin: "1383" },
  { key: "college", label: "대학교재", kyobo: "", yes24: "001001014", aladin: "8257" },
  { key: "elementary", label: "초등참고서", kyobo: "39", yes24: "001001044", aladin: "50246" },
  { key: "middle", label: "중등참고서", kyobo: "25", yes24: "001001049", aladin: "76000" },
  { key: "high", label: "고등참고서", kyobo: "25", yes24: "001001050", aladin: "76001" },
  { key: "sports", label: "취미·실용·스포츠", kyobo: "11", yes24: "", aladin: "" },
  { key: "tech", label: "기술·공학", kyobo: "26", yes24: "", aladin: "" },
  { key: "korea", label: "한국소개도서", kyobo: "53", yes24: "", aladin: "" },
  { key: "people", label: "인물", kyobo: "", yes24: "001001020", aladin: "" },
  { key: "collection", label: "전집", kyobo: "", yes24: "001001023", aladin: "17195" },
  { key: "genre", label: "장르소설", kyobo: "", yes24: "", aladin: "112011" },
  { key: "classic", label: "고전", kyobo: "", yes24: "", aladin: "2105" },
  { key: "etc", label: "달력·기타", kyobo: "", yes24: "", aladin: "4395" }
];

// 서점 분야 코드 → 묶음 키. 한 코드가 두 묶음에 쓰일 수 있어(교보 25) 배열로 둔다.
const CATEGORY_GROUP_BY_CODE = CATEGORY_GROUPS.reduce((map, group) => {
  for (const storeId of ["kyobo", "yes24", "aladin"]) {
    const code = group[storeId];

    if (!code) {
      continue;
    }

    const mapKey = `${storeId}:${code}`;
    map[mapKey] = map[mapKey] || [];
    map[mapKey].push(group.key);
  }

  return map;
}, {});

function categoryGroupKeys(storeId, code) {
  return CATEGORY_GROUP_BY_CODE[`${storeId}:${code}`] || [];
}

function makeCategorySource(options) {
  const { storeId, period, categoryName, id, sourceUrl, load } = options;
  const realtime = period === "realtime";

  return {
    id,
    storeId,
    name: `${categoryName} ${PERIOD_LABELS[period]}`,
    typeLabel: PERIOD_LABELS[period],
    categoryName,
    period,
    group: "category",
    groupKeys: categoryGroupKeys(storeId, options.categoryCode || ""),
    realtime,
    ttlMs: realtime ? REALTIME_REFRESH_MS : STANDARD_REFRESH_MS,
    paginate: options.paginate !== false,
    derived: options.derived === true,
    note: options.note || "",
    sourceUrl,
    load
  };
}

const KYOBO_CATEGORY_SOURCES = KYOBO_CATEGORIES.flatMap((category) => [
  makeCategorySource({
    storeId: "kyobo",
    period: "realtime",
    categoryName: category.name,
    categoryCode: category.code,
    id: `kyobo-realtime-${category.code}`,
    sourceUrl: "https://store.kyobobook.co.kr/bestseller/realtime",
    paginate: false,
    derived: true,
    note: KYOBO_CATEGORY_NOTE,
    load: () => fetchKyoboRealtimeList(category.code)
  }),
  makeCategorySource({
    storeId: "kyobo",
    period: "daily",
    categoryName: category.name,
    categoryCode: category.code,
    id: `kyobo-daily-${category.code}`,
    sourceUrl: `https://store.kyobobook.co.kr/bestseller/online/daily/domestic/${category.code}`,
    load: () => fetchKyoboCategoryList("001", category.code)
  }),
  makeCategorySource({
    storeId: "kyobo",
    period: "weekly",
    categoryName: category.name,
    categoryCode: category.code,
    id: `kyobo-weekly-${category.code}`,
    sourceUrl: `https://store.kyobobook.co.kr/bestseller/online/weekly/domestic/${category.code}`,
    load: () => fetchKyoboCategoryList("002", category.code)
  })
]);

const YES24_CATEGORY_SOURCES = YES24_CATEGORIES.flatMap((category) =>
  ["realtime", "daily", "weekly"].map((period) => {
    const sourceUrl = makeYes24Url(period, category.categoryNumber);

    return makeCategorySource({
      storeId: "yes24",
      period,
      categoryName: category.name,
      categoryCode: category.categoryNumber,
      id: `yes24-${period}-${category.categoryNumber}`,
      sourceUrl,
      load: () =>
        fetchYes24List(sourceUrl, {
          limit: RANK_LIMIT,
          // 실시간 페이지만 한 번에 100권을 내려준다.
          pages: period === "realtime" ? 1 : YES24_PAGES_FOR_100,
          // 분야 실시간은 새벽에 정말로 빈다(isYes24NoProducts).
          allowEmpty: period === "realtime"
        })
    });
  })
);

// 알라딘이 실제로 내주지 않는 분야×기간 조합. 없는 조합을 계속 부르면 수집이
// 매번 오류 2건으로 끝나고, 그러면 진짜 고장과 구분이 안 된다. 직접 확인했다 —
// 장르소설 실시간과 전집/중고전집 일간은 목록 자체가 없고(잡히는 항목 1개는 광고),
// 같은 분야의 주간은 74권으로 멀쩡하다. 서점이 다시 열면 여기서 지우면 된다.
const ALADIN_MISSING_CATEGORY_PERIODS = new Set(["realtime:112011", "daily:17195"]);

const ALADIN_CATEGORY_SOURCES = ALADIN_CATEGORIES.flatMap((category) =>
  ["realtime", "daily", "weekly"]
    .filter(
      (period) => !ALADIN_MISSING_CATEGORY_PERIODS.has(`${period}:${category.cid}`)
    )
    .map((period) => {
    const sourceUrl = makeAladinUrl(period, category.cid);

    return makeCategorySource({
      storeId: "aladin",
      period,
      categoryName: category.name,
      categoryCode: category.cid,
      id: `aladin-${period}-${category.cid}`,
      sourceUrl,
      load: () =>
        fetchAladinList(sourceUrl, {
          limit: RANK_LIMIT,
          // 알라딘 분야 실시간(NowBest)은 30권이 끝이다. 수집해 보니 30개 분야
          // 전부 최대 30권이었다 — 둘째 쪽은 빈 응답인데, 분야가 30개라
          // 그 헛걸음이 그대로 수집 시간이 된다.
          pages: period === "realtime" ? 1 : ALADIN_PAGES_FOR_100
        })
    });
  })
);

const SOURCES = [
  {
    id: "kyobo-total-weekly",
    storeId: "kyobo",
    name: "종합 주간 베스트",
    typeLabel: "주간",
    period: "weekly",
    group: "standard",
    // 교보만 같은 기간에 종합 목록이 둘이다(이것과 "온라인 베스트 주간").
    // 카드의 "주간종합순위" 칸은 둘 중 하나만 보여줄 수 있는데, 예전에는
    // 순위가 더 좋은 쪽을 말없이 골랐다 — 33위(종합)와 38위(온라인) 중 33위만
    // 나오니, 온라인 주간을 열어 본 사람에게는 틀린 숫자였다. 줄 이름이
    // "종합"이므로 종합 쪽이 그 자리의 주인이다.
    primary: true,
    realtime: false,
    ttlMs: STANDARD_REFRESH_MS,
    sourceUrl: "https://store.kyobobook.co.kr/bestseller/total/weekly",
    load: () =>
      fetchKyoboList("total", {
        page: 1,
        per: RANK_LIMIT,
        period: "002",
        bsslBksClstCode: "A"
      })
  },
  {
    id: "kyobo-online-daily",
    storeId: "kyobo",
    name: "온라인 베스트 일간",
    typeLabel: "일간",
    period: "daily",
    group: "standard",
    realtime: false,
    ttlMs: STANDARD_REFRESH_MS,
    sourceUrl: "https://store.kyobobook.co.kr/bestseller/online/daily",
    load: () =>
      fetchKyoboList("online", {
        page: 1,
        per: RANK_LIMIT,
        period: "001",
        dsplDvsnCode: "001",
        dsplTrgtDvsnCode: "002",
        saleCmdtDsplDvsnCode: "TOT"
      })
  },
  {
    id: "kyobo-online-weekly",
    storeId: "kyobo",
    name: "온라인 베스트 주간",
    typeLabel: "주간",
    period: "weekly",
    group: "standard",
    realtime: false,
    ttlMs: STANDARD_REFRESH_MS,
    sourceUrl: "https://store.kyobobook.co.kr/bestseller/online/weekly",
    load: () =>
      fetchKyoboList("online", {
        page: 1,
        per: RANK_LIMIT,
        period: "002",
        dsplDvsnCode: "001",
        dsplTrgtDvsnCode: "002",
        saleCmdtDsplDvsnCode: "TOT"
      })
  },
  {
    id: "kyobo-online-monthly",
    storeId: "kyobo",
    name: "온라인 베스트 월간",
    typeLabel: "월간",
    period: "monthly",
    group: "standard",
    realtime: false,
    ttlMs: STANDARD_REFRESH_MS,
    sourceUrl: "https://store.kyobobook.co.kr/bestseller/online/monthly",
    load: () =>
      fetchKyoboList("online", {
        page: 1,
        per: RANK_LIMIT,
        period: "003",
        dsplDvsnCode: "001",
        dsplTrgtDvsnCode: "002",
        saleCmdtDsplDvsnCode: "TOT"
      })
  },
  {
    id: "kyobo-realtime",
    storeId: "kyobo",
    name: "실시간 베스트 TOP 100",
    typeLabel: "TOP 100",
    group: "overall-realtime",
    realtime: true,
    ttlMs: REALTIME_REFRESH_MS,
    sourceUrl: "https://store.kyobobook.co.kr/bestseller/realtime",
    load: () => fetchKyoboRealtimeList()
  },
  ...KYOBO_CATEGORY_SOURCES,
  {
    id: "yes24-realtime",
    storeId: "yes24",
    name: "실시간 베스트 TOP 100",
    typeLabel: "TOP 100",
    group: "overall-realtime",
    realtime: true,
    ttlMs: REALTIME_REFRESH_MS,
    sourceUrl: makeYes24Url("realtime", "001"),
    load: () => fetchYes24List(makeYes24Url("realtime", "001"), { limit: RANK_LIMIT })
  },
  {
    id: "yes24-bestseller",
    storeId: "yes24",
    name: "국내도서 종합 주간",
    typeLabel: "주간",
    period: "weekly",
    group: "standard",
    realtime: false,
    ttlMs: STANDARD_REFRESH_MS,
    sourceUrl: makeYes24Url("weekly", "001"),
    load: () =>
      fetchYes24List(makeYes24Url("weekly", "001"), {
        limit: RANK_LIMIT,
        pages: YES24_PAGES_FOR_100
      })
  },
  {
    id: "yes24-day",
    storeId: "yes24",
    name: "일별 베스트셀러",
    typeLabel: "일간",
    period: "daily",
    group: "standard",
    realtime: false,
    ttlMs: STANDARD_REFRESH_MS,
    sourceUrl: makeYes24Url("daily", "001"),
    load: () =>
      fetchYes24List(makeYes24Url("daily", "001"), {
        limit: RANK_LIMIT,
        pages: YES24_PAGES_FOR_100
      })
  },
  ...YES24_CATEGORY_SOURCES,
  {
    id: "aladin-now",
    storeId: "aladin",
    name: "지금 베스트 TOP 100",
    typeLabel: "TOP 100",
    group: "overall-realtime",
    realtime: true,
    ttlMs: REALTIME_REFRESH_MS,
    sourceUrl: makeAladinUrl("realtime"),
    load: () =>
      fetchAladinList(makeAladinUrl("realtime"), {
        limit: RANK_LIMIT,
        pages: ALADIN_PAGES_FOR_100
      })
  },
  {
    id: "aladin-daily",
    storeId: "aladin",
    name: "일간 베스트",
    typeLabel: "일간",
    period: "daily",
    group: "standard",
    realtime: false,
    ttlMs: STANDARD_REFRESH_MS,
    sourceUrl: makeAladinUrl("daily"),
    load: () =>
      fetchAladinList(makeAladinUrl("daily"), {
        limit: RANK_LIMIT,
        pages: ALADIN_PAGES_FOR_100
      })
  },
  {
    id: "aladin-weekly",
    storeId: "aladin",
    name: "주간 베스트",
    typeLabel: "주간",
    period: "weekly",
    group: "standard",
    realtime: false,
    ttlMs: STANDARD_REFRESH_MS,
    sourceUrl: makeAladinUrl("weekly"),
    load: () =>
      fetchAladinList(makeAladinUrl("weekly"), {
        limit: RANK_LIMIT,
        pages: ALADIN_PAGES_FOR_100
      })
  },
  ...ALADIN_CATEGORY_SOURCES
];

const sourceById = new Map(SOURCES.map((source) => [source.id, source]));

function getSourceCachePath(id) {
  return path.join(SOURCE_CACHE_DIR, `${id}.json`);
}

function getSupabaseConfig() {
  const url = cleanEnvValue(process.env.SUPABASE_URL).replace(/\/$/, "");
  const key = cleanEnvValue(process.env.SUPABASE_SERVICE_ROLE_KEY);
  if (!url || !key) {
    return null;
  }

  return { url, key };
}

// ── 회차 기록 ────────────────────────────────────────────────────────────
// 수집기가 회차마다 "어느 목록을 받았고 어느 것이 실패했는지, Supabase 에 무엇을
// 썼는지"를 한 번에 찍으려고 모은다(scripts/collector.js 가 takeRoundStats 로 꺼낸다).
// 예전에는 목록 하나가 실패해도 loadSource 가 직전 값을 조용히 돌려줘서, 로그에는
// 회차가 "성공"으로만 남았다.
//
// 수집기가 처음 takeRoundStats 를 부른 뒤부터만 센다. 화면 서버(Vercel·로컬)는 이걸 꺼내
// 가는 쪽이 없어서, 늘 세면 메모리에 끝없이 쌓인다.
let roundStats = newRoundStats();
let roundStatsEnabled = false;

function newRoundStats() {
  return { fetched: [], writes: {} };
}

function noteFetch(definition, startedAt, outcome, detail = {}) {
  if (!roundStatsEnabled) {
    return;
  }

  roundStats.fetched.push({
    id: definition.id,
    storeId: definition.storeId,
    name: definition.name || definition.id,
    ok: outcome === "ok",
    ms: Date.now() - startedAt,
    ...detail
  });
}

function noteWrite(pathname, outcome) {
  if (!roundStatsEnabled) {
    return;
  }

  const table = pathname.split("?")[0];
  const entry = (roundStats.writes[table] = roundStats.writes[table] || {
    ok: 0,
    failed: 0,
    skipped: 0
  });
  entry[outcome] += 1;
}

function takeRoundStats() {
  roundStatsEnabled = true;
  const taken = roundStats;
  roundStats = newRoundStats();
  return taken;
}

// COLLECT_DRY_RUN=1 이면 Supabase 에서 읽기만 하고 쓰지 않는다. 서점은 실제로
// 긁고 스냅샷도 메모리에서 끝까지 만든다 — 저장 직전에서만 멈춘다.
// 새 수집 위치(EKS 파드, 작업자 로컬)를 돌려 보는 동안 지금 수집기(GitHub Actions)가
// 쓰는 값을 덮어쓰지 않으려고 둔다. Supabase 로 가는 요청은 전부 이 함수를 지나므로
// 여기 한 곳만 막으면 된다.
function isDryRun() {
  return ["1", "true", "yes", "on"].includes(
    cleanEnvValue(process.env.COLLECT_DRY_RUN).toLowerCase()
  );
}

async function supabaseRequest(pathname, options = {}) {
  const config = getSupabaseConfig();
  if (!config) {
    return null;
  }

  const method = String(options.method || "GET").toUpperCase();

  const isWrite = method !== "GET" && method !== "HEAD";

  // 건너뛴 쓰기는 한 줄씩 찍지 않고 세기만 한다. 전수 회차면 260번이 넘는다 —
  // 수집기가 회차 끝에 표 이름별 개수로 한 줄 찍는다.
  if (isWrite && isDryRun()) {
    noteWrite(pathname, "skipped");
    return null;
  }

  const response = await fetch(`${config.url}/rest/v1/${pathname}`, {
    ...options,
    headers: {
      apikey: config.key,
      Authorization: `Bearer ${config.key}`,
      "content-type": "application/json",
      ...(options.headers || {})
    }
  });

  if (!response.ok) {
    const body = await response.text();
    if (isWrite) {
      noteWrite(pathname, "failed");
    }
    throw new Error(`Supabase ${response.status}: ${body.slice(0, 200)}`);
  }

  if (isWrite) {
    noteWrite(pathname, "ok");
  }

  if (response.status === 204) {
    return null;
  }

  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

const SUPABASE_PROBE_TTL_MS = 30000;
let supabaseProbe = null;

// getSupabaseConfig only tells us the keys are present. This asks Supabase
// whether they actually work, so /api/health cannot report a dead link as ready.
// SUPABASE_URL에 브라우저 대시보드 주소를 붙여넣는 실수가 가장 흔하다. 그 주소는
// Vercel에 호스팅돼 있어서 /rest/v1/... 요청이 Supabase의 404가 아니라 Vercel의 404
// HTML로 돌아온다. 그러면 supabaseError에 "<!DOCTYPE html ... data-dpl-id" 조각만 찍혀
// 정작 고칠 값이 안 보인다 — 실제로 프로덕션이 그 상태였다. scripts/check-env.js가 로컬
// .env에만 하던 검사를 돌고 있는 서버에서도 해서, /api/health가 바꿀 값을 그대로 알려 준다.
const SUPABASE_API_HOST_SUFFIXES = [".supabase.co", ".supabase.in"];
const SUPABASE_DASHBOARD_HOSTS = ["supabase.com", "app.supabase.com"];
const SUPABASE_DASHBOARD_PATH = "/dashboard/project/";

function describeSupabaseUrlProblem(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch (error) {
    return `SUPABASE_URL을 URL로 읽을 수 없습니다 (${url})`;
  }

  if (SUPABASE_DASHBOARD_HOSTS.includes(parsed.host)) {
    const at = parsed.pathname.indexOf(SUPABASE_DASHBOARD_PATH);
    const ref =
      at === -1
        ? ""
        : parsed.pathname.slice(at + SUPABASE_DASHBOARD_PATH.length).split("/")[0];
    const hint = ref ? `https://${ref}.supabase.co` : "https://<project-ref>.supabase.co";

    return `SUPABASE_URL이 대시보드 주소입니다. API 주소로 바꾸세요 → ${hint}`;
  }

  if (!SUPABASE_API_HOST_SUFFIXES.some((suffix) => parsed.host.endsWith(suffix))) {
    return `SUPABASE_URL이 Supabase 호스트가 아닙니다 (${parsed.host})`;
  }

  return "";
}

async function probeSupabase() {
  const config = getSupabaseConfig();
  if (!config) {
    return { reachable: false, error: "not configured" };
  }

  // 형식이 틀린 주소는 쏘아 볼 필요가 없다. 응답 본문을 잘라 붙이는 대신
  // 무엇을 어떻게 바꿔야 하는지 그대로 돌려준다.
  const urlProblem = describeSupabaseUrlProblem(config.url);
  if (urlProblem) {
    return { reachable: false, error: urlProblem };
  }

  if (supabaseProbe && Date.now() - supabaseProbe.at < SUPABASE_PROBE_TTL_MS) {
    return supabaseProbe.result;
  }

  let result;
  try {
    await supabaseRequest("dashboard_snapshots?select=id&limit=1");
    result = { reachable: true, error: null };
  } catch (error) {
    const message = String(error.message || error);
    result = {
      reachable: false,
      error: message.includes("PGRST205")
        ? "table missing — run supabase/schema.sql"
        : message.slice(0, 120)
    };
  }

  supabaseProbe = { at: Date.now(), result };
  return result;
}

async function writeSupabaseSource(id, payload, expiresAt) {
  if (!getSupabaseConfig()) {
    return false;
  }

  await supabaseRequest("source_snapshots?on_conflict=id", {
    method: "POST",
    headers: {
      Prefer: "resolution=merge-duplicates,return=minimal"
    },
    body: JSON.stringify({
      id,
      payload,
      expires_at: new Date(expiresAt).toISOString(),
      updated_at: new Date().toISOString()
    })
  });

  return true;
}

async function readSupabaseSource(id) {
  if (!getSupabaseConfig()) {
    return null;
  }

  const rows = await supabaseRequest(
    `source_snapshots?id=eq.${encodeURIComponent(id)}&select=payload,expires_at&limit=1`
  );

  if (!Array.isArray(rows) || !rows[0] || !rows[0].payload) {
    return null;
  }

  return {
    payload: rows[0].payload,
    expiresAt: rows[0].expires_at ? Date.parse(rows[0].expires_at) : 0
  };
}

// 첫 화면(상상스퀘어)은 전체 640KB 중 70KB만 쓴다. 나머지는 다른 탭 것이다.
// 그 70KB만 따로 저장해 두고 HTML에 실어 보내면, 페이지가 뜨는 순간 이미
// 데이터가 있어서 API 왕복을 기다리지 않는다.
const BOOTSTRAP_SNAPSHOT_ID = "bootstrap";

function buildBootstrapPayload(payload) {
  return {
    generatedAt: payload.generatedAt,
    assetVersion: payload.assetVersion,
    deltaBaselineAt: payload.deltaBaselineAt,
    collectIntervals: payload.collectIntervals,
    storeStatus: payload.storeStatus,
    categoryGroups: payload.categoryGroups,
    focusBooks: payload.focusBooks,
    // 서점 칩을 그리려면 서점 자체는 있어야 한다. 목록은 전체 응답이 채운다.
    sections: (payload.sections || []).map((section) => ({ ...section, lists: [] })),
    partial: true
  };
}

async function writeBootstrapSnapshot(payload) {
  if (!getSupabaseConfig()) {
    return;
  }

  try {
    await supabaseRequest("dashboard_snapshots?on_conflict=id", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify({
        id: BOOTSTRAP_SNAPSHOT_ID,
        payload: buildBootstrapPayload(payload),
        updated_at: new Date().toISOString()
      })
    });
  } catch (error) {
    // 첫 화면 최적화가 실패해도 대시보드 자체는 그대로 돌아야 한다.
    console.error("[supabase] failed to persist bootstrap snapshot:", error);
  }
}

async function readBootstrapSnapshot() {
  if (!getSupabaseConfig()) {
    return null;
  }

  try {
    const rows = await supabaseRequest(
      `dashboard_snapshots?id=eq.${encodeURIComponent(BOOTSTRAP_SNAPSHOT_ID)}&select=payload&limit=1`
    );

    return (Array.isArray(rows) && rows[0] && rows[0].payload) || null;
  } catch (error) {
    console.error("[supabase] bootstrap read failed:", error);
    return null;
  }
}

// 파일 캐시와 Supabase 는 서로 다른 저장소다. 예전에는 파일 캐시를 끄는
// 가드가 이 함수 맨 위에 있어서, Vercel(FILE_CACHE_ENABLED=false)에서는
// Supabase 저장까지 같이 건너뛰었다. 예외도 안 났으니 /api/collect 는 계속
// ok:true 를 돌려줬고, 화면은 로컬 PC 가 마지막으로 남긴 스냅샷에 멈춰 있었다.
// 10분마다 수집해도 값이 안 바뀌던 이유가 이것이다.
async function writeDashboardSnapshot(payload) {
  if (FILE_CACHE_ENABLED) {
    try {
      await fs.mkdir(SOURCE_CACHE_DIR, { recursive: true });
      await fs.writeFile(
        path.join(SOURCE_CACHE_DIR, "dashboard-latest.json"),
        JSON.stringify({
          payload,
          updatedAt: new Date().toISOString()
        }),
        "utf8"
      );
    } catch (error) {
      console.error("[cache] failed to persist dashboard snapshot:", error);
    }
  }

  if (!getSupabaseConfig()) {
    return false;
  }

  await supabaseRequest("dashboard_snapshots?on_conflict=id", {
    method: "POST",
    headers: {
      Prefer: "resolution=merge-duplicates,return=minimal"
    },
    body: JSON.stringify({
      id: DASHBOARD_SNAPSHOT_ID,
      payload,
      updated_at: new Date().toISOString()
    })
  });

  return true;
}

async function readLocalDashboardSnapshot() {
  try {
    const raw = await fs.readFile(
      path.join(SOURCE_CACHE_DIR, "dashboard-latest.json"),
      "utf8"
    );
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.payload || !Array.isArray(parsed.payload.sections)) {
      return null;
    }

    return {
      payload: parsed.payload,
      updatedAt: parsed.updatedAt || parsed.payload.generatedAt || ""
    };
  } catch (error) {
    return null;
  }
}

async function readDashboardSnapshot() {
  if (getSupabaseConfig()) {
    try {
      const rows = await supabaseRequest(
        `dashboard_snapshots?id=eq.${encodeURIComponent(DASHBOARD_SNAPSHOT_ID)}&select=payload,updated_at&limit=1`
      );

      if (Array.isArray(rows) && rows[0] && rows[0].payload) {
        return {
          payload: rows[0].payload,
          updatedAt: rows[0].updated_at || "",
          source: "supabase"
        };
      }
    } catch (error) {
      console.error("[supabase] dashboard read failed:", error);
    }
  }

  const local = await readLocalDashboardSnapshot();
  if (!local) {
    return null;
  }

  return { ...local, source: "file" };
}

// 순위표 전체(약 800KB) 대신 "바뀌었는지"만 알려 주는 작은 응답(약 200바이트).
//
// 열어 둔 탭은 5분마다 새 값을 확인한다. 예전에는 그때마다 순위표를 통째로 받았는데,
// 순위표는 순위가 바뀔 때만 다시 만들어지므로 대부분은 같은 800KB 를 또 받은 것이다.
// Vercel 무료 플랜은 함수가 내보내는 전송량(Fast Origin Transfer)이 월 10GB 라,
// 하루 종일 열어 둔 탭 하나가 한 달에 7GB 가까이 쓸 수 있었다. 이제 화면은 이것부터
// 묻고, generatedAt 이 달라졌을 때만 전체를 받는다.
async function readDashboardMeta() {
  const [lastCheckedAt, assetVersion] = await Promise.all([
    readCollectHeartbeat(),
    getAssetVersion()
  ]);

  if (getSupabaseConfig()) {
    const rows = await supabaseRequest(
      `dashboard_snapshots?id=eq.${encodeURIComponent(DASHBOARD_SNAPSHOT_ID)}` +
        "&select=generatedAt:payload->>generatedAt&limit=1"
    );
    const row = Array.isArray(rows) && rows[0];

    if (row && row.generatedAt) {
      return { generatedAt: row.generatedAt, assetVersion, lastCheckedAt };
    }
  }

  const snapshot = await readDashboardSnapshot();

  if (!snapshot || !snapshot.payload) {
    return null;
  }

  return { generatedAt: snapshot.payload.generatedAt || "", assetVersion, lastCheckedAt };
}

function rankHistoryKey(bookKey, storeId, listId) {
  return `${bookKey} ${storeId} ${listId}`;
}

// The newest timestamp already on file. Read this BEFORE inserting the current
// collection, otherwise "previous" resolves to the collection being written.
async function readPreviousCollectedAt() {
  const rows = await supabaseRequest(
    "rank_history?select=collected_at&order=collected_at.desc&limit=1"
  );

  return Array.isArray(rows) && rows[0] ? rows[0].collected_at || "" : "";
}

// One request for the whole previous collection. Looking each appearance up
// individually would be ~63 round trips per rebuild.
async function readRankHistoryAt(collectedAt) {
  if (!collectedAt) {
    return [];
  }

  // Explicit limit: PostgREST applies a server-side max-rows cap when one is
  // configured, and a silent truncation here would mark the missing entries NEW
  // and report them as dropouts at the same time. Ask for far more than a
  // collection can hold so a short read is a real signal, not a default.
  const rows = await supabaseRequest(
    `rank_history?collected_at=eq.${encodeURIComponent(collectedAt)}` +
      "&select=book_key,store_id,list_id,rank,title&limit=5000"
  );

  return Array.isArray(rows) ? rows : [];
}

async function writeRankHistory(rows) {
  if (!rows.length) {
    return;
  }

  // ignore-duplicates makes a retried collection idempotent against the
  // (book_key, store_id, list_id, collected_at) unique index.
  await supabaseRequest("rank_history?on_conflict=book_key,store_id,list_id,collected_at", {
    method: "POST",
    headers: {
      Prefer: "resolution=ignore-duplicates,return=minimal"
    },
    body: JSON.stringify(rows)
  });
}

function collectRankHistoryRows(focusBooks, collectedAt) {
  const rows = [];

  focusBooks.forEach((book) => {
    book.appearances.forEach((appearance) => {
      if (!book.bookKey || !appearance.rank) {
        return;
      }

      rows.push({
        book_key: book.bookKey,
        store_item_id: appearance.storeItemId || null,
        title: appearance.title || book.title,
        store_id: appearance.storeId,
        list_id: appearance.listId,
        rank: appearance.rank,
        collected_at: collectedAt
      });
    });
  });

  return rows;
}

// Enriches each appearance with its move since the previous collection, and
// records entries that were ranked last time but are absent now -- a book
// falling out of the charts is the signal you most want and it has no
// appearance left to hang a badge on.
function applyRankDeltas(focusBooks, previousRows, nameLookup) {
  const previousByKey = new Map(
    previousRows.map((row) => [rankHistoryKey(row.book_key, row.store_id, row.list_id), row])
  );
  const seen = new Set();

  focusBooks.forEach((book) => {
    book.appearances.forEach((appearance) => {
      // Match collectRankHistoryRows: an appearance we never store cannot have a
      // previous row, so annotating it would pin a permanent NEW badge on it.
      // Leaving it out of `seen` also means a rank we used to have and lost now
      // reads as a dropout, which is what it is.
      if (!book.bookKey || !appearance.rank) {
        return;
      }

      const key = rankHistoryKey(book.bookKey, appearance.storeId, appearance.listId);
      seen.add(key);

      const previous = previousByKey.get(key);
      if (!previous || !previous.rank) {
        appearance.isNew = true;
        return;
      }

      appearance.previousRank = previous.rank;
      // Positive means the book climbed: rank 12 -> 9 is +3.
      appearance.rankDelta = previous.rank - appearance.rank;
    });
  });

  const droppedByBook = new Map();
  previousByKey.forEach((row, key) => {
    if (seen.has(key)) {
      return;
    }

    const list = droppedByBook.get(row.book_key) || [];
    list.push({
      storeId: row.store_id,
      storeName: nameLookup.stores.get(row.store_id) || row.store_id,
      listId: row.list_id,
      listName: nameLookup.lists.get(row.list_id) || row.list_id,
      previousRank: row.rank
    });
    droppedByBook.set(row.book_key, list);
  });

  focusBooks.forEach((book) => {
    const dropped = droppedByBook.get(book.bookKey);
    if (dropped && dropped.length) {
      book.droppedOut = dropped.sort((a, b) => a.previousRank - b.previousRank);
      droppedByBook.delete(book.bookKey);
    }
  });

  // Whatever is left has no book in the current focus list to hang it on, which
  // means the book_key itself changed between collections -- a store retitled the
  // edition, so the same book now reads as NEW under one key while the old key's
  // dropout goes unreported. Log it so we learn how often that actually happens
  // before deciding whether to join on store_item_id instead.
  if (droppedByBook.size) {
    droppedByBook.forEach((entries, bookKey) => {
      console.warn(
        `[history] dropout not shown, book_key absent from focus list: ${bookKey} (${entries.length} listing(s))`
      );
    });
  }
}

function buildNameLookup(sections) {
  const stores = new Map();
  const lists = new Map();

  sections.forEach((section) => {
    stores.set(section.id, section.name);
    getSourceLists(section).forEach((list) => {
      lists.set(list.id, list.name);
    });
  });

  return { stores, lists };
}

// writeDashboardSnapshot 과 같은 실수가 여기에도 있었다 — 파일 캐시 가드가
// Supabase 저장까지 막아서, Vercel 에서는 목록 캐시가 한 번도 남지 않았다.
// readPersistedSource 는 Supabase 를 먼저 보므로, 저장이 안 되면 모든 호출이
// 캐시 없이 서점 59곳을 다시 긁는다. 수집 한 번에 130~150초가 걸린 이유다.
async function writePersistedSource(id, payload, expiresAt) {
  if (FILE_CACHE_ENABLED) {
    try {
      await fs.mkdir(SOURCE_CACHE_DIR, { recursive: true });
      await fs.writeFile(
        getSourceCachePath(id),
        JSON.stringify({ payload, expiresAt }),
        "utf8"
      );
    } catch (error) {
      console.error(`[cache] failed to persist ${id}:`, error);
    }
  }

  try {
    await writeSupabaseSource(id, payload, expiresAt);
  } catch (error) {
    console.error(`[supabase] failed to persist ${id}:`, error);
  }
}

async function readPersistedSource(id) {
  try {
    const fromSupabase = await readSupabaseSource(id);
    if (fromSupabase && fromSupabase.payload && Array.isArray(fromSupabase.payload.items)) {
      return fromSupabase;
    }
  } catch (error) {
    console.error(`[supabase] failed to read ${id}:`, error);
  }

  try {
    const raw = await fs.readFile(getSourceCachePath(id), "utf8");
    const parsed = JSON.parse(raw);

    if (!parsed || !parsed.payload || !Array.isArray(parsed.payload.items)) {
      return null;
    }

    return parsed;
  } catch (error) {
    return null;
  }
}

function makeYes24Url(period, categoryNumber) {
  return `https://www.yes24.com/product/category/${YES24_PERIOD_PATHS[period]}?categoryNumber=${categoryNumber}`;
}

function makeYes24PageUrl(url, page) {
  if (page <= 1) {
    return url;
  }

  const pageUrl = new URL(url);
  pageUrl.searchParams.set("pageNumber", String(page));
  return pageUrl.toString();
}

function makeAladinUrl(period, cid = "") {
  const url = new URL("https://www.aladin.co.kr/shop/common/wbest.aspx");
  url.searchParams.set("BranchType", "1");
  url.searchParams.set("BestType", ALADIN_PERIOD_TYPES[period]);

  if (cid) {
    url.searchParams.set("CID", cid);
  }

  return url.toString();
}

// 서점이 빈 페이지를 200으로 돌려주는 일이 있다. 그대로 두면 "항목이 적은 성공"이
// 되어 loadSource가 직전 캐시로 물러나지 못하고, 1쪽이 비면 51위부터 시작하는
// 반쪽 목록이 그대로 화면에 올라간다. 실제로 알라딘 실시간에서 상위권이 통째로
// 사라진 적이 있다. 첫 쪽이 비면 수집 실패로 처리해 캐시를 지킨다.
function assertFirstPageParsed(storeLabel, url, perPage) {
  if (perPage.length && perPage[0].length === 0) {
    throw new Error(`${storeLabel} 첫 페이지에서 목록을 찾지 못했습니다: ${url}`);
  }
}

// 예스24가 "이 목록에는 지금 책이 없다"고 직접 답한 쪽인가. 목록 자리(yesBestList)에 책 대신
// "조회되는 상품이 없습니다" 안내만 들어 있다. 페이지가 깨졌거나 막힌 것과는 다르다 — 그때는
// 목록 자리부터 없다.
//
// 2026-12-15 에 확인했다. 판매가 적은 새벽에는 작은 분야의 실시간 순위(여행·인물·전집)가
// 정말로 비고, 서점 화면에도 이 안내만 나온다(낮 09시 20분에도 인물 1권, 전집 3권뿐이었다).
// 이걸 "첫 쪽을 못 읽음"으로 치는 바람에 새벽마다 슬랙에 "예스24 목록 수집 실패"가 갔고,
// 그 분야 책이 한 권 팔리면 "복구됨"이 갔다.
function isYes24NoProducts(html) {
  const list = String(html || "").match(/<ul id="yesBestList"[^>]*>([\s\S]*?)<\/ul>/);

  return Boolean(list) && list[1].includes('class="noData"') && list[1].includes("조회되는 상품이 없습니다");
}

// 1위부터 시작하지 않으면 이유를 정확히 적는다. 비도서가 걸러진 것과 페이지가
// 통째로 비어 온 것은 원인이 다른데 예전에는 둘 다 "비도서 제외"로 나왔다.
function describeRankGap(items, perPage) {
  // 1위부터 시작하면 빠진 것이 없다. 뒤쪽 페이지가 비는 것은 분야별 실시간처럼
  // 목록 자체가 짧을 때 정상이므로, 그것만으로 경고를 띄우면 오탐이 된다.
  if (!items.length || items[0].rank <= 1) {
    return "";
  }

  // 이제 카테고리로 항목을 버리지 않으므로, 1위부터 시작하지 않는다면 남는 원인은
  // 페이지를 못 읽은 것뿐이다.
  return `일부 페이지를 읽지 못해 ${items[0].rank}위부터 표시합니다.`;
}

// 교보는 한 쪽에 담을 권수를 per로 정한다(page와 함께 보내야 먹는다). 우리는 언제나
// page=1로 1위부터 담고, per만 그 책이 들어갈 만큼 키운다.
//
// 1위부터 담는 이유: 쪽 번호로 20권씩 끊으면 우리가 저장한 순위와 교보의 지금 순위가
// 어긋나 그 책이 그 쪽에 아예 없는 일이 생긴다 — 실측 일간 11%, 주간 10%, 실시간 39%.
// 그러면 스크롤할 대상이 없어 "눌렀는데 안 넘어간다"가 된다. 1위부터 담으면 순위가
// 흔들려도 100위 안에 있는 한 그 책은 페이지에 남는다.
//
// per를 100으로 고정하지 않는 이유: 교보 목록은 클라이언트 렌더링이라 다 그려진 뒤에야
// 텍스트 조각이 걸린다. 그릴 권수가 그대로 대기 시간이 된다. 실시간 33위 실측으로
// per=100은 9.5초, per=60은 5.5초, per=40은 3.7초였다.
// 교보 순위 페이지는 목록을 브라우저에서 그린다. 그래서 그 책까지 스크롤되기를
// 기다려야 했고(실측 1.9~2.5초), 페이지가 스스로 다시 로드하는 타이밍에 걸리면
// 조각이 날아가 아예 스크롤되지 않았다.
//
// 그럴 바에는 스크롤이 필요 없게 만든다. page=2 로 두고 per 을 조절하면 그 쪽의
// 첫 항목을 우리가 고를 수 있다 — page=2&per=P 는 P+1 위부터 보여 준다.
// 목표 순위보다 조금 앞에서 시작하게 잡으면 그 책이 화면 맨 위 근처에 온다.
// 조각도 그대로 붙이지만, 이제는 실패해도 책이 이미 눈앞에 있다.
const KYOBO_MAX_PAGE_SIZE = 100;

// 창을 만들려고 붙인 page=2 가 형광펜이 안 켜지던 원인이기도 했다.
// 교보 실시간 페이지는 첫 쪽을 서버에서 그려 보낸다 — 파라미터가 없거나
// page=1 이면 1~20위 제목이 HTML 안에 글자로 들어 있다. 확인한 그대로다:
//
//   /bestseller/realtime              1~20위가 본문 텍스트로 있음
//   /bestseller/realtime?page=1&per=20 같음
//   /bestseller/realtime?page=2&per=12 0건 — 서버 렌더링이 꺼진다
//
// 텍스트 조각은 문서가 다 뜨기 전에 찾을 글자가 있어야 켜진다. page=2 를 붙이는
// 순간 목록이 통째로 브라우저 몫이 되어 조각이 찾을 것이 없었다. 그래서 20위
// 안쪽이면 파라미터를 아예 붙이지 않는다.
const KYOBO_REALTIME_SSR_RANKS = 20;

function isKyoboRealtimeList(sourceUrl) {
  return String(sourceUrl || "").split("?")[0].endsWith("/bestseller/realtime");
}

// 나머지 교보 목록(종합·분야, 실시간 21위 이하)은 어떤 주소로 불러도 목록이
// HTML에 없다. 확인해 봤다 — 종합 주간도, 분야 일간·주간도, 파라미터를 빼도
// 0건이다. 그 페이지에서는 형광펜이 켜질 수가 없다.
//
// 그렇다고 그 책 상품 페이지로 보내지는 않는다. 순위를 누르면 순위 페이지가
// 열려야 하고, 서점마다 가는 곳이 다르면 그것부터 헷갈린다. 형광펜이 불가능한
// 자리에서는 창(page=2&per=N)으로 그 책을 맨 위 가까이 올려 두는 것이 최선이다.
// 어차피 그 페이지들은 서버 렌더링이 없으므로 창을 써도 잃는 것이 없다.
function makeKyoboRankUrl(sourceUrl, rank) {
  if (isKyoboRealtimeList(sourceUrl) && rank <= KYOBO_REALTIME_SSR_RANKS) {
    return sourceUrl.split("?")[0];
  }

  return makeKyoboPageUrl(sourceUrl, rank);
}

// 창(page=2&per=순위-1)은 버렸다. 그 쪽의 첫 항목을 우리가 고를 수 있다는 전제가
// 틀렸다. 헤드리스로 재 보니 목표보다 1~5칸 앞에서 시작한다:
//
//   per=4  → 5위부터일 줄 알았는데 4위부터,  4권 표시
//   per=17 → 18위        "         15위부터, 17권
//   per=45 → 46위        "         42위부터, 43권
//   per=56 → 57위        "         52위부터, 54권
//
// 교보 화면이 목록에서 일부 상품을 빼고 그리기 때문이다(per=56 인데 54권만
// 나온다). 몇 개를 뺄지는 우리가 알 수 없으니 계산으로는 맞출 수 없다. 게다가
// 결과가 "15위부터 시작하는 쪽"이라, 누른 사람에게는 순위표가 엉뚱한 데서
// 시작한 것으로 보인다.
//
// 대신 1위부터 그 순위까지를 한 쪽에 담는다. 목록이 늘 1위에서 시작하니 어디에
// 떨어졌는지 헷갈리지 않고, 그 책은 자기 자리에 있다(실측: 페이지 순서와 우리
// 순위가 앞 79위까지 일치).
//
// per 을 100으로 고정하지 않는 이유는 렌더링 시간이다 — 실측 per=100 9.5초,
// per=60 5.5초, per=40 3.7초. 그래서 20 단위로 필요한 만큼만 올린다.
const KYOBO_PAGE_STEP = 20;

// per 을 순위에 딱 맞추면 그 책이 페이지에서 빠진다. 교보가 요청한 수보다 적게
// 그리기 때문이다 — 실측 per=20→17권, per=45→43권, per=56→54권, per=100→93권.
// 그래서 순위에 그만큼 여유를 얹어서 요청한다. 12%+3은 위 실측(최대 7% 누락)에
// 배를 둔 값이다. 여유를 안 뒀을 때 18위·57위 책이 실제로 페이지에서 사라졌다.
const KYOBO_HIDDEN_RATE = 0.12;
const KYOBO_HIDDEN_FLOOR = 3;

function makeKyoboPageUrl(url, rank) {
  const pageUrl = new URL(url);

  // 분야별 주간처럼 교보가 101위 이상을 주는 목록이 있다. 한 쪽에 100권까지만
  // 담기니 그때는 그 순위가 있는 쪽으로 넘긴다.
  if (rank > KYOBO_MAX_PAGE_SIZE) {
    pageUrl.searchParams.set("page", String(Math.ceil(rank / KYOBO_MAX_PAGE_SIZE)));
    pageUrl.searchParams.set("per", String(KYOBO_MAX_PAGE_SIZE));
    return pageUrl.toString();
  }

  const needed = Math.ceil(rank * (1 + KYOBO_HIDDEN_RATE)) + KYOBO_HIDDEN_FLOOR;
  const per = Math.min(
    KYOBO_MAX_PAGE_SIZE,
    Math.ceil(needed / KYOBO_PAGE_STEP) * KYOBO_PAGE_STEP
  );

  pageUrl.searchParams.set("page", "1");
  pageUrl.searchParams.set("per", String(per));
  return pageUrl.toString();
}

function makeAladinPageUrl(url, page) {
  if (page <= 1) {
    return url;
  }

  const pageUrl = new URL(url);
  pageUrl.searchParams.set("SortOrder", "1");
  pageUrl.searchParams.set("cnt", "100");
  pageUrl.searchParams.set("page", String(page));
  return pageUrl.toString();
}

function extractStoreItemId(storeId, link) {
  const value = String(link || "");

  if (storeId === "yes24") {
    return (value.match(/\/goods\/(\d+)/i) || value.match(/goodsNo=(\d+)/i) || [])[1] || "";
  }

  if (storeId === "aladin") {
    return (value.match(/[?&]ItemId=(\d+)/i) || [])[1] || "";
  }

  if (storeId === "kyobo") {
    return (value.match(/\/detail\/([A-Z0-9]+)/i) || [])[1] || "";
  }

  return "";
}

function textFragmentAnchor(title) {
  const text = String(title || "")
    .replace(/\s+/g, " ")
    .trim();

  if (!text) {
    return "";
  }

  // 목록에서 말줄임되는 긴 제목도 앞부분만으로 매칭되게 한다.
  //
  // 다만 단어 중간에서 자르면 안 된다. 텍스트 조각은 단어 경계에서만 일치를
  // 인정하므로 "Buy Sell Hold"를 "Buy Sell Ho"로 끊으면 제목이 화면에 그대로
  // 있어도 매칭이 실패해 스크롤이 일어나지 않는다. 32자 안의 마지막 공백까지만
  // 쓰고, 공백이 없으면(붙여 쓴 긴 제목) 자르지 않고 전체를 쓴다.
  const snippet = text.length > 32 ? trimToWordBoundary(text, 32) : text;
  return `#:~:text=${encodeURIComponent(snippet)}`;
}

function trimToWordBoundary(text, limit) {
  const head = text.slice(0, limit);
  const lastSpace = head.lastIndexOf(" ");

  return lastSpace > 0 ? head.slice(0, lastSpace) : text;
}

function appendRankAnchor(storeId, pageUrl, link, title) {
  if (!pageUrl) {
    return "";
  }

  const base = pageUrl.split("#")[0];

  // 텍스트 조각(#:~:text=제목)은 여기서 붙이지 않고 화면이 붙인다.
  // 제목을 퍼센트 인코딩한 조각이 항목마다 100바이트를 넘어서, 분야를 전 서점
  // 전체로 늘린 뒤 이 조각만 2.2MB였다. 그 때문에 응답이 12MB를 넘겨 Vercel CDN이
  // 캐시를 포기했고(x-vercel-cache: MISS) 매 방문이 다시 5초가 됐다.
  // 제목은 이미 항목에 들어 있으니 조각은 브라우저에서 만들면 된다 —
  // public/app.js 의 rankHref()가 같은 규칙(32자, 단어 경계)으로 붙인다.
  //
  // 상품 id 앵커(ordChk, addInputShop)는 카드 하단이라 제목이 화면 밖으로 밀린다.
  // 제목을 모르는 경우에만 최후 수단으로 쓴다.

  const itemId = extractStoreItemId(storeId, link);

  if (storeId === "yes24" && itemId) {
    return `${base}#ordChk_${itemId}`;
  }

  if (storeId === "aladin" && itemId) {
    return `${base}#addInputShop_${itemId}`;
  }

  return base;
}

// 순위 내역 클릭 시 해당 서점의 목록 페이지 + 그 도서 제목 위치로 연다.
// 예스24는 24권, 알라딘은 50권 단위로 쪽을 넘기고, 교보는 1위부터 그 책까지를
// 한 쪽에 담는다. 예스24·알라딘은 서버 렌더링이라 스크롤이 즉시 걸리고, 교보는
// 목록을 그린 뒤에야 걸려서 2~4초가 든다(appendRankAnchor 참고).
function buildRankListUrl(storeId, sourceUrl, rank, link = "", title = "") {
  if (!sourceUrl) {
    return "";
  }

  const rankValue = Number(rank);
  let pageUrl = sourceUrl;

  try {
    if (Number.isFinite(rankValue) && rankValue >= 1) {
      if (storeId === "yes24" && !sourceUrl.includes("realtimebestseller")) {
        pageUrl = makeYes24PageUrl(sourceUrl, Math.ceil(rankValue / 24));
      } else if (storeId === "aladin") {
        pageUrl = makeAladinPageUrl(sourceUrl, Math.ceil(rankValue / 50));
      } else if (storeId === "kyobo") {
        pageUrl = makeKyoboRankUrl(sourceUrl, rankValue);
      }
    }
  } catch (error) {
    pageUrl = sourceUrl;
  }

  return appendRankAnchor(storeId, pageUrl, link, title);
}

function createHeaders(extra = {}) {
  return {
    "user-agent": USER_AGENT,
    "accept-language": ACCEPT_LANGUAGE,
    ...extra
  };
}

// 목록이 많아 한 번에 수십 건이 나가면 서점 쪽에서 차단당하므로
// 도메인마다 동시 요청 수를 제한한다.
//
// 알라딘을 8로 올려 뒀었다. 속도는 실제로 빨랐지만(16개 분야 기준 10.7초 → 5.4초)
// 그 측정에서 오류가 0건이었던 것은 그때 그 순간의 이야기였다. 2026-09-16 에
// 알라딘이 403 Forbidden 을 돌려주기 시작해 주간·일간과 분야 목록 다수가
// "새 수집에 실패해 저장된 최근 순위를 보여줍니다" 상태로 넘어갔다. 화면에는
// 며칠 전 순위가 그대로 떠 있었다.
//
// 빨리 받아 오는 것보다 차단당하지 않는 것이 먼저다. 수집은 이제 하루 종일
// 끊기지 않고 도니까 한 회차가 몇 초 느린 것은 아무 문제가 아니지만, 한 번
// 차단당하면 그 목록은 다음 성공까지 통째로 묵은 값이 된다.
const HOST_CONCURRENCY_BY_HOST = {
  "www.aladin.co.kr": 3
};

function hostConcurrency(host) {
  return HOST_CONCURRENCY_BY_HOST[host] || HOST_CONCURRENCY;
}

const hostQueues = new Map();

function getHostQueue(host) {
  if (!hostQueues.has(host)) {
    hostQueues.set(host, { active: 0, waiting: [] });
  }

  return hostQueues.get(host);
}

function acquireHostSlot(host) {
  const queue = getHostQueue(host);

  if (queue.active < hostConcurrency(host)) {
    queue.active += 1;
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    queue.waiting.push(resolve);
  });
}

function releaseHostSlot(host) {
  const queue = getHostQueue(host);
  const next = queue.waiting.shift();

  if (next) {
    next();
    return;
  }

  queue.active -= 1;
}

// ── 서점 보호 ────────────────────────────────────────────────────────────
// 서점을 1분마다 들여다보게 된 뒤로(2026-12-03) 차단당하지 않는 것이 더 중요해졌다.
// 동시 요청 수 제한에 더해 두 가지를 둔다. 둘 다 "덜 보내고, 싫다는 신호가 오면 물러난다"
// 이다 — 서점의 제한을 피해 가는 장치가 아니다.
//
// 1) 요청 사이 간격(HOST_MIN_GAP_MS). 동시 요청 수만 묶어 두면 전수 수집 때 서점 하나에
//    수백 쪽이 쉬지 않고 나간다(예스24 84개 목록 × 5쪽). 요청을 시작하는 간격을 벌려 고르게
//    편다. 평소 회차는 서점마다 서너 건이라 달라지는 것이 거의 없다.
// 2) 쉬기. 서점이 막는 신호(403·429, 또는 잇단 5xx·시간 초과)를 보내면 그 서점에는 한동안
//    아무것도 보내지 않는다. 막힌 서점을 1분마다 다시 두드리면 잠깐의 제한이 긴 차단으로
//    번진다(2026-09-16 알라딘 403). 쉬는 시간은 거듭될수록 늘리고(HOST_REST_STEPS_MS),
//    서점이 Retry-After 로 더 길게 알려 주면 그것을 따른다. 쉬는 동안의 요청은 서점에 가지
//    않고 바로 실패한다 — 화면에는 직전 순위가 남고, 실패가 이어지면 슬랙 알림이 간다.
//    쉬고 난 뒤 첫 요청들이 또 막히면 바로 다음 단계로 더 길게 쉰다.
//
// 요청마다 새로 뜰 수 있는 프로세스(Vercel)는 이 기억이 이어진다는 보장이 없다. 그래서 쉬는
// 서점을 수집 결과에 실어 보내고(restingHosts), 오래 떠 있는 수집기가 그동안 부르지 않는다
// (scripts/collector.js 의 remoteRestUntil).
const HOST_MIN_GAP_MS = 300;
const HOST_BLOCK_STATUSES = new Set([403, 429]);
// 막는 응답이 연달아 이만큼 오면 쉰다(사이에 정상 응답이 하나라도 있으면 다시 센다).
const HOST_BLOCK_STRIKES = 2;
// 5xx·시간 초과·접속 오류가 연달아 이만큼 오면 쉰다 — 서점이 느리거나 내려간 것이다.
const HOST_SOFT_STRIKES = 6;
const HOST_REST_STEPS_MS = [2, 5, 15, 30].map((minutes) => minutes * 60 * 1000);
const HOST_REST_MAX_MS = 60 * 60 * 1000;
// 마지막으로 쉰 뒤 이만큼 조용했으면 단계를 처음으로 되돌린다.
const HOST_REST_FORGET_MS = 60 * 60 * 1000;

const hostGuards = new Map();

function getHostGuard(host) {
  if (!hostGuards.has(host)) {
    hostGuards.set(host, {
      nextStartAt: 0,
      block: 0,
      soft: 0,
      level: 0,
      restUntil: 0,
      probing: false,
      reason: ""
    });
  }

  return hostGuards.get(host);
}

function startHostRest(host, reason, retryAfterMs = 0) {
  const guard = getHostGuard(host);
  const now = Date.now();

  // 같은 순간에 나가 있던 요청들이 줄줄이 막혀도 한 번만 센다.
  if (guard.restUntil > now) {
    return;
  }

  if (guard.restUntil && now - guard.restUntil > HOST_REST_FORGET_MS) {
    guard.level = 0;
  }

  const step = HOST_REST_STEPS_MS[Math.min(guard.level, HOST_REST_STEPS_MS.length - 1)];
  const rest = Math.min(HOST_REST_MAX_MS, Math.max(step, retryAfterMs || 0));

  guard.level += 1;
  guard.restUntil = now + rest;
  guard.reason = reason;
  guard.block = 0;
  guard.soft = 0;
  guard.probing = true;

  const until = new Date(guard.restUntil + 9 * HOUR_MS).toISOString().slice(11, 16);
  console.warn(`[guard] ${host} — ${reason}. ${Math.round(rest / 60000)}분 쉰다(${until} KST 까지).`);
}

function noteHostAnswer(host, outcome, detail = {}) {
  const guard = getHostGuard(host);

  if (outcome === "ok") {
    guard.block = 0;
    guard.soft = 0;
    guard.probing = false;
    return;
  }

  if (outcome === "block") {
    guard.block += 1;

    if (guard.probing || guard.block >= HOST_BLOCK_STRIKES || detail.retryAfterMs > 0) {
      const by = detail.by ? ` · ${detail.by}` : "";

      startHostRest(host, `서점이 요청을 거절했다(HTTP ${detail.status}${by})`, detail.retryAfterMs);
    }

    return;
  }

  guard.soft += 1;

  if (guard.soft >= (guard.probing ? 2 : HOST_SOFT_STRIKES)) {
    startHostRest(host, `서점이 잇달아 답하지 않았다(${detail.message || "응답 없음"})`);
  }
}

// 쉬는 중이면 서점에 가지 않고 바로 실패한다.
function assertHostAwake(host) {
  const guard = hostGuards.get(host);

  if (guard && guard.restUntil > Date.now()) {
    const until = new Date(guard.restUntil + 9 * HOUR_MS).toISOString().slice(11, 16);

    throw new Error(`서점 보호를 위해 쉬는 중(${until} KST 까지) — ${guard.reason}`);
  }
}

async function waitHostGap(host) {
  const guard = getHostGuard(host);
  const now = Date.now();

  // 줄이 아무리 길어도 동시 요청 수 × 간격을 넘겨 기다릴 일은 없다. 그보다 멀리 잡혀 있으면
  // 시계가 뒤로 간 것이다 — 그 시각까지 기다리지 않고 지금부터 다시 센다.
  if (guard.nextStartAt - now > HOST_MIN_GAP_MS * (hostConcurrency(host) + 1)) {
    guard.nextStartAt = 0;
  }

  const startAt = Math.max(now, guard.nextStartAt);

  guard.nextStartAt = startAt + HOST_MIN_GAP_MS;

  if (startAt > now) {
    await new Promise((resolve) => setTimeout(resolve, startAt - now));
  }
}

// Retry-After 는 초이거나 날짜다. 읽을 수 없으면 0.
function parseRetryAfterMs(value) {
  if (!value) {
    return 0;
  }

  const seconds = Number(value);

  if (Number.isFinite(seconds)) {
    return Math.max(0, seconds * 1000);
  }

  const at = Date.parse(value);

  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : 0;
}

// 거절을 누가 했는지. 알라딘 앞에는 CloudFront 가 있어서, 403 이 CloudFront(방화벽)에서
// 왔는지("CloudFront") 알라딘 서버에서 왔는지("Microsoft-IIS/…")에 따라 원인과 대처가 다르다.
// 2026-12-21 알라딘 403 때는 이것도 본문도 어디에도 남지 않아, 원인을 따로 시험해서 가려야 했다.
function blockAnswerer(response) {
  return String(response.headers.get("server") || "").trim().slice(0, 40);
}

function blockSnippet(text) {
  return String(text || "")
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
}

// 지금 쉬고 있는 서점. 수집 결과에 실어 보낸다.
function restingHosts() {
  const now = Date.now();

  return [...hostGuards.entries()]
    .filter(([, guard]) => guard.restUntil > now)
    .map(([host, guard]) => ({ host, until: guard.restUntil, reason: guard.reason }));
}

async function fetchText(url, headers = {}) {
  const host = new URL(url).host;
  assertHostAwake(host);
  await acquireHostSlot(host);

  try {
    // 줄 서 있는 동안 쉬기 시작했을 수 있다.
    assertHostAwake(host);
    await waitHostGap(host);

    let response;
    let text;

    try {
      response = await fetch(url, {
        headers: createHeaders(headers),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });
      text = await response.text();
    } catch (error) {
      noteHostAnswer(host, "soft", {
        message: String((error && error.message) || error).slice(0, 80)
      });
      throw error;
    }

    if (!response.ok) {
      if (HOST_BLOCK_STATUSES.has(response.status)) {
        const by = blockAnswerer(response);

        console.warn(`[guard] ${host} HTTP ${response.status} (${by || "server 머리글 없음"}): ${blockSnippet(text)}`);
        noteHostAnswer(host, "block", {
          status: response.status,
          by,
          retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after"))
        });
      } else if (response.status >= 500) {
        noteHostAnswer(host, "soft", { message: `HTTP ${response.status}` });
      }

      throw new Error(
        `HTTP ${response.status} ${response.statusText}: ${text.slice(0, 180)}`
      );
    }

    noteHostAnswer(host, "ok");
    return text;
  } finally {
    releaseHostSlot(host);
  }
}

async function fetchJson(url, headers = {}) {
  const text = await fetchText(url, headers);

  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`JSON parse failed for ${url}`);
  }
}

function decodeHtmlEntities(value) {
  if (!value) {
    return "";
  }

  const namedEntities = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
    middot: "·",
    hellip: "...",
    rsquo: "'",
    lsquo: "'",
    rdquo: '"',
    ldquo: '"'
  };

  return value
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) =>
      String.fromCodePoint(Number.parseInt(code, 16))
    )
    .replace(/&([a-zA-Z]+);/g, (match, name) => namedEntities[name] || match);
}

function stripTags(html) {
  if (!html) {
    return "";
  }

  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/li>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  return decodeHtmlEntities(text)
    .replace(/\u00a0/g, " ")
    .replace(/\s*[|ㅣ]+\s*/g, " · ")
    .replace(/[ \t]+/g, " ")
    .replace(/\s*\n+\s*/g, " · ")
    .replace(/\s*·\s*/g, " · ")
    .replace(/(?:·\s*){2,}/g, "· ")
    .replace(/^·\s*|\s*·$/g, "")
    .trim();
}

function extract(text, pattern, group = 1) {
  const match = text.match(pattern);
  return match ? match[group] || "" : "";
}

function toNumber(value) {
  const numeric = Number.parseInt(String(value || "").replace(/[^\d-]/g, ""), 10);
  return Number.isNaN(numeric) ? 0 : numeric;
}

function formatCompactDate(value) {
  if (!value) {
    return "";
  }

  const normalized = String(value).trim();

  if (/^\d{8}$/.test(normalized)) {
    return `${normalized.slice(0, 4)}.${normalized.slice(4, 6)}.${normalized.slice(6, 8)}`;
  }

  return normalized;
}

// 서점이 날짜를 받고 돌려주는 형식이 YYYYMMDD라, 조각난 연·월·일을 그 형식으로 붙인다.
function toCompactDate(year, month, day) {
  return `${year}${String(Number(month)).padStart(2, "0")}${String(Number(day)).padStart(2, "0")}`;
}

function normalizePublishedAt(value) {
  const text = String(value || "").trim();

  if (!text) {
    return "";
  }

  const compact = text.match(/\b(\d{4})(\d{2})(\d{2})\b/);
  if (compact) {
    return `${compact[1]}-${compact[2]}-${compact[3]}`;
  }

  const separated = text.match(
    /(\d{4})\s*(?:[.\-/]|년)\s*(\d{1,2})(?:\s*(?:[.\-/]|월)\s*(\d{1,2}))?/
  );

  if (!separated) {
    return "";
  }

  const month = Number(separated[2]);
  const day = Number(separated[3] || 1);

  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return "";
  }

  return `${separated[1]}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function formatKyoboStamp(value) {
  if (!value) {
    return "";
  }

  const normalized = String(value).trim();

  if (/^\d{7}$/.test(normalized)) {
    return `${normalized.slice(0, 4)}.${normalized.slice(4, 6)} ${normalized.slice(6, 7)}주`;
  }

  if (/^\d{16}$/.test(normalized)) {
    return `${formatCompactDate(normalized.slice(0, 8))} ~ ${formatCompactDate(normalized.slice(8, 16))}`;
  }

  if (/^\d{6}$/.test(normalized)) {
    return `${normalized.slice(0, 4)}.${normalized.slice(4, 6)}`;
  }

  if (/^\d{10}$/.test(normalized)) {
    return `${normalized.slice(0, 4)}.${normalized.slice(4, 6)}.${normalized.slice(6, 8)} ${normalized.slice(8, 10)}:00`;
  }

  if (/^\d{12}$/.test(normalized)) {
    return `${normalized.slice(0, 4)}.${normalized.slice(4, 6)}.${normalized.slice(6, 8)} ${normalized.slice(8, 10)}:${normalized.slice(10, 12)}`;
  }

  return formatCompactDate(normalized);
}

function formatNumber(value) {
  if (!Number.isFinite(Number(value))) {
    return "";
  }

  return new Intl.NumberFormat("ko-KR").format(Number(value));
}

function makeMeta(parts) {
  return parts
    .map((part) =>
      String(part || "")
        .replace(/^·\s*|\s*·$/g, "")
        .trim()
    )
    .filter(Boolean)
    .join(" · ");
}

function normalizeUrl(url, base) {
  if (!url) {
    return "";
  }

  if (url.startsWith("//")) {
    return `https:${url}`;
  }

  try {
    return new URL(url, base).toString();
  } catch (error) {
    return url;
  }
}

function buildKyoboImageUrl(item) {
  const directImage = normalizeUrl(item.imgPath, "https://contents.kyobobook.co.kr");
  if (directImage) {
    return directImage;
  }

  const productCode = String(item.cmdtCode || "").trim();
  if (!productCode) {
    return "";
  }

  return `https://contents.kyobobook.co.kr/sih/fit-in/300x0/pdt/${productCode}.jpg`;
}

function dedupeByRank(items) {
  const seen = new Set();
  return items.filter((item) => {
    const key = `${item.rank}:${item.title}`;
    if (!item.rank || !item.title || seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function normalizePublisherKey(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "");
}

function isWatchedPublisher(value) {
  const key = normalizePublisherKey(value);
  return key ? key.includes(WATCH_PUBLISHER_KEY) : false;
}

function normalizeTitleKey(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "");
}

// 서점마다 부제나 판형이 붙어 제목이 조금씩 다르므로, 신간 목록의 제목 중
// 가장 길게 일치하는 것을 골라 같은 책으로 묶는다.
function findCatalogKey(itemTitle, catalogKeys) {
  const itemKey = normalizeTitleKey(itemTitle);

  if (!itemKey) {
    return "";
  }

  return (
    catalogKeys
      .filter((key) => itemKey === key || (key.length >= 3 && itemKey.includes(key)))
      .sort((a, b) => b.length - a.length)[0] || ""
  );
}

function mapKyoboItem(item) {
  const publishedAt = formatCompactDate(item.rlseDate || item.ppbkRlseDate);
  const price = item.sapr ? `${formatNumber(item.sapr)}원` : "";
  const discount = item.dscnRate ? `${item.dscnRate}% 할인` : "";
  const previousRank = item.frmrRnkn > 0 ? `전회 ${item.frmrRnkn}위` : "";
  const publisher = String(item.pbcmName || "").trim();

  return {
    // rowNum 이 교보 화면에 찍히는 순위다. prstRnkn 은 목록에서 빠진 상품까지
    // 세는 내부 순위라 화면과 어긋난다 — 실시간 목록은 prstRnkn 34·93위가
    // 비어 있어서, 화면 30위 브레인악셀이 우리 쪽에서 31위로 나왔다. 온라인
    // 주간(빈자리 4위)과 분야 주간(26·90위)도 같다. 화면에서 4위인 책을
    // 5위로 적으면 이 대시보드를 서점과 나란히 놓고 보는 사람에게는 그냥
    // 틀린 숫자다. 딥링크의 쪽 계산도 쪽이 위치로 나뉘므로 rowNum 이 맞다.
    rank: toNumber(item.rowNum || item.prstRnkn),
    title: String(item.cmdtName || "").trim(),
    meta: makeMeta([item.chrcName, publisher, publishedAt]),
    secondary: makeMeta([price, discount, previousRank]),
    publisher,
    publishedAt: normalizePublishedAt(item.rlseDate || item.ppbkRlseDate),
    link: item.saleCmdtid
      ? `https://product.kyobobook.co.kr/detail/${item.saleCmdtid}`
      : "",
    image: buildKyoboImageUrl(item)
  };
}

async function fetchKyoboData(type, params) {
  const query = new URLSearchParams();

  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null) {
      query.append(key, String(value));
    }
  });

  const url = `https://store.kyobobook.co.kr/api/gw/best/best-seller/${type}?${query.toString()}`;
  const payload = await fetchJson(url, {
    accept: "application/json",
    "x-api-gw-key": KYOBO_API_KEY
  });

  return payload.data || {};
}

async function fetchKyoboList(type, params, options = {}) {
  const limit = options.limit || params.per || STANDARD_LIMIT;
  const data = await fetchKyoboData(type, params);

  return {
    items: dedupeByRank((data.bestSeller || []).map(mapKyoboItem)).slice(0, limit),
    sourceStamp: formatKyoboStamp(data.ymw)
  };
}

// 실시간 종합 목록과 그 분야별 목록이 모두 같은 응답을 쓰므로,
// 갱신 주기마다 한 번만 호출하고 결과를 나눠 쓴다.
let kyoboRealtimeSnapshot = null;

async function requestKyoboRealtimeSnapshot() {
  const data = await fetchKyoboData("realtime", { page: 1, per: RANK_LIMIT });

  return {
    sourceStamp: formatKyoboStamp(data.ymw),
    entries: (data.bestSeller || []).map((entry) => ({
      item: mapKyoboItem(entry),
      categoryCode: String(entry.saleCmdtClstCode || "").slice(0, 2)
    }))
  };
}

function loadKyoboRealtimeSnapshot() {
  const now = Date.now();

  if (kyoboRealtimeSnapshot && kyoboRealtimeSnapshot.expiresAt > now) {
    return kyoboRealtimeSnapshot.promise;
  }

  const entry = { expiresAt: now + KYOBO_REALTIME_SNAPSHOT_TTL_MS };
  entry.promise = requestKyoboRealtimeSnapshot().catch((error) => {
    if (kyoboRealtimeSnapshot === entry) {
      kyoboRealtimeSnapshot = null;
    }

    throw error;
  });
  kyoboRealtimeSnapshot = entry;

  return entry.promise;
}

function fetchKyoboCategoryList(period, categoryCode) {
  return fetchKyoboList(
    "online",
    {
      page: 1,
      per: RANK_LIMIT,
      period,
      dsplDvsnCode: "001",
      dsplTrgtDvsnCode: "004",
      saleCmdtClstCode: categoryCode
    },
    { limit: RANK_LIMIT }
  );
}

async function fetchKyoboRealtimeList(categoryCode = "") {
  const snapshot = await loadKyoboRealtimeSnapshot();
  const entries = categoryCode
    ? snapshot.entries.filter((entry) => entry.categoryCode === categoryCode)
    : snapshot.entries;

  return {
    items: dedupeByRank(entries.map((entry) => entry.item)).slice(0, RANK_LIMIT),
    sourceStamp: snapshot.sourceStamp
  };
}

function mapYes24Block(block) {
  const rank = toNumber(extract(block, /<em class="ico rank">(\d+)<\/em>/));
  const category = stripTags(extract(block, /<span class="gd_res">([\s\S]*?)<\/span>/));
  const title = stripTags(extract(block, /<a class="gd_name"[^>]*>([\s\S]*?)<\/a>/));

  // 서점 화면에 올라간 그대로를 보여 준다. 예전에는 "[도서]"가 아닌 항목을 버려서
  // 만화·잡지가 사라졌고, 그 자리 순위가 통째로 비어 우리 책의 상대 위치까지
  // 어긋났다(실시간 100위 중 75개만 표시됨). 카테고리는 버리지 말고 메타로 남긴다.
  if (!rank || !title) {
    return null;
  }

  const link = normalizeUrl(
    extract(block, /<a class="gd_name" href="([^"]+)"/),
    "https://www.yes24.com"
  );
  const author = stripTags(
    extract(block, /<span class="authPub info_auth"[^>]*>([\s\S]*?)<\/span>/)
  );
  const publisher = stripTags(
    extract(block, /<span class="authPub info_pub"[^>]*>([\s\S]*?)<\/span>/)
  );
  const publishedAt = stripTags(
    extract(block, /<span class="authPub info_date">([\s\S]*?)<\/span>/)
  );
  const salePrice = toNumber(
    extract(block, /<strong class="txt_num"><em class="yes_b">([\d,]+)<\/em>원<\/strong>/)
  );

  return {
    rank,
    title,
    meta: makeMeta([author, publisher, publishedAt]),
    secondary: salePrice ? `${formatNumber(salePrice)}원` : "",
    publisher,
    // 예스24 목록은 "2025년 10월"처럼 월까지만 주는 경우가 있다. 없는 일자를
    // 1일로 채우면 교보가 준 실제 일자를 덮어쓸 수 있다.
    publishedAt: normalizePublishedAtLoose(publishedAt),
    link,
    image: normalizeUrl(
      extract(block, /<img[^>]+data-original="([^"]+)"/) ||
        extract(block, /<img[^>]+src="([^"]+)"/),
      "https://image.yes24.com"
    )
  };
}

async function fetchYes24List(url, options = {}) {
  const limit = options.limit || STANDARD_LIMIT;
  const pages = options.pages || 1;
  const htmlPages = await Promise.all(
    Array.from({ length: pages }, (_, index) =>
      fetchText(makeYes24PageUrl(url, index + 1), {
        accept: "text/html,application/xhtml+xml"
      })
    )
  );
  const perPage = htmlPages.map((html) =>
    html.split(/<li class="[^"]*" data-goods-no="/).slice(1)
  );

  // 서점이 "지금 이 목록에 책이 없다"고 답했다(isYes24NoProducts). 정말로 빌 수 있는 목록
  // (분야 실시간 — options.allowEmpty)만 빈 목록으로 받는다. 화면도 서점처럼 비어 보인다.
  // 종합 실시간·일간·주간은 빌 일이 없으므로 이 답도 그대로 실패로 친다.
  //
  // 기준 시각은 비워 둔다. 빈 쪽에는 "지금 시각 기준"이 찍혀 종합 실시간의 기준(한 시간
  // 전)과 달라지는데, 그러면 서점 따라가기(followDueReason 의 behind)가 이 목록을 뒤처진
  // 것으로 보고 2분마다 다시 받는다. 비워 두면 다른 목록처럼 종합이 바뀔 때만 다시 받는다.
  if (options.allowEmpty && perPage[0] && perPage[0].length === 0 && isYes24NoProducts(htmlPages[0])) {
    return { items: [], sourceStamp: "", warning: "", incomplete: null };
  }

  assertFirstPageParsed("예스24", url, perPage);

  const joined = joinYes24Pages(
    perPage.map((blocks) => blocks.map(mapYes24Block).filter(Boolean))
  );
  const items = dedupeByRank(joined.items).slice(0, limit);
  let sourceStamp = parseYes24Stamp(htmlPages[0]);

  // 주별 목록은 실시간·일별과 달리 "기준" 문구를 적지 않는다. 주 범위는 주 선택
  // 목록에만 있어서 한 번 더 물어본다. 여기가 실패해도 순위는 멀쩡하므로
  // 스탬프만 비워 두고 넘어간다.
  if (!sourceStamp && url.includes(YES24_PERIOD_PATHS.weekly)) {
    sourceStamp = await resolveYes24WeekStamp(url).catch((error) => {
      console.error("[yes24] 주 범위 확인 실패:", error);
      return "";
    });
  }

  // 일별 목록은 "기준" 문구 대신 날짜 선택 상자에 그 목록의 날짜가 있다.
  if (!sourceStamp && url.includes(YES24_PERIOD_PATHS.daily)) {
    sourceStamp = parseYes24DayStamp(htmlPages[0]);
  }

  return {
    items,
    sourceStamp,
    // 1쪽만 온 것(cut)은 그 자체로는 경고가 아니다 — 원래 24권뿐인 목록일 수 있다.
    // 직전보다 줄었는지는 loadSource 가 견줘 보고 정한다(findHoldReason).
    warning:
      describeRankGap(items, perPage) ||
      (joined.incomplete && joined.incomplete.kind === "hole" ? joined.incomplete.message : ""),
    incomplete: joined.incomplete
  };
}

// 쪽마다 받은 항목을 한 목록으로 잇는다. 앞쪽에서 이어지는 쪽만 붙이고, 그렇게 이은
// 목록이 끊긴 것으로 보이면 incomplete 에 어떻게 끊겼는지를 적는다.
//
// 예스24는 "그 날짜의 그 쪽"에 내줄 것이 없으면 빈 쪽을 주지 않는다. 전날 목록의
// 1쪽(1~24위)을 대신 준다. 2026-12-03 에 받아서 확인했다:
//   - 인물 일간(45권)은 2쪽이 25~45위, 3·4쪽이 다시 1~24위였고, 그 24권은 전날
//     (saleDts=2026-12-01) 인물 일간 1쪽과 순위·책이 24/24 같았다.
//   - 아직 집계 전인 오늘 날짜를 saleDts 로 넣으면 어느 쪽을 물어도 어제 목록 1쪽이 왔다.
// 이걸 모르고 받은 쪽을 전부 이어 붙였더니 두 가지가 틀렸다.
//
// 1) 100권이 안 되는 목록 뒤에 전날 1~24위가 덧붙었다. 인물 일간은 45권인데 69권으로
//    저장돼 있었고, 뒤 24권은 순위가 1위부터 다시 시작했다. 그래서 순위가 앞쪽에서
//    이어지지 않는 쪽은 목록의 끝으로 보고 버린다.
//
// 2) 새벽에 새 날짜 집계가 아직 없을 때는 모든 쪽이 전날 1쪽이라, 목록이 24위에서 끝난
//    것으로 읽혔다. 매일 03시 전수 수집이 이 시간에 걸려(예스24 쪽은 늦어도 02:29 부터,
//    04:56 에는 끝나 있었다) 일간 목록 28개가 24위까지만 저장됐고, 다음 전수 수집(대개
//    09시)까지 25~100위 책이 "100위 밖"이었다가 NEW 를 달고 돌아왔다. 순위 이력으로 세어
//    보니 2026-11-13 부터 12-03 까지 하루도 빠지지 않았다. 1위부터 시작하는 목록이라
//    describeRankGap 은 아무 말도 하지 않았다 — "항목이 적은 성공"이었다.
//
// 2)는 정확히 24권인 목록과 생김새가 같다(1쪽이 꽉 차고 2쪽부터 이어지지 않는다).
// 그래서 여기서는 그 사실만 적어 두고(cut), 직전보다 줄었을 때만 loadSource 가 직전
// 목록을 붙든다. 48·72·96권에서 끝나는 것은 끊긴 것으로 보지 않는다 — 그런 목록은 흔하다.
// (끊긴 흔적 없이 직전의 절반 이하로 준 경우는 findHoldReason 이 따로 본다.)
//
//   cut   1쪽은 꽉 찼는데 2쪽부터 이어지지 않았다.
//   hole  가운데 쪽이 이어지지 않았는데 그 뒤 쪽은 이어졌다(한 쪽만 못 받았다).
function joinYes24Pages(parsedPages) {
  const items = [];
  let reached = 0;
  let lastPage = 0;
  let lastSize = 0;
  let gapPage = 0;
  let hole = null;

  parsedPages.forEach((page, index) => {
    const continues = page.length > 0 && page.every((item) => item.rank > reached);

    if (!continues) {
      gapPage = gapPage || index + 1;
      return;
    }

    if (gapPage && !hole) {
      hole = { page: gapPage, after: reached };
    }

    items.push(...page);
    reached = page.reduce((max, item) => Math.max(max, item.rank), reached);
    lastPage = index + 1;
    lastSize = page.length;
  });

  let incomplete = null;

  if (hole) {
    incomplete = {
      kind: "hole",
      message: `예스24 ${hole.page}쪽을 받지 못해 ${hole.after}위 다음 순위가 빠졌습니다.`
    };
  } else if (parsedPages.length > 1 && lastPage === 1 && lastSize >= YES24_PAGE_SIZE) {
    incomplete = {
      kind: "cut",
      message: `예스24가 1쪽(${reached}위까지)만 내줬습니다.`
    };
  }

  return { items, incomplete };
}

// 방금 받은 목록을 싣지 않고 직전 목록을 붙들어야 하면 그 이유를 글로 돌려준다.
// 붙들 일이 없으면 null.
//
// 붙드는 경우는 둘이다. 둘 다 "직전보다 줄었다"가 먼저다.
//
// 1) 받은 쪽에서 끊긴 흔적이 보였다(result.incomplete — joinYes24Pages 의 cut·hole).
//    한 권이라도 줄었으면 붙든다.
//
// 2) 끊긴 흔적은 없는데 고정 목록(일간·주간·월간…)이 직전의 절반 이하로 줄었다.
//    서점이 "항목이 적은 성공"을 내주는 길은 1) 말고도 있다. 알라딘은 한 쪽을 빈 200 으로
//    내준 적이 있는데, 첫 쪽이 빈 것은 assertFirstPageParsed 가 막아도 둘째 쪽이 비면
//    1~50위만 남은 목록이 멀쩡한 성공으로 들어온다. 우리가 아직 모르는 꼴도 있을 것이다.
//    그때마다 책이 "100위 밖"으로 사라졌다가 NEW 를 달고 돌아오는 것을 막는다.
//    2026-12-03 에 세어 보니 고정 목록 175개 중 173개가 100권이고 나머지는 45권·47권
//    이었다 — 100권짜리가 하루 만에 50권이 되는 일은 서점 쪽 사정으로는 없다.
//    실시간 목록은 넣지 않는다. 한 시간 안에 다시 받으므로 틀려도 금방 고쳐지고,
//    붙들었다가 "실시간"이 몇 시간 묵는 쪽이 더 나쁘다.
//
// 붙들지 않는 경우:
// - 직전 값이 없다. 견줄 것이 없으니 받은 만큼이라도 싣는다.
// - 줄지 않았다. 서점 목록이 원래 그만큼인 것이다.
// - 온전히 받은 지 INCOMPLETE_HOLD_LIMIT_MS 가 넘었다. 일시적인 것이 아니다 — 작은
//   분야가 정말로 24권이 된 날이 여기에 해당한다.
//   (붙드는 동안 checkedAt 을 건드리지 않으므로 이 값이 "마지막으로 온전히 받은 시각"이다.
//   프로세스가 새로 떠도 저장된 행에서 그대로 읽힌다.)
//
// 이유 글에는 목록마다 다른 숫자를 넣지 않는다. 수집기 로그와 슬랙 알림이 이 글로
// 목록을 묶는다(scripts/collector.js "보류").
function findHoldReason(definition, result, previous, nowMs) {
  if (!result || !previous || !Array.isArray(previous.items)) {
    return null;
  }

  const before = previous.items.length;
  const after = (result.items || []).length;

  if (before <= after) {
    return null;
  }

  const lastComplete = Date.parse(previous.checkedAt || "");

  if (!Number.isFinite(lastComplete) || nowMs - lastComplete > INCOMPLETE_HOLD_LIMIT_MS) {
    return null;
  }

  if (result.incomplete) {
    return result.incomplete.message;
  }

  const fixedList = Boolean(definition) && definition.realtime !== true && definition.derived !== true;

  if (fixedList && before >= SHRINK_MIN_ITEMS && after * 2 <= before) {
    return "받은 목록이 직전의 절반 이하로 줄었습니다.";
  }

  return null;
}

// 예스24는 순위 기준을 페이지에 직접 적는다. 실시간은 "2026.08.12 11:00 기준",
// 주간(종합)은 "2026.08.05 ~ 2026.08.11 기준". 그대로 가져와야 우리 수집 시각과
// 서점의 집계 기준을 구분해 보여 줄 수 있다.
function parseYes24Stamp(html) {
  if (!html) {
    return "";
  }

  const text = stripTags(html);

  const range = text.match(
    /(20\d{2}\s*[.\-/]\s*\d{1,2}\s*[.\-/]\s*\d{1,2})\s*~\s*(20\d{2}\s*[.\-/]\s*\d{1,2}\s*[.\-/]\s*\d{1,2})\s*기준/
  );
  if (range) {
    return `${range[1].replace(/\s+/g, "")} ~ ${range[2].replace(/\s+/g, "")}`;
  }

  const stamp = text.match(
    /(20\d{2}\s*[.\-/]\s*\d{1,2}\s*[.\-/]\s*\d{1,2})\s*(\d{1,2}:\d{2})?\s*기준/
  );
  if (stamp) {
    return [stamp[1].replace(/\s+/g, ""), stamp[2] || ""].filter(Boolean).join(" ");
  }

  return "";
}

// 일별 목록이 어느 날짜의 집계인지. 페이지의 연·월·일 선택 상자에서 고른 값을 읽는다.
//
// 이 상자에는 집계가 끝난 날짜만 들어 있다. 2026-12-03 낮에 확인했다 — 기본 주소는
// 12월 2일이 골라져 있었고, 아직 집계 전인 12월 3일을 saleDts 로 물어도 12월 2일이
// 골라진 채 12월 2일 목록이 왔다(일 선택지는 2일·1일뿐). 그래서 이 값이 바뀌었다는
// 것은 서점이 새 날짜 집계를 올렸다는 뜻이고, 분야 목록의 값이 종합 목록과 다르면
// 그 분야는 아직 옛 날짜다(followDueReason).
function parseYes24DayStamp(html) {
  if (!html) {
    return "";
  }

  const pick = (id) => {
    const select = html.match(new RegExp(`<select id="${id}"[\\s\\S]*?</select>`));
    const chosen = select ? select[0].match(/<option value="(\d+)"\s*selected/) : null;

    return chosen ? chosen[1] : "";
  };
  const year = pick("scope_year");
  const month = pick("scope_month");
  const day = pick("scope_day");

  if (!year || !month || !day) {
    return "";
  }

  return `${year}.${month.padStart(2, "0")}.${day.padStart(2, "0")}`;
}

// 주별 목록의 주 선택 상자를 내려주는 AJAX 응답. option의 value가 주번호,
// 라벨이 그 주의 날짜 범위다. 주 범위는 분야와 무관하게 같으므로 국내도서(001)
// 하나만 물어본다.
function makeYes24WeekScopeUrl(saleYear) {
  return (
    "https://www.yes24.com/product/category/BestSellerContents?categoryNumber=001" +
    `&bestType=WEEK_BESTSELLER&type=week&saleYear=${saleYear}&weekNo=0&pageNumber=1&pageSize=24`
  );
}

// 주번호는 연도별로 1부터 다시 세지 않고 계속 누적된다(1181 = 2026.08.10~16).
// 그래서 날짜로 계산할 수 없고 이 목록에서 찾아야 한다.
async function fetchYes24Weeks(saleYear) {
  const html = await fetchText(makeYes24WeekScopeUrl(saleYear), {
    accept: "text/html,application/xhtml+xml"
  });
  const optionsHtml = extract(
    html,
    /<select[^>]*id="scope_week"[^>]*>([\s\S]*?)<\/select>/i
  );

  return [...optionsHtml.matchAll(/<option([^>]*)>([\s\S]*?)<\/option>/gi)]
    .map((match) => {
      const weekNo = toNumber(extract(match[1], /value="(\d+)"/));
      const range = stripTags(match[2]).match(
        /(\d{1,2})월\s*(\d{1,2})일\s*~\s*(\d{1,2})월\s*(\d{1,2})일/
      );

      if (!weekNo || !range) {
        return null;
      }

      // 라벨에는 연도가 없다. 목록에는 saleYear 안에서 끝나는 주만 담기므로
      // (2026 목록의 마지막이 "12월 29일 ~ 01월 04일") 종료일이 saleYear이고,
      // 시작 월이 종료 월보다 크면 시작일만 전년이다.
      const endYear = Number(saleYear);
      const startYear = Number(range[1]) > Number(range[3]) ? endYear - 1 : endYear;

      return {
        weekNo,
        saleYear: endYear,
        // 서점이 현재 기준으로 선택해 둔 주. 날짜를 안 줄 때 쓰는 값이다.
        selected: /\sselected/i.test(match[1]),
        start: toCompactDate(startYear, range[1], range[2]),
        end: toCompactDate(endYear, range[3], range[4])
      };
    })
    .filter(Boolean);
}

// 주간 목록이 6개(종합 + 분야 5)라 갱신마다 같은 응답을 여섯 번 받게 된다.
// 교보 실시간 스냅샷과 같은 방식으로 한 번만 받아 나눠 쓴다.
const yes24WeekCache = new Map();

function loadYes24Weeks(saleYear) {
  const now = Date.now();
  const cached = yes24WeekCache.get(saleYear);

  if (cached && cached.expiresAt > now) {
    return cached.promise;
  }

  const entry = { expiresAt: now + STANDARD_REFRESH_MS };
  entry.promise = fetchYes24Weeks(saleYear).catch((error) => {
    if (yes24WeekCache.get(saleYear) === entry) {
      yes24WeekCache.delete(saleYear);
    }

    throw error;
  });
  yes24WeekCache.set(saleYear, entry);

  return entry.promise;
}

function formatYes24WeekStamp(week) {
  if (!week) {
    return "";
  }

  return `${formatCompactDate(week.start)} ~ ${formatCompactDate(week.end)}`;
}

// 목록 URL에 주번호가 있으면 그 주가, 없으면 서점이 골라 둔 주가 기준이다.
async function resolveYes24WeekStamp(url) {
  const target = new URL(url);
  const weekNo = toNumber(target.searchParams.get("weekNo"));
  const saleYear =
    toNumber(target.searchParams.get("saleYear")) || new Date().getFullYear();
  const weeks = await loadYes24Weeks(saleYear);

  return formatYes24WeekStamp(
    weekNo
      ? weeks.find((week) => week.weekNo === weekNo)
      : weeks.find((week) => week.selected)
  );
}

function parseAladinPublisher(authorLine) {
  const text = stripTags(authorLine);
  if (!text) {
    return "";
  }

  const parts = text
    .split("·")
    .map((part) => part.trim())
    .filter(Boolean);

  return parts.length >= 2 ? parts[1] : "";
}

function mapAladinBlock(block) {
  const rank = toNumber(
    extract(block, /<div style="text-align: center;">\s*(\d+)\.\s*<\/div>/)
  );
  const category = stripTags(
    extract(block, /<span class="tit_category">([\s\S]*?)<\/span>/)
  );
  const title = stripTags(
    extract(block, /<a [^>]*class="bo3"[^>]*>([\s\S]*?)<\/a>/)
  );

  // 예스24와 같은 이유로 카테고리 제외를 걷어냈다. 알라딘 순위에는 굿즈·음반이
  // 섞여 있지만, 그것도 서점이 그 순위에 올려 둔 것이다. 빼 버리면 우리 순위가
  // 서점 화면과 어긋난다.
  if (!rank || !title) {
    return null;
  }

  const lines = [...block.matchAll(/<li>([\s\S]*?)<\/li>/g)].map((match) => match[1]);
  const authorLine =
    lines.find(
      (line) => /\|\s*\d{4}년/.test(line) || /PublisherSearch=/.test(line)
    ) ||
    "";
  const priceLine =
    lines.find((line) => line.includes('class="ss_p2"') || line.includes("원 →")) || "";
  const statsLine =
    lines.find((line) => line.includes("sales_point") || line.includes("세일즈포인트")) ||
    "";
  const price = stripTags(
    extract(priceLine, /<span class="ss_p2"[^>]*><em>([\s\S]*?)<\/em><\/span>/)
  );
  const salesPoint = stripTags(
    extract(statsLine, /<span class="sales_point">\s*([^<]+)\s*<\/span>/)
  );
  const publisher = parseAladinPublisher(authorLine);

  return {
    rank,
    title,
    meta: stripTags(authorLine),
    secondary: makeMeta([
      price,
      salesPoint ? `세일즈포인트 ${salesPoint}` : ""
    ]),
    publisher,
    // 알라딘 목록도 월까지만 주는 경우가 있다 — 위 예스24와 같은 이유.
    publishedAt: normalizePublishedAtLoose(stripTags(authorLine)),
    link: normalizeUrl(
      extract(block, /<a href="([^"]+)" class="bo3">/),
      "https://www.aladin.co.kr"
    ),
    image: normalizeUrl(
      extract(block, /<img[^>]+src="([^"]+)"[^>]+class="[^"]*i_cover[^"]*"/i) ||
        extract(block, /<img[^>]+class="[^"]*i_cover[^"]*"[^>]+src="([^"]+)"/i) ||
        extract(block, /class="front_cover i_cover"[^>]*src="([^"]+)"/) ||
        extract(block, /<img src="([^"]+)" class="front_cover/i),
      "https://image.aladin.co.kr"
    )
  };
}

async function fetchAladinList(url, options = {}) {
  const limit = options.limit || STANDARD_LIMIT;
  const pages = options.pages || 1;
  const htmlPages = await Promise.all(
    Array.from({ length: pages }, (_, index) =>
      fetchText(makeAladinPageUrl(url, index + 1), {
        accept: "text/html,application/xhtml+xml"
      })
    )
  );
  const perPage = htmlPages.map((html) => html.split(/<div class="ss_book_box"[^>]*>/).slice(1));
  assertFirstPageParsed("알라딘", url, perPage);

  const blocks = perPage.flat();
  const items = dedupeByRank(blocks.map(mapAladinBlock).filter(Boolean)).slice(0, limit);

  return {
    items,
    sourceStamp: "",
    warning: describeRankGap(items, perPage)
  };
}

// 알라딘 출판사 검색 결과는 "2026년 8월"까지만 준다. normalizePublishedAt은
// 없는 일자를 1일로 채우므로, 그대로 쓰면 "2026.08.01" 같은 없는 날짜를 만든다.
// 월까지만 아는 경우는 YYYY-MM으로 남겨 정밀도를 속이지 않는다.
function normalizePublishedAtLoose(value) {
  const text = String(value || "").trim();

  if (!text) {
    return "";
  }

  const hasDay = /(\d{4})\s*(?:[.\-/]|년)\s*(\d{1,2})\s*(?:[.\-/]|월)\s*(\d{1,2})/.test(text) ||
    /\b\d{8}\b/.test(text);

  if (hasDay) {
    return normalizePublishedAt(text);
  }

  const monthOnly = text.match(/(\d{4})\s*(?:[.\-/]|년)\s*(\d{1,2})/);
  if (!monthOnly) {
    return "";
  }

  const month = Number(monthOnly[2]);
  if (month < 1 || month > 12) {
    return "";
  }

  return `${monthOnly[1]}-${String(month).padStart(2, "0")}`;
}

function hasFullDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || ""));
}

// 상품 페이지에는 schema.org datePublished가 있어 정확한 일자를 준다.
async function fetchAladinPublishedAt(link) {
  const itemId = extractStoreItemId("aladin", link);

  if (!itemId) {
    return "";
  }

  const html = await fetchText(
    `https://www.aladin.co.kr/shop/wproduct.aspx?ItemId=${itemId}`,
    { accept: "text/html,application/xhtml+xml" }
  );

  return normalizePublishedAt(extract(html, /datePublished"?\s*content="([^"]+)"/i));
}

// 검색으로는 찾을 수 없어 사람이 직접 지정한 교보 상품 링크.
//
// 출간 전 도서가 그렇다. "읽는 인간"(상상스퀘어, 2026.09.30)은 교보 검색 결과에
// 아예 나오지 않아서, 아래 제목 대조가 검색 첫 쪽에 있던 "읽는 인간 리터러시를
// 경험하라"(2021, 다른 출판사)를 같은 책으로 집었다. 제목 앞부분이 같으면
// 부분일치에 걸리기 때문이다. 링크가 비는 것도 아니고 그럴듯한 남의 책으로
// 채워져서 화면만 봐서는 틀린 줄 모른다.
const KYOBO_LINK_OVERRIDES = new Map(
  [["읽는 인간", "https://product.kyobobook.co.kr/detail/S000221327640"]].map(
    ([title, link]) => [normalizeTitleKey(title), link]
  )
);

// 순위권 밖 도서는 교보 베스트셀러 API에 없으므로 상품 링크를 검색으로 찾는다.
// 검색 결과에는 pid와 제목이 붙어 있어(data-kbbfn-*) 동명 도서·다른 판본을
// 집지 않도록 제목을 대조할 수 있다.
async function fetchKyoboProductLink(title) {
  const key = normalizeTitleKey(title);

  if (!key) {
    return "";
  }

  const override = KYOBO_LINK_OVERRIDES.get(key);

  if (override) {
    return override;
  }

  const html = await fetchText(
    `https://search.kyobobook.co.kr/search?keyword=${encodeURIComponent(title)}&target=total`,
    { accept: "text/html,application/xhtml+xml" }
  );

  const pattern = /data-kbbfn-pid="([^"]+)"[^>]*(?:[^>]*>)?[\s\S]{0,400}?data-kbbfn-title="([^"]+)"/g;
  const candidates = [];
  let match;

  while ((match = pattern.exec(html))) {
    const candidate = normalizeTitleKey(match[2]);

    if (candidate) {
      candidates.push({ key: candidate, pid: match[1] });
    }
  }

  // 제목이 그대로 같은 것이 있으면 그것이 답이다. 부분일치는 부제·판형이 붙어
  // 제목이 늘어난 경우를 잡으려고 둔 것인데, 검색 순서가 앞선다는 이유만으로
  // 남의 책을 먼저 집을 수 있어 정확히 같은 것을 먼저 훑는다.
  const exact = candidates.find((entry) => entry.key === key);
  const loose =
    exact || candidates.find((entry) => entry.key.includes(key) || key.includes(entry.key));

  return loose ? `https://product.kyobobook.co.kr/detail/${loose.pid}` : "";
}

// 카탈로그 한 권을 정확한 출간일 + 교보 링크로 채운다. 개별 실패는 삼킨다 —
// 보강이 안 되면 검색 페이지에서 얻은 월 단위 값으로 남는다.
async function enrichCatalogBook(book) {
  const [published, kyoboLink] = await Promise.all([
    fetchAladinPublishedAt(book.link).catch(() => ""),
    fetchKyoboProductLink(book.title).catch(() => "")
  ]);

  return {
    ...book,
    publishedAt: hasFullDate(published) ? published : book.publishedAt,
    kyoboLink: kyoboLink || book.kyoboLink || ""
  };
}

function makePublisherCatalogUrl(page = 1) {
  const url = new URL("https://www.aladin.co.kr/search/wsearchresult.aspx");
  url.searchParams.set("SearchTarget", "Book");
  url.searchParams.set("KeyPublisher", WATCH_PUBLISHER_NAME);
  url.searchParams.set("SortOrder", "5");
  url.searchParams.set("ViewRowCount", String(FOCUS_CATALOG_PAGE_SIZE));
  url.searchParams.set("ViewType", "Detail");

  if (page > 1) {
    url.searchParams.set("page", String(page));
  }

  return url.toString();
}

function mapPublisherCatalogBlock(block) {
  const title = stripTags(extract(block, /<a [^>]*class="bo3"[^>]*>([\s\S]*?)<\/a>/));
  const publisherLine = block.match(
    /PublisherSearch=[^"']*"[^>]*>([\s\S]*?)<\/A>\s*\|\s*([^<]+)/i
  );

  if (!title || !publisherLine || !isWatchedPublisher(stripTags(publisherLine[1]))) {
    return null;
  }

  return {
    title,
    publishedAt: normalizePublishedAtLoose(stripTags(publisherLine[2])),
    link: normalizeUrl(
      extract(block, /<a href="([^"]*wproduct\.aspx\?ItemId=\d+)"/),
      "https://www.aladin.co.kr"
    ),
    kyoboLink: ""
  };
}

async function fetchPublisherCatalog() {
  // 알라딘 검색은 SortOrder=5 로도 쪽 안에서 출간일이 딱 정렬돼 오지 않는다
  // (같은 쪽에 2025년 9월과 12월이 섞여 있었다). 그래서 "오래된 쪽이 나오면
  // 멈추기"가 아니라 정해진 쪽수를 다 받고, 날짜 하한은 그 뒤에 적용한다.
  const pages = await Promise.all(
    Array.from({ length: FOCUS_CATALOG_PAGES }, (_, index) =>
      fetchText(makePublisherCatalogUrl(index + 1), {
        accept: "text/html,application/xhtml+xml"
      }).catch((error) => {
        // 뒤쪽 한 쪽이 실패해도 앞쪽으로 화면을 세운다. 여기서 던지면
        // 첫 화면이 통째로 빈다.
        console.error(`[catalog] ${index + 1}쪽 실패:`, error.message);
        return "";
      })
    )
  );

  const seen = new Set();
  const books = pages
    .flatMap((html) => html.split(/<div class="ss_book_box"[^>]*>/).slice(1))
    .map(mapPublisherCatalogBlock)
    .filter(Boolean)
    .filter((book) => {
      const key = normalizeTitleKey(book.title);

      if (seen.has(key)) {
        return false;
      }

      seen.add(key);
      return true;
    });

  if (!books.length) {
    throw new Error(`${WATCH_PUBLISHER_NAME} 도서 목록을 찾지 못했습니다.`);
  }

  // 출간일을 모르는 책은 남긴다. 검색 페이지가 날짜를 못 준 것일 뿐이고,
  // 보강에서 채워지는 경우가 있다 — 모른다는 이유로 빼면 조용히 사라진다.
  const shortlist = books
    .filter(
      (book) => !book.publishedAt || String(book.publishedAt) >= FOCUS_CATALOG_SINCE
    )
    .sort((a, b) => String(b.publishedAt).localeCompare(String(a.publishedAt)))
    .slice(0, FOCUS_CATALOG_LIMIT);

  console.log(
    `[catalog] ${books.length}종 중 ${FOCUS_CATALOG_SINCE} 이후 ${shortlist.length}종`
  );

  // 보강은 6시간 TTL 뒤에서만 돌고, fetchText가 호스트당 4개로 조절하므로
  // 한 번에 몰아 보내도 서점에 부담이 되지 않는다.
  return Promise.all(shortlist.map((book) => enrichCatalogBook(book)));
}

let publisherCatalogCache = null;

async function loadPublisherCatalog(options = {}) {
  const now = Date.now();

  if (!options.force && publisherCatalogCache && publisherCatalogCache.expiresAt > now) {
    return publisherCatalogCache.books;
  }

  // 알라딘을 맡지 않은 쪽(Actions)은 알라딘 검색에 가지 않는다. PC 가 남긴 목록을 읽는다.
  if (!ownsStore(CATALOG_STORE_ID)) {
    const persisted = await readPersistedSource(FOCUS_CATALOG_ID).catch(() => null);

    if (persisted && Array.isArray(persisted.payload.items) && persisted.payload.items.length) {
      publisherCatalogCache = { books: persisted.payload.items, expiresAt: foreignExpiresAt(now) };
      return publisherCatalogCache.books;
    }

    if (publisherCatalogCache) {
      return publisherCatalogCache.books;
    }

    return FOCUS_BOOK_TITLES.map((title) => ({ title, publishedAt: "", link: "" }));
  }

  try {
    const books = await fetchPublisherCatalog();
    publisherCatalogCache = { books, expiresAt: now + FOCUS_CATALOG_TTL_MS };
    await writePersistedSource(
      FOCUS_CATALOG_ID,
      { items: books },
      publisherCatalogCache.expiresAt
    );
    return books;
  } catch (error) {
    console.error("[catalog] 신간 목록 수집 실패:", error);
    const retryAt = now + FOCUS_CATALOG_RETRY_MS;

    if (publisherCatalogCache) {
      publisherCatalogCache = { ...publisherCatalogCache, expiresAt: retryAt };
      return publisherCatalogCache.books;
    }

    const persisted = await readPersistedSource(FOCUS_CATALOG_ID);
    const books = persisted
      ? persisted.payload.items
      : FOCUS_BOOK_TITLES.map((title) => ({ title, publishedAt: "", link: "" }));

    publisherCatalogCache = { books, expiresAt: retryAt };
    return books;
  }
}

// 목록의 모든 책에 "그 책이 실제로 놓인 순위 페이지 위치" 링크를 붙인다. 상품 상세로
// 보내면 몇 위였는지가 사라지므로, 순위를 확인하러 온 사람에겐 목록 위치가 맞다.
// 서점 파서는 sourceUrl을 모르기 때문에 목록 단위인 여기서 계산한다.
function attachListUrls(definition, items) {
  if (!definition.sourceUrl) {
    return items;
  }

  return items.map((item) => ({
    ...item,
    listUrl: buildRankListUrl(
      definition.storeId,
      definition.sourceUrl,
      item.rank,
      item.link,
      item.title
    )
  }));
}

// 순위가 그대로면 "우리 수집" 시각도 그대로 둔다.
//
// 전수 수집이 한 번 더 긁었다는 이유로 시각이 지금으로 당겨지면, 화면은 방금 바뀐
// 값이라고 말하고 "우리 지연"도 그만큼 부풀어 오른다 — 교보가 10:00 기준을 내주는
// 동안 10:54 에 다시 긁었더니 54분 늦은 것으로 빨갛게 찍혔다. 늦은 게 아니라
// 서점이 새로 올린 것이 없었을 뿐이다.
//
// 그래서 updatedAt 은 "이 값이 우리 것이 된 시각", checkedAt 은 "마지막으로 서점을
// 열어 확인한 시각"으로 나눈다. 앞의 값이 서점 기준과 견줄 수 있는 값이고, 뒤의
// 값이 수집이 돌고 있음을 보여 준다.
// "이 목록이 바뀌었나"는 순위 전체로 본다. rankingFingerprint 를 쓰면 안 된다 —
// 그쪽은 서점이 적어 준 기준 시각을 우선 보는데, 그건 실시간 탐지용이다.
//
// 주간 기준은 일주일 내내 "2026.09 1주" 로 같다. 그 값으로 견주면 주 안에서
// 목록이 아무리 움직여도 "안 바뀌었다"가 되어 수집 시각이 얼어붙는다. 실제로
// 교보 주간·월간이 9월 10일에 멈춘 채로 엿새를 갔다. 내용은 매번 새로 받아
// 와서 서점과 똑같았는데(상위 10권 10/10 일치), 화면의 "우리 수집"만 엿새 전을
// 가리켜 수집이 죽은 것처럼 보였다.
function rankingContentKey(payload) {
  if (!payload) {
    return "";
  }

  const items = (payload.items || []).map((item) => `${item.rank}:${item.title}`).join("|");

  return `${payload.sourceStamp || ""}#${items}`;
}

function sameRanking(previous, draft) {
  if (!previous) {
    return false;
  }

  const before = rankingContentKey(previous);

  return Boolean(before) && before === rankingContentKey(draft);
}

// 이 목록에서 상상스퀘어 책이 어디에 있는지만 줄인 값. 목록 행에 같이 저장한다.
//
// 스냅샷(첫 화면 카드)에는 분야 목록의 항목이 실리지 않고 상상스퀘어 책의 순위만
// 실린다. 그래서 분야 목록이 바뀌었어도 이 값이 그대로면 스냅샷을 다시 쓸 일이 없다
// — 다시 쓰면 ▲▼ 의 비교 기준만 방금으로 당겨진다. 서점을 자주 따라가게 되면서
// (followStores) 분야 목록이 바뀌는 회차가 많아져, 그때마다 스냅샷을 다시 쓰지 않으려고
// 둔다. 어떤 책도 없으면 "-" 다("" 는 이 값을 모르는 옛 행과 구분이 안 된다).
function focusKeyOf(items) {
  const key = (items || [])
    .filter((item) => isWatchedPublisher(item.publisher))
    .map((item) => `${item.rank}:${item.title}`)
    .join("|");

  return key || "-";
}

// 목록의 첫 쪽(예스24 1~24위, 알라딘 1~50위)만 줄인 값. 목록 행에 같이 저장한다.
//
// 서점이 새 집계를 올렸는지는 첫 쪽 한 장만 받아 이 값과 견주면 안다(probeFixedSentinel).
// 견줄 때마다 저장된 목록 전체(행 하나 50KB 안팎)를 읽지 않으려고 미리 줄여 둔다.
// 교보는 API 한 번이 목록 전체라 첫 쪽을 따로 볼 일이 없다.
const PROBE_RANKS = { yes24: YES24_PAGE_SIZE, aladin: 50 };

function probeKeyOf(storeId, items) {
  const upTo = PROBE_RANKS[storeId];

  if (!upTo) {
    return "";
  }

  const head = (items || [])
    .filter((item) => item.rank <= upTo)
    .map((item) => `${item.rank}:${item.title}`)
    .join("|");

  return crypto.createHash("sha1").update(head).digest("hex").slice(0, 16);
}

function buildPayload(definition, result, options = {}) {
  const now = new Date();
  const items = attachListUrls(definition, result.items);
  const previous = options.previous || null;
  const unchanged = sameRanking(previous, {
    sourceStamp: result.sourceStamp || "",
    items
  });
  const collectedAt = (unchanged && previous.updatedAt) || now.toISOString();

  return {
    id: definition.id,
    storeId: definition.storeId,
    name: definition.name,
    typeLabel: definition.typeLabel,
    group: definition.group || (definition.realtime ? "overall-realtime" : "standard"),
    categoryName: definition.categoryName || "",
    // 서점끼리 같은 분야를 짝지어 나란히 보여 주려면 화면도 이 키를 알아야 한다.
    groupKeys: definition.groupKeys || [],
    // 같은 (서점·기간) 자리에 목록이 둘 이상일 때 어느 쪽이 그 자리의 주인인지.
    primary: definition.primary === true,
    period: definition.period || "",
    periodLabel: definition.period ? PERIOD_LABELS[definition.period] : "",
    realtime: definition.realtime,
    paginate: definition.paginate !== false,
    derived: definition.derived === true,
    note: definition.note || "",
    sourceUrl: definition.sourceUrl,
    updatedAt: collectedAt,
    checkedAt: now.toISOString(),
    nextRefreshAt: new Date(nextRefreshFor(definition, now.getTime())).toISOString(),
    sourceStamp: result.sourceStamp || "",
    cadence: getStoreCadence(definition.storeId, definition.period, definition.realtime),
    itemCount: items.length,
    focusKey: focusKeyOf(items),
    probeKey: probeKeyOf(definition.storeId, items),
    items,
    warning: options.warning || result.warning || "",
    error: options.error || "",
    stale: Boolean(options.stale)
  };
}

// 다른 목록에서 파생된 목록은 같은 책을 같은 순위로 다시 담고 있으므로 집계에서 제외한다.
function getSourceLists(section) {
  return section.lists.filter((list) => !list.derived);
}

function buildFocusBooks(sections, catalog = []) {
  const booksByTitle = new Map(
    catalog.map((book) => [
      normalizeTitleKey(book.title),
      {
        title: book.title,
        publishedAt: book.publishedAt || "",
        link: book.link || "",
        kyoboLink: book.kyoboLink || "",
        appearances: []
      }
    ])
  );
  const catalogKeys = [...booksByTitle.keys()];

  sections.forEach((section) => {
    getSourceLists(section).forEach((list) => {
      list.items
        .filter((item) => isWatchedPublisher(item.publisher))
        .forEach((item) => {
          const key =
            findCatalogKey(item.title, catalogKeys) || normalizeTitleKey(item.title);

          if (!booksByTitle.has(key)) {
            booksByTitle.set(key, {
              title: item.title,
              publishedAt: "",
              link: "",
              kyoboLink: "",
              appearances: []
            });
          }

          booksByTitle.get(key).appearances.push({
            storeId: section.id,
            storeName: section.name,
            listId: list.id,
            listName: list.name,
            // buildPayload가 이미 항목마다 계산해 둔 값을 쓴다.
            listUrl: item.listUrl || "",
            group: list.group || "",
            categoryName: list.categoryName || "",
            // 한 책은 여러 분야에 동시에 오른다("AI, 신의 탄생 인간의 종말"은
            // 컴퓨터/모바일·과학·경제경영 셋). 카드가 그중 어느 분야를 말하는
            // 중인지 가리려면 화면도 분야 묶음 키를 알아야 한다. 없을 때는
            // 카드가 순위가 제일 좋은 분야를 집어 와서, 카드에 적힌 분야 이름과
            // 다른 분야의 순위를 나란히 보여 줬다.
            categoryGroupKeys: list.groupKeys || [],
            // 같은 자리에 목록이 둘일 때(교보 종합 주간 vs 온라인 주간) 주인 표시.
            primary: list.primary === true,
            // 서점이 밝힌 집계 기준("2026.09.09 11:00"). 실시간 순위를 누르면
            // 열리는 페이지는 "지금" 값이라 우리 숫자와 다를 수밖에 없는데,
            // 기준 시각을 같이 보여 주지 않으면 그게 오류로 읽힌다.
            sourceStamp: list.sourceStamp || "",
            // 카드의 칩 순서를 주간→일간→분야별→실시간으로 세우려면 화면도
            // 이 목록이 어느 기간인지 알아야 한다. 목록 이름만으로는 갈리지
            // 않는다 — 예스24 일간은 이름이 "일별 베스트셀러"다.
            period: list.period || "",
            realtime: Boolean(list.realtime),
            rank: item.rank,
            title: item.title,
            link: item.link,
            // The store's own product id is the most stable identity we have;
            // normalized titles shift when a store retitles an edition.
            storeItemId: extractStoreItemId(section.id, item.link),
            image: item.image,
            publisher: item.publisher || "",
            publishedAt: item.publishedAt || ""
          });
        });
    });
  });

  return [...booksByTitle.entries()]
    .map(([bookKey, book]) => {
      const appearances = book.appearances;
      const realtimeAppearances = appearances.filter((item) => item.realtime);
      const rankBasis = realtimeAppearances.length ? realtimeAppearances : appearances;
      const bestRank = rankBasis.length
        ? Math.min(...rankBasis.map((item) => item.rank).filter(Boolean))
        : null;
      // 서점 값 중 최댓값을 쓰면 재쇄·개정판 날짜가 초판을 덮는다. 출판사
      // 카탈로그에서 정확한 일자를 얻었으면 그게 이 책의 출간일이다.
      // 없을 때만 서점이 준 일자 중 가장 이른 것을 쓴다 — 늦은 값은
      // 재쇄일 가능성이 높다. 월까지만 아는 값은 마지막 수단으로 남긴다.
      const storeDates = appearances.map((item) => item.publishedAt).filter(Boolean);
      const storeFullDates = storeDates.filter(hasFullDate).sort();
      const latestPublishedAt = hasFullDate(book.publishedAt)
        ? book.publishedAt
        : storeFullDates[0] || [book.publishedAt, ...storeDates].filter(Boolean).sort()[0] || "";

      appearances.sort((a, b) => {
        if (a.realtime !== b.realtime) {
          return a.realtime ? -1 : 1;
        }

        return (a.rank || 9999) - (b.rank || 9999);
      });

      return {
        bookKey,
        title: book.title,
        // 첫 화면 맨 앞에 고정한 도서인지. 화면이 "주요 도서" 표시를 붙일 때
        // 쓴다 — 제목을 화면에서 다시 맞춰 보면 고정 목록이 두 곳에 생긴다.
        pinned: focusPinRank(book.title) < FOCUS_PINNED_KEYS.length,
        // 제목 클릭은 교보 상품 페이지로 보낸다. 카탈로그 보강에서 찾은 링크가
        // 1순위, 없으면 교보 순위에서 얻은 링크, 그다음이 다른 서점이다.
        link:
          book.kyoboLink ||
          appearances.find((item) => item.storeId === "kyobo" && item.link)?.link ||
          book.link ||
          appearances.find((item) => item.link)?.link ||
          "",
        bestRank,
        latestPublishedAt,
        appearanceCount: appearances.length,
        appearances
      };
    })
    .sort((a, b) => {
      // 고정 지정한 도서가 맨 앞. 지정한 순서를 그대로 지킨다 — 순위에 들었는지,
      // 언제 나왔는지와 무관하게 늘 같은 자리에 있어야 찾는 사람이 헤매지 않는다.
      const pinOrder = focusPinRank(a.title) - focusPinRank(b.title);

      if (pinOrder !== 0) {
        return pinOrder;
      }

      // 그 아래는 출간 최신순이 기본이다. 예전에는 "순위에 든 책"을 먼저 모으고
      // 그 안에서만 출간순을 적용해서, 신간이 아직 순위에 못 들었으면 순위권
      // 밖 도서 뒤로 밀려 첫 화면에서 사라졌다.
      const publishedOrder = String(b.latestPublishedAt || "").localeCompare(
        String(a.latestPublishedAt || "")
      );

      if (publishedOrder !== 0) {
        return publishedOrder;
      }

      if (a.bestRank !== b.bestRank) {
        return (a.bestRank || 9999) - (b.bestRank || 9999);
      }

      return a.title.localeCompare(b.title, "ko");
    });
}

// 화면이 분야 하나를 열 때 쓰는 경로. 메모리 캐시 → 저장된 스냅샷 순으로 보고,
// 둘 다 없을 때만 서점을 새로 긁는다. 서버리스는 요청마다 프로세스가 새로 뜨므로
// 저장된 스냅샷을 먼저 보지 않으면 분야를 누를 때마다 서점을 다시 긁게 된다.
//
// 이 프로세스가 직접 모으지 않는 서점의 목록은 메모리에 30초만 둔다. 예전에는 읽어 온
// 행을 그 행의 유효기간(일간·주간 6시간, 실시간 60분)까지 메모리에 뒀다. 수집기가 그사이
// 행을 새로 써도, 살아 있는 화면 서버(Vercel 인스턴스)는 옛 목록을 그대로 내줬다 —
// 수집은 맞는데 분야 화면만 서점과 다른 경우가 이렇게 생긴다.
const CLIENT_LIST_CACHE_MS = 15 * 1000;
const clientLists = new Map();

async function loadListForClient(id) {
  const definition = sourceById.get(id);
  const now = Date.now();
  const owned = Boolean(definition) && ownsStore(definition.storeId);

  if (owned) {
    // 직접 모으는 서점이면 메모리에 있는 것이 가장 새 값이다.
    const cached = cache.get(id);

    if (cached && cached.expiresAt > now) {
      return { ...cached.payload, cacheState: "hit" };
    }
  } else {
    const held = clientLists.get(id);

    if (held && now - held.readAt < CLIENT_LIST_CACHE_MS) {
      return { ...held.payload, cacheState: "hit" };
    }
  }

  const persisted = await readPersistedSource(id);

  if (persisted) {
    if (owned) {
      cache.set(id, persisted);
    } else {
      clientLists.set(id, { payload: persisted.payload, readAt: now });
    }

    return {
      ...persisted.payload,
      cacheState: persisted.expiresAt > now ? "persisted" : "persisted-stale"
    };
  }

  return loadSource(id);
}

// ── 맡지 않은 서점의 목록 ─────────────────────────────────────────────────
//
// 그 서점을 맡은 쪽이 남긴 행을 그대로 쓴다. 유효기간은 보지 않는다 — 맡은 쪽이
// 멈췄다면 화면에 그 행의 수집 시각이 그대로 드러나는 것이 맞다. 대신 다른 값을
// 지어내지도 않는다.
//
// 메모리에는 짧게만 둔다(화면용 프로세스는 1분이면 새 값을 다시 읽는다). 다만
// 스냅샷을 만드는 수집기는 바뀐 행만 골라 다시 읽으므로(refreshForeignSources)
// 그동안은 버리지 않는다. 행 하나가 50KB 안팎이라, 5분마다 91개를 통째로 다시
// 읽으면 Supabase 전송량이 하루 1GB 를 넘는다.
const FOREIGN_CACHE_MS = 60 * 1000;
let foreignTracking = false;

function foreignExpiresAt(now) {
  return foreignTracking ? Number.POSITIVE_INFINITY : now + FOREIGN_CACHE_MS;
}

async function loadForeignSource(definition, cached, now) {
  const persisted = await readPersistedSource(definition.id).catch(() => null);

  if (persisted) {
    cache.set(definition.id, { payload: persisted.payload, expiresAt: foreignExpiresAt(now) });
    return { ...persisted.payload, cacheState: "foreign" };
  }

  // 읽기에 실패했으면 들고 있던 것이라도 낸다.
  if (cached) {
    return { ...cached.payload, cacheState: "foreign-cached" };
  }

  // 아무도 모은 적이 없으니 수집 시각도 비운다. buildPayload 는 "지금"을 적는데,
  // 그대로 두면 화면이 방금 확인한 것처럼 보인다.
  return {
    ...buildPayload(
      definition,
      { items: [], sourceStamp: "" },
      { error: "이 서점을 맡은 수집기가 아직 남긴 값이 없습니다." }
    ),
    updatedAt: "",
    checkedAt: "",
    cacheState: "foreign-empty"
  };
}

// 행마다 "값이 바뀐 시각"과 "마지막으로 확인한 시각"만 받는다. 목록 본문은 받지 않는다.
// 바뀐 시각은 payload.updatedAt(순위 내용이 바뀐 시각)이고, 그 값이 없는 행(신간
// 목록)은 행을 쓴 시각을 쓴다.
async function readSourceVersions(ids) {
  const versions = new Map();

  if (!ids.length) {
    return versions;
  }

  if (getSupabaseConfig()) {
    const rows = await supabaseRequest(
      `source_snapshots?select=id,updated_at,content:payload->>updatedAt,checked:payload->>checkedAt,focus:payload->>focusKey&id=in.(${ids
        .map(encodeURIComponent)
        .join(",")})`
    );

    (Array.isArray(rows) ? rows : []).forEach((row) => {
      versions.set(row.id, {
        content: row.content || row.updated_at || "",
        checked: row.checked || "",
        focus: row.focus || ""
      });
    });

    return versions;
  }

  // Supabase 없이 돌릴 때(시험)는 같은 폴더의 파일 캐시를 본다.
  await Promise.all(
    ids.map(async (id) => {
      try {
        const file = getSourceCachePath(id);
        const [raw, stat] = await Promise.all([fs.readFile(file, "utf8"), fs.stat(file)]);
        const parsed = JSON.parse(raw);
        const payload = parsed.payload || {};
        versions.set(id, {
          content: payload.updatedAt || stat.mtime.toISOString(),
          checked: payload.checkedAt || "",
          focus: payload.focusKey || ""
        });
      } catch (error) {
        // 행이 없다.
      }
    })
  );

  return versions;
}

const knownForeignVersions = new Map();
const knownForeignChecked = new Map();
// 그 목록에서 상상스퀘어 책이 어디 있었는지(focusKeyOf). 분야 목록이 바뀌었어도 이 값이
// 그대로면 첫 화면은 달라지지 않는다.
const knownForeignFocus = new Map();
let foreignSeeded = false;

// 맡지 않은 서점의 값이 바뀌었는지 본다. 스냅샷을 만드는 수집기가 회차마다 부른다.
//
// 이게 없으면 PC 가 알라딘을 새로 모아 행을 바꿔도, 교보나 예스24 가 바뀌어
// 스냅샷을 다시 만들 때까지(길면 한 시간) 화면의 알라딘은 그대로다.
//
// 처음 한 번은 지금 스냅샷에 실린 값을 기준으로 삼는다. 그래야 수집기가 꺼져 있던
// 동안 PC 가 바꿔 놓은 것도 첫 회차에 잡힌다.
async function refreshForeignSources() {
  foreignTracking = true;

  const ids = SOURCES.filter((source) => !ownsStore(source.storeId)).map((source) => source.id);
  const watchCatalog = !ownsStore(CATALOG_STORE_ID);

  if (watchCatalog) {
    ids.push(FOCUS_CATALOG_ID);
  }

  if (!ids.length) {
    return { changed: false, visible: false, changedIds: [] };
  }

  if (!foreignSeeded) {
    foreignSeeded = true;
    const snapshot = await readDashboardSnapshot().catch(() => null);

    ((snapshot && snapshot.payload && snapshot.payload.sections) || []).forEach((section) => {
      (section.lists || []).forEach((list) => {
        if (!ownsStore(list.storeId) && list.updatedAt) {
          knownForeignVersions.set(list.id, list.updatedAt);

          if (list.focusKey) {
            knownForeignFocus.set(list.id, list.focusKey);
          }
        }
      });
    });
  }

  const versions = await readSourceVersions(ids);
  const changedIds = [];
  // 바뀐 것 가운데 첫 화면에 보이는 것이 있는가. 분야 목록은 상상스퀘어 책의 자리가
  // 달라졌을 때만이다 — 알라딘 분야 실시간은 종합과 따로 자주 움직여서, 바뀔 때마다
  // 스냅샷을 다시 쓰면 ▲▼ 의 비교 기준이 몇 분 전으로 계속 당겨진다.
  let visible = false;

  ids.forEach((id) => {
    const entry = versions.get(id);

    if (!entry || !entry.content) {
      return;
    }

    // 순위는 같고 확인 시각만 새로워졌다. 이것만으로 스냅샷을 다시 쓰지는 않는다
    // (▲▼ 기준이 당겨진다). 대신 들고 있던 값을 버려서, 다음에 스냅샷을 만들 때
    // 새 확인 시각이 실리게 한다. 안 그러면 주간처럼 순위가 며칠 그대로인 목록은
    // 화면의 "우리 수집"이 PC 가 마지막으로 순위를 바꾼 때에 멈춰 있고, 순위 대조
    // 검사가 그걸 "수집이 멈췄다"로 읽는다.
    if (knownForeignVersions.get(id) === entry.content) {
      if (entry.checked && knownForeignChecked.get(id) !== entry.checked) {
        knownForeignChecked.set(id, entry.checked);

        if (id !== FOCUS_CATALOG_ID) {
          // 순위가 같으니 들고 있는 목록에 확인 시각만 고쳐 적는다. 예전에는 버리고 다음
          // 스냅샷 때 행을 통째로(50KB 안팎) 다시 읽었는데, 알라딘 목록을 돌아가며 다시
          // 보게 되면서(followRotation) 확인 시각만 바뀌는 행이 회차마다 여러 개 생긴다.
          const held = cache.get(id);
          const definition = sourceById.get(id);
          const checkedMs = Date.parse(entry.checked);

          if (held && held.payload && definition && Number.isFinite(checkedMs)) {
            cache.set(id, {
              ...held,
              payload: {
                ...held.payload,
                checkedAt: entry.checked,
                nextRefreshAt: new Date(nextRefreshFor(definition, checkedMs)).toISOString()
              }
            });
          } else {
            cache.delete(id);
          }
        }
      }

      return;
    }

    const version = entry.content;
    const firstSeen = !knownForeignVersions.has(id);
    const focusBefore = knownForeignFocus.get(id);
    knownForeignVersions.set(id, version);
    knownForeignChecked.set(id, entry.checked);

    if (entry.focus) {
      knownForeignFocus.set(id, entry.focus);
    }

    // 들고 있던 값을 버려 다음 스냅샷이 새 행을 읽게 한다.
    if (id === FOCUS_CATALOG_ID) {
      publisherCatalogCache = null;
    } else {
      cache.delete(id);
    }

    // 신간 목록은 스냅샷에 버전이 없어 처음 본 값을 기준으로 삼는다. 프로세스가
    // 새로 떴으면 어차피 첫 스냅샷이 저장된 목록을 새로 읽는다.
    if (!firstSeen || id !== FOCUS_CATALOG_ID) {
      changedIds.push(id);

      const definition = sourceById.get(id);

      // 견줄 값을 모르면(이 값을 저장하기 전에 쓴 행, 처음 보는 목록) 보이는 것으로 친다.
      if (
        !definition ||
        definition.group !== "category" ||
        !entry.focus ||
        !focusBefore ||
        focusBefore !== entry.focus
      ) {
        visible = true;
      }
    }
  });

  return { changed: changedIds.length > 0, visible, changedIds };
}

// 순위가 그대로인 목록을 다시 쓰지 않고 넘어가는 시간(loadSource 의 lazyWrite). 이보다
// 오래 안 썼으면 그대로여도 쓴다 — 저장된 행의 "마지막으로 확인한 시각"이 5분 넘게
// 묵지 않게 하려는 것이다(화면과 순위 대조 검사가 그 시각으로 수집이 도는지 본다).
const UNCHANGED_WRITE_MS = 4.5 * 60 * 1000;
// 이 프로세스가 그 행을 마지막으로 쓴 때. 메모리의 checkedAt 은 쓰지 않고 넘어간 회차에도
// 움직이므로 따로 적어 둔다.
const persistedAt = new Map();

// 받다가 실패한 목록과 그때({ first, last, tries }). 다시 받는 데 성공하면 지운다.
//
// 실패는 저장된 행을 건드리지 않아서 행만 봐서는 "방금 못 받았다"를 알 수 없다. 그래서
// 이것만은 프로세스가 기억한다. 예전에는 전수 수집에서 한 쪽이 시간 초과로 실패한 목록이
// "20분 뒤 처음 스냅샷을 다시 만들 때"까지 — 첫 화면이 바뀔 일이 없으면 한 시간 가까이 —
// 못 받은 채로 남았다(2026-12-03 15:05 예스24 건강 취미 일간). 이제는
//   1) 전수 수집이 끝난 자리에서 한 번 더 받고(retrySweepFailures),
//   2) 그래도 안 되면 다음 회차들이 아래 간격으로 다시 받는다(followStores 의 retry).
const fetchFailedAt = new Map();
// 실패한 목록을 다시 받기까지 쉬는 시간. 한 번 삐끗한 것은 2분 뒤에 바로 다시 받고, 거듭
// 실패하면 간격을 벌린다 — 답하지 않는 서점을 회차마다 두드리지 않는다. 슬랙 알림은 같은
// 목록이 5분 가까이 연달아 실패했을 때 가므로(scripts/notifier.js), 이 간격이면 세 번째
// 실패(7분째)에 알림이 간다.
const FETCH_RETRY_STEPS_MS = [2, 5, 20].map((minutes) => minutes * 60 * 1000);
// 전수 수집 끝에 다시 받는 목록 수의 상한(서점 하나). 이보다 많이 실패했으면 서점이 막았거나
// 느린 것이라 그 자리에서 더 두드리지 않는다.
const SWEEP_RETRY_LIMIT = 8;
// 전수 수집이 이보다 오래 걸렸으면 끝에 다시 받지 않는다(Vercel 의 요청 시간 한도 안에서 끝낸다).
const SWEEP_RETRY_BUDGET_MS = 200 * 1000;

function noteFetchFailure(id) {
  const now = Date.now();
  const failure = fetchFailedAt.get(id);

  fetchFailedAt.set(id, {
    first: failure ? failure.first : now,
    last: now,
    tries: failure ? failure.tries + 1 : 1
  });
}

function fetchRetryWaitMs(id) {
  const failure = fetchFailedAt.get(id);
  const tries = Math.max(1, failure ? failure.tries : 1);

  return FETCH_RETRY_STEPS_MS[Math.min(tries, FETCH_RETRY_STEPS_MS.length) - 1];
}

// 수집기가 다시 떴을 때, 직전 프로세스가 못 받고 있던 목록을 넘겨받는다(알림 상태에 남아
// 있다 — scripts/collector.js). 첫 회차가 바로 다시 받는다. 받아 둔 개수를 돌려준다.
function rememberFailedSources(ids) {
  let count = 0;

  for (const id of Array.isArray(ids) ? ids : []) {
    const definition = sourceById.get(id);

    if (!definition || !ownsStore(definition.storeId) || fetchFailedAt.has(id)) {
      continue;
    }

    fetchFailedAt.set(id, { first: 0, last: 0, tries: 1 });
    count += 1;
  }

  return count;
}

// 전수 수집 안에서 실패한 목록을, 전수 수집이 끝난 자리에서 한 번 더 받는다. 전수 수집은
// 서점 하나에 수백 쪽을 잇달아 묻는 때라 한두 쪽의 시간 초과가 흔하고, 다 끝난 뒤에 다시
// 물으면 대개 받는다. 요청 하나 동안만 서점을 맡는 프로세스(Vercel)도 같은 요청 안에서 하는
// 일이라 기억이 이어지는지와 무관하다.
async function retrySweepFailures(sweepStartedAt) {
  if (Date.now() - sweepStartedAt > SWEEP_RETRY_BUDGET_MS) {
    return { tried: 0, recovered: 0 };
  }

  const byStore = new Map();

  for (const [id, failure] of fetchFailedAt) {
    const definition = sourceById.get(id);

    if (!definition || failure.last < sweepStartedAt || !ownsStore(definition.storeId)) {
      continue;
    }

    const list = byStore.get(definition.storeId) || [];
    list.push(id);
    byStore.set(definition.storeId, list);
  }

  const ids = [...byStore.values()].filter((list) => list.length <= SWEEP_RETRY_LIMIT).flat();
  const results = await Promise.all(
    ids.map((id) =>
      loadSource(id, { force: true }).then(
        (payload) => !payload.stale && !payload.error,
        () => false
      )
    )
  );

  return { tried: ids.length, recovered: results.filter(Boolean).length };
}

// 저장된 값과 견줘 "확인한 시각" 말고는 달라진 것이 없는가.
function sameStoredValue(previous, payload) {
  return (
    Boolean(previous) &&
    !previous.stale &&
    !previous.error &&
    previous.updatedAt === payload.updatedAt &&
    (previous.sourceStamp || "") === (payload.sourceStamp || "") &&
    (previous.warning || "") === (payload.warning || "") &&
    (previous.focusKey || "") === (payload.focusKey || "") &&
    (previous.probeKey || "") === (payload.probeKey || "") &&
    (previous.items || []).length === (payload.items || []).length
  );
}

async function loadSource(id, options = {}) {
  const definition = sourceById.get(id);

  if (!definition) {
    throw new Error(`Unknown source: ${id}`);
  }

  const force = Boolean(options.force);
  const cached = cache.get(id);
  const now = Date.now();

  if (!force && cached && cached.expiresAt > now) {
    return {
      ...cached.payload,
      cacheState: "hit"
    };
  }

  // 맡지 않은 서점은 서점에 가지 않는다. force 여도 마찬가지다 — 받아 올 수 없는
  // 곳(Actions 에서 알라딘)을 두드리면 403 만 쌓이고, 실패로 기록되면 멀쩡한 값에
  // "새 수집에 실패" 표시가 붙는다.
  if (!ownsStore(definition.storeId)) {
    return loadForeignSource(definition, cached, now);
  }

  // 메모리가 빈 프로세스(새로 뜬 수집기, 서버리스)는 저장된 값이 아직 유효하면
  // 그걸 쓴다. 예전에는 스냅샷을 다시 만들 때마다 여기서 목록 230여 개를 서점에서
  // 전부 다시 받았다 — 순위가 바뀐 서점은 한 곳뿐인데도. 수집 한 번에 90초가
  // 걸리고 Vercel CPU 한도를 다 쓴 주된 이유가 이것이다.
  //
  // 직전 값은 어차피 필요하다. "이 값이 우리 것이 된 시각"을 이어 가려면
  // 새로 받은 값과 견줘야 한다.
  const persisted = cached ? null : await readPersistedSource(id).catch(() => null);

  if (!force && persisted && persisted.expiresAt > now) {
    cache.set(id, persisted);
    return {
      ...persisted.payload,
      cacheState: "persisted"
    };
  }

  const fetchStartedAt = Date.now();

  try {
    const result = await definition.load();
    const previous = cached ? cached.payload : persisted ? persisted.payload : null;

    // 서점이 목록을 끝까지 내주지 않았다. 받은 만큼만 실으면 그 아래 순위의 책이
    // 다음 전수 수집까지 "100위 밖"이 되므로, 직전에 온전히 받은 목록을 그대로 둔다.
    // 실패가 아니라 "서점이 아직 덜 올렸다"이다 — 저장된 행은 건드리지 않고(그래야
    // 마지막으로 온전히 받은 시각이 남는다), 잠시 뒤에 다시 받는다.
    //
    // 화면에 붙는 글에는 서점이 무엇을 내줬는지 적지 않는다. 보는 사람에게 필요한 것은
    // "지금 보이는 순위가 직전 것이고 곧 저절로 바뀐다"뿐이다. 자세한 이유는 수집기
    // 로그와 슬랙 알림에 남는다(noteFetch 의 held).
    const holdReason = findHoldReason(definition, result, previous, now);

    if (holdReason) {
      const retryAt = now + INCOMPLETE_RETRY_MS;
      const held = {
        ...previous,
        warning:
          "서점에서 새 순위를 일부만 받아 직전 순위를 보여 줍니다. 온전히 받는 대로 자동으로 바뀝니다.",
        stale: true,
        nextRefreshAt: new Date(retryAt).toISOString()
      };

      noteFetch(definition, fetchStartedAt, "held", {
        items: (result.items || []).length,
        held: holdReason
      });
      // 서점이 답은 했다. 실패가 아니라서 실패로 다시 받지 않는다(붙든 목록은 제 간격이 있다).
      fetchFailedAt.delete(id);
      cache.set(id, { payload: held, expiresAt: retryAt });

      return {
        ...held,
        cacheState: "held"
      };
    }

    // before·fixed 는 하루 요약용이다(scripts/notifier.js). 고정 목록이 직전보다 눈에 띄게
    // 줄어든 채 받아들여졌으면 아침 요약에 적는다 — 붙드는 장치를 비껴간 것이 있어도 보이게.
    noteFetch(definition, fetchStartedAt, "ok", {
      items: (result.items || []).length,
      before: previous && Array.isArray(previous.items) ? previous.items.length : null,
      fixed: definition.realtime !== true && definition.derived !== true
    });
    fetchFailedAt.delete(id);
    const payload = buildPayload(definition, result, { previous });
    cache.set(id, {
      payload,
      expiresAt: now + definition.ttlMs
    });

    // 순위가 그대로면 달라진 것은 "방금 확인했다"는 시각뿐이다. 1분마다 들여다보는 목록
    // (종합 실시간, 교보 종합 일간·주간·월간)을 그때마다 다시 쓰면 50KB 안팎의 행을 하루
    // 만 번 넘게 쓴다. 그래서 그런 목록은(lazyWrite) 그대로일 때 몇 분에 한 번만 쓴다.
    // 순위·기준 날짜·경고가 하나라도 달라졌으면 바로 쓴다.
    const lastWrite =
      persistedAt.get(id) || (persisted ? Date.parse(persisted.payload.checkedAt || "") || 0 : 0);

    if (
      options.lazyWrite &&
      now - lastWrite < UNCHANGED_WRITE_MS &&
      sameStoredValue(previous, payload)
    ) {
      return {
        ...payload,
        cacheState: force ? "refreshed" : "miss"
      };
    }

    await writePersistedSource(id, payload, now + definition.ttlMs);
    persistedAt.set(id, now);
    return {
      ...payload,
      cacheState: force ? "refreshed" : "miss"
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    noteFetch(definition, fetchStartedAt, "failed", {
      error: message.replace(/\s+/g, " ").slice(0, 200),
      fallback: cached ? "메모리 값" : persisted ? "저장된 값" : "없음"
    });
    noteFetchFailure(id);

    // 실패한 목록은 잠시 뒤에 다시 받아 본다. 수집기 회차가 1~2분 뒤부터 다시 받는 것이
    // 먼저이고(fetchFailedAt), 아래는 그 길이 닿지 않을 때의 마지막 받침이다.
    //
    // 대신 쓰는 값의 유효 기간이 아직 길게 남아 있을 때가 문제였다 — 전수 수집이 멀쩡한
    // 목록을 다시 받다가 한 쪽이 시간 초과로 실패한 경우다. 그대로 두면 그 목록은 다음
    // 전수 수집까지 여섯 시간 동안 다시 받아지지 않고, 그동안 슬랙에는 "못 받고 있다"가
    // 열린 채로 남는다(2026-12-03 11:54, 예스24 4개). 유효 기간을 당겨 두면 그 뒤 처음
    // 스냅샷을 다시 만들 때 저절로 다시 받는다. 이미 지난 유효 기간은 건드리지 않는다.
    const retryAt = now + INCOMPLETE_RETRY_MS;

    if (cached) {
      if (cached.expiresAt > retryAt) {
        cache.set(id, { ...cached, expiresAt: retryAt });
      }

      return {
        ...cached.payload,
        warning: `새 수집에 실패해 최근 캐시를 보여줍니다. ${message}`,
        stale: true,
        cacheState: "stale"
      };
    }

    if (persisted) {
      cache.set(id, persisted.expiresAt > retryAt ? { ...persisted, expiresAt: retryAt } : persisted);
      return {
        ...persisted.payload,
        warning: `새 수집에 실패해 저장된 최근 순위를 보여줍니다. ${message}`,
        stale: true,
        cacheState: "persisted"
      };
    }

    return {
      ...buildPayload(definition, { items: [], sourceStamp: "" }, { error: message }),
      cacheState: "error"
    };
  }
}

// 화면 상단에 "우리 갱신 주기"만 적혀 있으면, 그 숫자가 순위의 집계 기준인지 우리가
// 긁어온 시각인지 구분되지 않는다. 둘은 다른 값이다 — 교보 일간은 전일 판매를 집계하고
// 우리는 서점이 그걸 새로 올렸는지 5분마다 본다. 그래서 서점·기간마다 세 가지를 따로 내려준다.
//   collectedAt  우리가 서점에서 가져온 시각
//   sourceStamp  서점이 스스로 밝힌 그 순위의 기준 시점
//   cadence      서점이 무엇을 단위로 집계하는지
// 화면 전체가 쓰는 순위 우선순위와 같은 순서다: 주간 → 일간 → 월간 → 실시간.
const STATUS_PERIOD_ORDER = ["weekly", "daily", "monthly", "realtime"];

function buildStoreStatus(sections) {
  return sections.map((section) => {
    const groups = [];

    for (const list of section.lists) {
      // 파생 목록은 같은 수집을 다시 담고 있어 시각이 중복된다.
      if (list.derived) {
        continue;
      }

      const key = list.realtime ? "realtime" : list.period || "";

      if (!key || groups.some((group) => group.key === key)) {
        continue;
      }

      groups.push({
        key,
        label: PERIOD_LABELS[key] || list.typeLabel || key,
        collectedAt: list.updatedAt || "",
        checkedAt: list.checkedAt || "",
        nextRefreshAt: list.nextRefreshAt || "",
        sourceStamp: list.sourceStamp || "",
        cadence: list.cadence || "",
        stale: Boolean(list.stale),
        error: list.error || ""
      });
    }

    groups.sort(
      (a, b) => STATUS_PERIOD_ORDER.indexOf(a.key) - STATUS_PERIOD_ORDER.indexOf(b.key)
    );

    return {
      storeId: section.id,
      storeName: section.name,
      accent: section.accent || "",
      groups
    };
  });
}

// 분야별 목록은 항목을 빼고 내려보낸다. 화면은 지금 보고 있는 분야만 필요하고,
// 그건 /api/list 가 따로 준다. 항목을 다 담으면 분야별만 7.8MB(응답의 95%)라
// 응답이 10MB를 넘겨 Vercel CDN이 캐시를 포기하고 매 방문이 4~5초가 된다.
//
// 상상스퀘어 추적은 여기서 항목을 빼기 전에 이미 끝나 있다(buildFocusBooks) —
// 그래서 100위까지 훑는 정확도는 그대로다.
function stripCategoryItems(sections) {
  return sections.map((section) => ({
    ...section,
    lists: section.lists.map((list) => {
      if (list.group !== "category") {
        return list;
      }

      const { items, ...rest } = list;

      return { ...rest, items: [], itemsDeferred: true };
    })
  }));
}

async function buildDashboard(forceIds = []) {
  const [lists, catalog] = await Promise.all([
    Promise.all(
      SOURCES.map((source) =>
        loadSource(source.id, {
          force: forceIds.includes(source.id)
        })
      )
    ),
    loadPublisherCatalog()
  ]);

  const sections = STORES.map((store) => ({
    ...store,
    lists: lists.filter((list) => list.storeId === store.id)
  }));

  const generatedAt = new Date().toISOString();
  const focusBooks = buildFocusBooks(sections, catalog);

  // Deltas are baked into the snapshot rather than computed in the browser, so
  // a cold start serves them without waiting for a collection. History failures
  // must never take the dashboard down with them.
  let historyBaseline = "";
  try {
    historyBaseline = await recordRankHistory(focusBooks, sections, generatedAt);
  } catch (error) {
    console.error("[history] rank history step failed:", error);
  }

  const payload = {
    generatedAt,
    assetVersion: await getAssetVersion(),
    sections: stripCategoryItems(sections),
    focusBooks,
    storeStatus: buildStoreStatus(sections),
    categoryGroups: CATEGORY_GROUPS.map(({ key, label }) => ({ key, label })),
    deltaBaselineAt: historyBaseline,
    // 화면이 수집 주기를 직접 적어 두면 서버 값을 바꿀 때 같이 안 고쳐져 거짓말이 된다.
    // 실제로 그런 일이 있었다 — 배지가 "실시간 5분 / 일반 10분"으로 남아 있었다.
    collectIntervals: {
      realtimeMinutes: COLLECT_INTERVAL_MINUTES,
      // 일간·주간·월간도 이 간격으로 서점이 바꿨는지 확인한다(followStores).
      // standardHours 는 이제 전부를 다시 받아 놓친 것을 세는 간격이다.
      followMinutes: COLLECT_INTERVAL_MINUTES,
      standardHours: STANDARD_REFRESH_MS / 3600000
    }
  };

  // 저장이 실패해도 화면은 방금 만든 payload 로 그릴 수 있으므로 여기서 죽지
  // 않는다. 다만 조용히 넘어가면 안 된다 — 저장이 안 되면 다음 요청부터는
  // 예전 스냅샷이 나가므로 수집한 값이 통째로 버려진 것과 같다. 실제로 그렇게
  // 됐고, /api/collect 는 그동안 ok:true 를 돌려주고 있었다.
  try {
    await writeDashboardSnapshot(payload);
    await writeBootstrapSnapshot(payload);
  } catch (error) {
    payload.storageError = String((error && error.message) || error);
    console.error("[supabase] failed to persist dashboard snapshot:", error);
  }

  return payload;
}

// Returns the timestamp the deltas are measured against ("" when there is no
// earlier collection yet, which is how the UI knows to stay silent).
async function recordRankHistory(focusBooks, sections, generatedAt) {
  if (!getSupabaseConfig()) {
    return "";
  }

  const previousCollectedAt = await readPreviousCollectedAt();
  const previousRows = await readRankHistoryAt(previousCollectedAt);

  if (previousRows.length) {
    applyRankDeltas(focusBooks, previousRows, buildNameLookup(sections));
  }

  await writeRankHistory(collectRankHistoryRows(focusBooks, generatedAt));

  return previousRows.length ? previousCollectedAt : "";
}

// 아래는 과거 날짜 조회 전용이다. 수집 스케줄러와 대시보드 스냅샷은 건드리지
// 않는다 — 여기서 받은 목록은 source_snapshots에만 남는다.

const HISTORY_DATE_FORMATS =
  "하루는 YYYY-MM-DD(또는 YYYYMMDD), 그 달의 몇째 주는 YYYY-MM-W3(또는 YYYYMMW) 형식입니다.";

// 400(요청이 틀림)과 502(서점이 못 줌)를 구분해야 해서 상태 코드를 달아 던진다.
function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function withQuery(url, params) {
  const target = new URL(url);

  Object.entries(params).forEach(([key, value]) => {
    target.searchParams.set(key, String(value));
  });

  return target.toString();
}

// 날짜의 뜻만 읽는다. 서점이 요구하는 파라미터 문자열은 buildHistoryRequest가 만든다.
function parseHistoryDate(value) {
  const text = String(value || "").trim();

  if (!text) {
    return { error: `date 파라미터가 필요합니다. ${HISTORY_DATE_FORMATS}` };
  }

  const today = new Date();
  const day = text.match(/^(\d{4})-?(\d{2})-?(\d{2})$/);

  if (day) {
    const [year, month, date] = day.slice(1).map(Number);
    const parsed = new Date(Date.UTC(year, month - 1, date));

    // 2026-02-31 같은 없는 날짜를 Date는 조용히 다음 달로 넘긴다.
    if (
      parsed.getUTCFullYear() !== year ||
      parsed.getUTCMonth() !== month - 1 ||
      parsed.getUTCDate() !== date
    ) {
      return { error: `없는 날짜입니다: ${text}` };
    }

    const compact = toCompactDate(year, month, date);
    const todayCompact = toCompactDate(
      today.getFullYear(),
      today.getMonth() + 1,
      today.getDate()
    );

    if (compact > todayCompact) {
      return { error: `아직 오지 않은 날짜입니다: ${text}` };
    }

    return {
      kind: "day",
      key: `${year}-${String(month).padStart(2, "0")}-${String(date).padStart(2, "0")}`,
      compact,
      current: compact === todayCompact
    };
  }

  const week = text.match(/^(\d{4})-?(\d{2})-?[Ww]?([1-5])$/);

  if (!week) {
    return { error: `날짜 형식을 알 수 없습니다: ${text}. ${HISTORY_DATE_FORMATS}` };
  }

  const [year, month, weekOfMonth] = week.slice(1).map(Number);

  if (month < 1 || month > 12) {
    return { error: `없는 달입니다: ${text}` };
  }

  const yearMonth = `${year}${String(month).padStart(2, "0")}`;
  const thisMonth = `${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, "0")}`;

  if (yearMonth > thisMonth) {
    return { error: `아직 오지 않은 달입니다: ${text}` };
  }

  return {
    kind: "week",
    key: `${year}-${String(month).padStart(2, "0")}-W${weekOfMonth}`,
    // 교보 종합 주간이 쓰는 7자리(YYYYMMW).
    compact: `${yearMonth}${weekOfMonth}`,
    year,
    month,
    week: weekOfMonth,
    // 이번 달은 아직 주가 끝나지 않았을 수 있어 오래 캐시하지 않는다.
    current: yearMonth === thisMonth
  };
}

// 주번호는 누적 절대값이라 계산할 수 없다. 그 날짜를 품은 주를 서점의 주 목록에서
// 찾는다. 연말 주는 다음 해 목록에 들어 있어(2025.12.29 ~ 2026.01.04) 한 번 더 본다.
async function findYes24Week(compactDay) {
  const year = Number(compactDay.slice(0, 4));
  const thisYear = new Date().getFullYear();

  for (const saleYear of [year, year + 1].filter((value) => value <= thisYear)) {
    const weeks = await loadYes24Weeks(saleYear);
    const week = weeks.find(
      (entry) => entry.start <= compactDay && compactDay <= entry.end
    );

    if (week) {
      return week;
    }
  }

  return null;
}

// 서점·기간마다 날짜 파라미터의 이름과 자릿수가 다르다. 교보는 자릿수가 하나만
// 틀려도 200에 빈 목록을 주므로(종합 주간 7자리, 나머지 8자리) 조합별 규칙을
// 여기 한곳에만 둔다. 지원하지 않는 조합은 error를 담아 돌려준다.
async function buildHistoryRequest(storeId, period, parsed) {
  // 일간 차트는 완료된 하루를 집계한다 — 교보·예스24 모두 전일 기준이다. 오늘을
  // 넘기면 예스24는 pageNumber를 무시하고 첫 쪽만 반복해서 24건짜리 목록을 200으로
  // 돌려준다. 반쪽을 성공으로 넘기지 않도록 여기서 막는다.
  if (period === "daily" && parsed.kind === "day" && parsed.current) {
    return {
      error:
        "일간 순위는 완료된 하루만 조회합니다. 서점의 일간 집계는 전일 기준이라 오늘 날짜는 목록이 확정되지 않습니다. 어제 이전 날짜를 지정해 주세요."
    };
  }

  if (storeId === "kyobo" && period === "daily") {
    if (parsed.kind !== "day") {
      return { error: `교보문고 일간은 하루 단위로만 조회합니다. ${HISTORY_DATE_FORMATS}` };
    }

    return {
      baseId: "kyobo-online-daily",
      query: { ymw: parsed.compact },
      load: () =>
        fetchKyoboList("online", {
          page: 1,
          per: RANK_LIMIT,
          period: "001",
          dsplDvsnCode: "001",
          dsplTrgtDvsnCode: "002",
          saleCmdtDsplDvsnCode: "TOT",
          ymw: parsed.compact
        })
    };
  }

  // 교보는 주간 차트가 둘이고 날짜 형식으로 갈린다. 하루를 주면 온라인 주간이
  // 그 날이 든 주로 스냅하고(응답 ymw는 16자리 범위), 몇째 주를 주면 종합 주간이
  // 7자리 그대로 받는다.
  if (storeId === "kyobo" && period === "weekly" && parsed.kind === "week") {
    return {
      baseId: "kyobo-total-weekly",
      query: { ymw: parsed.compact },
      load: () =>
        fetchKyoboList("total", {
          page: 1,
          per: RANK_LIMIT,
          period: "002",
          bsslBksClstCode: "A",
          ymw: parsed.compact
        })
    };
  }

  if (storeId === "kyobo" && period === "weekly") {
    return {
      baseId: "kyobo-online-weekly",
      query: { ymw: parsed.compact },
      load: () =>
        fetchKyoboList("online", {
          page: 1,
          per: RANK_LIMIT,
          period: "002",
          dsplDvsnCode: "001",
          dsplTrgtDvsnCode: "002",
          saleCmdtDsplDvsnCode: "TOT",
          ymw: parsed.compact
        })
    };
  }

  if (storeId === "yes24" && period === "daily") {
    if (parsed.kind !== "day") {
      return { error: `예스24 일별은 하루 단위로만 조회합니다. ${HISTORY_DATE_FORMATS}` };
    }

    return {
      baseId: "yes24-day",
      query: { saleDts: parsed.key },
      load: (sourceUrl) =>
        fetchYes24List(sourceUrl, { limit: RANK_LIMIT, pages: YES24_PAGES_FOR_100 })
    };
  }

  if (storeId === "yes24" && period === "weekly") {
    if (parsed.kind !== "day") {
      return {
        error: `예스24 주별은 그 주에 든 하루로 조회합니다. ${HISTORY_DATE_FORMATS}`
      };
    }

    const week = await findYes24Week(parsed.compact);

    if (!week) {
      return {
        error: `예스24 주별 목록에서 ${parsed.key}이 든 주를 찾지 못했습니다. 서점은 끝난 주까지만 목록에 올립니다.`
      };
    }

    return {
      baseId: "yes24-bestseller",
      query: { saleYear: week.saleYear, weekNo: week.weekNo },
      load: (sourceUrl) =>
        fetchYes24List(sourceUrl, { limit: RANK_LIMIT, pages: YES24_PAGES_FOR_100 })
    };
  }

  if (storeId === "aladin" && period === "weekly") {
    if (parsed.kind !== "week") {
      return {
        error: `알라딘 주간은 그 달의 몇째 주로 조회합니다. ${HISTORY_DATE_FORMATS}`
      };
    }

    return {
      baseId: "aladin-weekly",
      query: { Year: parsed.year, Month: parsed.month, Week: parsed.week },
      load: (sourceUrl) =>
        fetchAladinList(sourceUrl, { limit: RANK_LIMIT, pages: ALADIN_PAGES_FOR_100 })
    };
  }

  // 알라딘 일간에는 날짜를 받는 페이지가 없다. 주간만 소급 조회된다.
  if (storeId === "aladin" && period === "daily") {
    return {
      error: "알라딘 일간은 날짜 조회를 지원하지 않습니다. 알라딘은 주간만 소급 조회됩니다."
    };
  }

  return { error: `지원하지 않는 조합입니다: store=${storeId} period=${period}` };
}

// 조회 전용. 같은 날짜를 다시 물으면 서점을 긁지 않고 캐시에서 돌려준다.
async function loadHistoricalRanking(storeId, period, date) {
  if (!STORES.some((store) => store.id === storeId)) {
    throw httpError(
      400,
      `store가 잘못됐습니다: ${storeId || "(없음)"}. kyobo·yes24·aladin 중 하나여야 합니다.`
    );
  }

  if (period !== "daily" && period !== "weekly") {
    throw httpError(
      400,
      `period가 잘못됐습니다: ${period || "(없음)"}. daily 또는 weekly여야 합니다.`
    );
  }

  const parsed = parseHistoryDate(date);

  if (parsed.error) {
    throw httpError(400, parsed.error);
  }

  const request = await buildHistoryRequest(storeId, period, parsed);

  if (request.error) {
    throw httpError(400, request.error);
  }

  const base = sourceById.get(request.baseId);
  const sourceUrl = withQuery(base.sourceUrl, request.query);
  const definition = {
    ...base,
    // 파일 캐시가 이 id를 파일명으로 쓰므로 콜론은 넣을 수 없다(Windows).
    id: `hist-${storeId}-${period}-${parsed.key}`,
    sourceUrl,
    ttlMs: parsed.current ? STANDARD_REFRESH_MS : HISTORY_CACHE_TTL_MS,
    load: () => request.load(sourceUrl)
  };
  const now = Date.now();
  const cached = cache.get(definition.id);

  if (cached && cached.expiresAt > now) {
    return { ...cached.payload, cacheState: "hit" };
  }

  const persisted = await readPersistedSource(definition.id);

  if (persisted && persisted.expiresAt > now) {
    cache.set(definition.id, persisted);
    return { ...persisted.payload, cacheState: "persisted" };
  }

  const result = await definition.load();

  // 첫 쪽을 못 읽은 경우는 파서가 이미 던진다. 여기 걸리는 건 서점이 그 날짜의
  // 목록을 아예 갖고 있지 않은 경우다 — 교보는 소급 범위를 벗어나거나 자릿수가
  // 맞지 않으면 200에 빈 목록을 준다.
  if (!result.items.length) {
    throw httpError(
      400,
      `${base.name}에 ${parsed.key} 순위가 없습니다. 서점이 그 날짜의 목록을 제공하지 않습니다.`
    );
  }

  const payload = buildPayload(definition, result);
  cache.set(definition.id, { payload, expiresAt: now + definition.ttlMs });
  await writePersistedSource(definition.id, payload, now + definition.ttlMs);

  return { ...payload, cacheState: "miss" };
}

function getForcedSourceIds(refreshParam) {
  if (!refreshParam) {
    return [];
  }

  if (refreshParam === "all") {
    return SOURCES.map((source) => source.id);
  }

  if (refreshParam === "realtime") {
    return SOURCES.filter((source) => source.realtime).map((source) => source.id);
  }

  if (sourceById.has(refreshParam)) {
    return [refreshParam];
  }

  return [];
}

// CDN이 잠깐 들고 있는 것은 괜찮다. no-store로 막으면 방문할 때마다 함수를 깨우고
// Supabase까지 다녀와서 2.6초가 든다.
//
// 다만 stale-while-revalidate 를 600초로 두고 있었는데, 그건 CDN이 최대 10분 지난
// 응답을 그대로 내줘도 된다는 뜻이다. 혼자 볼 때는 티가 안 났지만 여러 사람이 볼 때는
// 누군가가 10분 묵은 순위를 본다. 실제로 측정에서 Age 250초(4분 지난 답)가 나왔다.
// 수집은 5분 주기이므로 CDN이 들고 있어도 될 시간은 그보다 훨씬 짧아야 한다.
//
// 수집이 1분 주기가 된 뒤로는(2026-12-03) 15초 + 되살림 15초다. 서점이 바꾼 것을 1분 안에
// 받아 놓고 CDN 이 1분 묵은 답을 내주면 받은 보람이 없다.
const SNAPSHOT_CACHE_CONTROL =
  "public, max-age=0, s-maxage=15, stale-while-revalidate=15";

// 갱신을 요청한 응답은 절대 캐시하지 않는다.
//
// 이게 없어서 ?refresh=quick 이 CDN에 걸렸다. 화면이 열릴 때마다 서점을 확인하라고
// 만든 길인데, 두 번째 방문자부터는 CDN이 예전 응답을 0.1초에 돌려주고 확인은
// 아예 돌지 않았다. 동시에 연 네 명이 모두 같은 옛날 값을 받았다.
const NO_CACHE_CONTROL = "no-store";

// 분야 목록도 스냅샷처럼 짧게만 들고 있게 한다.
//
// 예전 값은 s-maxage=300, stale-while-revalidate=3600 이었다. CDN 이 5분 지난 답을
// 한 시간까지 그대로 내줘도 된다는 뜻이라, 한동안 아무도 안 연 분야를 열면 한 시간 전
// 순위가 먼저 보였다 — 실시간은 그사이 서점이 순위를 갈아 끼운 뒤다. 분야를 처음 열 때
// CDN 이 MISS 를 내고 함수까지 다녀오느라 1초쯤 걸리는 것은 감수한다. 서점과 같은 값을
// 보여 주는 것이 먼저다.
const LIST_CACHE_CONTROL =
  "public, max-age=0, s-maxage=20, stale-while-revalidate=20";

// HTML 은 스냅샷과 같은 정책을 쓰면 안 된다. 이 문서 안에는 첫 화면용 데이터가
// 통째로 박혀 있어서, CDN 이 들고 있는 시간이 곧 "첫 화면이 옛날 값으로 그려지는
// 시간"이 된다. 스냅샷 정책(stale-while-revalidate=600)을 그대로 쓰던 동안
// 주요 도서를 바꿔도 최대 11분간 옛 순서가 먼저 떴다 — 수집도 저장도 멀쩡한데
// 화면만 안 바뀌는 것으로 보였다.
//
// 30초 + 되살림 60초면 아무리 밀려도 1분 반이다. 함수 콜드 스타트(2.6초)를
// 피하려던 원래 목적은 그대로 지킨다.
const PAGE_CACHE_CONTROL =
  "public, max-age=0, s-maxage=20, stale-while-revalidate=20";

function jsonResponse(response, statusCode, payload, cacheControl = "no-store") {
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": cacheControl
  });
  response.end(JSON.stringify(payload));
}

function getMimeType(filePath) {
  switch (path.extname(filePath).toLowerCase()) {
    case ".css":
      return "text/css; charset=utf-8";
    case ".js":
      return "application/javascript; charset=utf-8";
    case ".html":
      return "text/html; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    default:
      return "application/octet-stream";
  }
}

const ASSET_FILES = ["index.html", "app.js", "styles.css"];

// 대시보드는 탭을 켜둔 채로 데이터만 자동 갱신하기 때문에, 프런트엔드 파일이
// 바뀌어도 열린 탭은 예전 코드를 계속 쓴다. 버전을 응답에 실어 보내서
// 클라이언트가 스스로 새로고침하게 한다.
//
// 두 가지를 지킨다.
// - 파일 내용으로 만든다. 예전에는 수정 시각을 썼는데, 스냅샷을 만드는 GitHub
//   Actions 는 실행마다 리포를 새로 받아 수정 시각이 매번 달라진다. 그대로 두면
//   내용은 그대로인데 열린 탭이 5시간 반마다 괜히 새로고침된다.
// - 화면을 내주는 프로세스(Vercel)가 자기 파일로 붙인다. 알고 싶은 것은 "배포로
//   화면 파일이 바뀌었는가"이므로 스냅샷에 저장된 값(만든 쪽의 파일)을 쓰면 안 된다.
const ASSET_VERSION_TTL_MS = 60 * 1000;
let assetVersionCache = null;

function getAssetVersion() {
  const now = Date.now();

  // 로컬에서 화면 파일을 고치는 동안에도 1분 안에 알아채도록 짧게만 들고 있는다.
  if (!assetVersionCache || assetVersionCache.expiresAt <= now) {
    assetVersionCache = {
      expiresAt: now + ASSET_VERSION_TTL_MS,
      promise: Promise.all(
        ASSET_FILES.map(async (name) => {
          try {
            const body = await fs.readFile(path.join(PUBLIC_DIR, name));
            return crypto.createHash("sha1").update(body).digest("hex").slice(0, 10);
          } catch (error) {
            return "0";
          }
        })
      ).then((parts) => parts.join("."))
    };
  }

  return assetVersionCache.promise;
}

// 스크립트 태그 안에 JSON을 넣을 때는 </script> 와 유니코드 줄 구분자를 막아야
// 문서가 그 자리에서 끊긴다.
function inlineJson(value) {
  // 스크립트 태그 안의 JSON은 </script> 와 U+2028/U+2029 에서 문서가 끊긴다.
  return JSON.stringify(value).replace(/[<\u2028\u2029]/g, (ch) =>
    ch === "<" ? "\\u003c" : "\\u" + ch.charCodeAt(0).toString(16)
  );
}

async function serveDashboardPage(response) {
  let html;

  try {
    html = await fs.readFile(path.join(PUBLIC_DIR, "index.html"), "utf8");
  } catch (error) {
    jsonResponse(response, 404, { error: "Not found" });
    return;
  }

  let bootstrap = null;

  try {
    bootstrap = await readBootstrapSnapshot();
  } catch (error) {
    // 데이터를 못 실어도 화면은 떠야 한다 — 그때는 예전처럼 API로 받아 온다.
    bootstrap = null;
  }

  if (bootstrap) {
    html = html.replace(
      "</head>",
      `<script>window.__BOOTSTRAP__ = ${inlineJson(bootstrap)};</script></head>`
    );
  }

  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": PAGE_CACHE_CONTROL
  });
  response.end(html);
}

async function serveStatic(response, requestPath) {
  let normalizedPath = requestPath;

  if (requestPath === "/" || requestPath === "/main" || requestPath === "/main/") {
    normalizedPath = "/index.html";
  } else if (requestPath === "/landing" || requestPath === "/landing/") {
    normalizedPath = "/landing/index.html";
  }

  const resolvedPath = path.resolve(PUBLIC_DIR, `.${normalizedPath}`);

  if (!resolvedPath.startsWith(PUBLIC_DIR)) {
    jsonResponse(response, 403, { error: "Forbidden" });
    return;
  }

  try {
    const file = await fs.readFile(resolvedPath);
    response.writeHead(200, {
      "content-type": getMimeType(resolvedPath),
      "cache-control": "no-cache"
    });
    response.end(file);
  } catch (error) {
    jsonResponse(response, 404, { error: "Not found" });
  }
}

// storeIds 를 주면 그 서점의 실시간 목록만 다시 가져온다. 서점마다 순위를 갈아
// 끼우는 시각이 다르므로, 한 곳이 바뀌었다고 세 곳을 모두 긁으면 안 바뀐 서점의
// 수집 시각까지 지금으로 당겨져 "언제 바뀐 값인지"가 사라진다.
async function refreshRealtimeSources(skipIds = new Set(), storeIds = null) {
  const realtimeIds = SOURCES.filter(
    (source) =>
      source.realtime &&
      ownsStore(source.storeId) &&
      !skipIds.has(source.id) &&
      (!storeIds || storeIds.has(source.storeId))
  ).map((source) => source.id);
  await Promise.all(
    realtimeIds.map((id) =>
      loadSource(id, { force: true }).catch((error) => {
        console.error(`[scheduler] ${id}:`, error);
      })
    )
  );
}

// 서점마다 순위를 갈아 끼우는 시각이 다르다. 실측한 값이다 — 같은 순간(11:13 KST)에
// 교보는 11:00 기준을 내주는데 예스24는 10:00 기준이었고, 알라딘은 기준 자체를
// 밝히지 않는다. 그래서 "몇 시에 가져올지"를 우리가 정해 두면 어느 한 곳과는
// 반드시 어긋난다. 한 시간에 한 번 가져오는 동안 서점이 바뀌면 그 시간만큼
// 대시보드가 뒤처지고, 그게 순위가 달라 보이는 이유였다.
//
// 대신 자주 들여다보되, 바뀐 게 없으면 아무것도 하지 않는다. 종합 실시간 세 개만
// 먼저 확인하면 요청 3건으로 끝나고, 실제로 바뀌었을 때만 나머지 56개를 돌린다.
const REALTIME_PROBE_IDS = ["kyobo-realtime", "yes24-realtime", "aladin-now"];

// 서점이 기준 시점을 적어 주면 그게 가장 정확한 신호다. 알라딘은 적지 않으므로
// 상위 열 권의 순위·제목으로 갈음한다 — 그게 바뀌면 순위가 움직인 것이다.
function rankingFingerprint(payload) {
  if (!payload) {
    return "";
  }

  if (payload.sourceStamp) {
    return `stamp:${payload.sourceStamp}`;
  }

  // 목록 전체를 본다. 예전에는 상위 10권만 봤는데, 그러면 11위 아래에서 일어난
  // 움직임을 "안 바뀌었다"로 읽고 그냥 지나간다. 기준 시각을 안 적는 서점(알라딘)은
  // 이 값이 유일한 신호라, 그동안 알라딘 실시간만 화면과 서점이 1~4위씩 어긋났다
  // — 26위인 책이 우리 화면에는 30위로 남아 있는 식이었다.
  const ranks = (payload.items || [])
    .map((item) => `${item.rank}:${item.title}`)
    .join("|");

  return ranks ? `ranks:${ranks}` : "";
}

// 직전 값은 다시 가져오지 않고 읽기만 한다. 서버리스는 요청마다 메모리가 비어
// 있어서, loadSource를 그냥 부르면 확인하려던 요청을 한 번 더 보내게 된다.
async function lastKnownFingerprint(id) {
  const cached = cache.get(id);

  if (cached && cached.payload) {
    return rankingFingerprint(cached.payload);
  }

  const persisted = await readPersistedSource(id).catch(() => null);

  return persisted && persisted.payload ? rankingFingerprint(persisted.payload) : "";
}

// 실시간 수집 한 회차. 자동 수집기와 화면이 열릴 때가 같은 길을 쓴다.
//
// 싼 이유는 먼저 세 곳만 찔러 보기 때문이다. 종합 실시간 세 개를 받아 지난번과
// 견주고, 바뀐 서점의 목록만 다시 받는다. 아무 데도 안 바뀌었으면 요청 세 번으로
// 끝난다. 가리지 않고 실시간 전부를 받으면 예순 개가 넘어 90초가 걸리고,
// 그렇게 몰아치면 알라딘이 403 으로 막는다.
// 이 대시보드는 여러 사람이 같이 본다. 열 때마다 확인하도록 해 뒀으니, 네 명이
// 동시에 열면 서점 요청도 네 배가 된다. 알라딘이 403으로 막았던 것이 이런 몰아침
// 때문이었다. 이미 돌고 있는 확인이 있으면 새로 찌르지 않고 그 결과를 같이 쓴다.
let realtimeCollection = null;

function collectRealtimeOnce(options = {}) {
  if (realtimeCollection && !options.force) {
    return realtimeCollection;
  }

  const run = (async () => {
    const probe = await probeRealtimeSources({ force: options.force === true });
    const changedStores = new Set(
      probe.results.filter((entry) => entry.changed && entry.storeId).map((e) => e.storeId)
    );

    if (!changedStores.size && !options.force) {
      return { probe, changed: false };
    }

    await refreshRealtimeSources(
      new Set(REALTIME_PROBE_IDS),
      changedStores.size ? changedStores : null
    );

    return { probe, changed: true };
  })();

  realtimeCollection = run;

  // 실패했든 성공했든 자리를 비워야 다음 확인이 돈다. 비우지 않으면 한 번 실패한
  // 약속을 계속 돌려주게 된다.
  return run.finally(() => {
    if (realtimeCollection === run) {
      realtimeCollection = null;
    }
  });
}

// 종합 실시간은 한 시간에 한 번 바뀐다(교보 매시 :02, 알라딘 :12, 예스24 :51 무렵 —
// 2026-12-03 관찰). 회차가 1분이 된 뒤로 이 목록을 1분마다 통째로 받으면 예스24 는 하루
// 수천 쪽이 된다. 그래서 방금 바뀐 목록은 쉬엄쉬엄 본다: 바뀐 지 50분이 안 됐으면 5분에 한 번,
// 다음 것이 올라올 때가 되면(50분 뒤부터) 회차마다. 서점이 한 시간 안에 한 번 더 바꾸더라도
// 5분 안에는 알아챈다 — 5분 회차이던 때와 같다.
const REALTIME_PROBE_EAGER_AFTER_MS = 50 * 60 * 1000;
const REALTIME_PROBE_SLOW_MS = 4.5 * 60 * 1000;

function realtimeProbeCanRest(id, now) {
  const known = (cache.get(id) || {}).payload;

  if (!known || known.stale || known.error) {
    return null;
  }

  const changedAgo = now - (Date.parse(known.updatedAt || "") || 0);
  const checkedAgo = now - (Date.parse(known.checkedAt || "") || 0);

  return changedAgo < REALTIME_PROBE_EAGER_AFTER_MS && checkedAgo < REALTIME_PROBE_SLOW_MS
    ? known
    : null;
}

async function probeRealtimeSources(options = {}) {
  const probeIds = REALTIME_PROBE_IDS.filter((id) =>
    ownsStore((sourceById.get(id) || {}).storeId)
  );
  const results = await Promise.all(
    probeIds.map(async (id) => {
      const storeId = (sourceById.get(id) || {}).storeId || "";
      const resting = options.force ? null : realtimeProbeCanRest(id, Date.now());

      if (resting) {
        return { id, storeId, changed: false, stamp: resting.sourceStamp || "", ok: true, rested: true };
      }

      const before = await lastKnownFingerprint(id);

      try {
        // 회차마다(1분) 받는 목록이다. 순위가 그대로면 행을 다시 쓰지 않는다.
        const fresh = await loadSource(id, { force: true, lazyWrite: true });
        const after = rankingFingerprint(fresh);

        return {
          id,
          storeId,
          // 수집이 실패해 예전 캐시를 돌려받은 것(stale)은 "바뀌었다"가 아니다.
          changed: !fresh.stale && Boolean(after) && (!before || after !== before),
          stamp: fresh.sourceStamp || "",
          ok: !fresh.stale
        };
      } catch (error) {
        console.error(`[collect] probe ${id}:`, error);
        return { id, storeId, changed: false, stamp: "", ok: false };
      }
    })
  );

  return { changed: results.some((entry) => entry.changed), results };
}

async function refreshStandardSources() {
  const standardIds = SOURCES.filter(
    (source) => !source.realtime && ownsStore(source.storeId)
  ).map((source) => source.id);
  await Promise.all(
    standardIds.map((id) =>
      loadSource(id, { force: true }).catch((error) => {
        console.error(`[scheduler] ${id}:`, error);
      })
    )
  );
}

// ── 서점 따라가기 ─────────────────────────────────────────────────────────
//
// 일간·주간·월간도 실시간처럼 "서점이 바꾼 것을 보고" 받는다.
//
// 예전에는 이 목록들을 6시간마다(03·09·15·21시) 한꺼번에 받았다. 그런데 서점이 새 집계를
// 올리는 때는 그 시각과 무관하다. 순위 이력으로 세어 보니(2026-11-20 ~ 12-03):
//   교보 일간·온라인 주간   03:05~04:35 사이에 바뀌는데 화면은 09:04 에 따라갔다
//   알라딘 주간             03:04~06:54 사이에 바뀌는데 화면은 09:04 에 따라갔다
//   알라딘 일간             자정 무렵 바뀌는데 화면은 03:04 에 따라갔다
//   교보 종합 주간          수요일 09~12시 사이에 바뀌는데 화면은 15:05 에 따라갔다
// 즉 매일 아침 09시까지 화면의 일간·주간은 전날 것이었다. 읽는 법이 틀린 것이 아니라
// 늦게 본 것이다 — 같은 날 낮에 서점에서 목록 261개를 직접 받아 견주니 259개가 같았고,
// 다른 하나는 종합 실시간과 따로 움직인 알라딘 분야 실시간이었다.
//
// 그래서 회차(1분 — 2026-12-03 오후까지는 5분)마다
//   1) 묶음의 기준 목록(종합 일간·주간…)이 바뀌었는지 보고(교보는 API 한 번, 예스24·
//      알라딘은 첫 쪽 한 장), 바뀌었으면 기준 목록을 온전히 다시 받는다.
//   2) 기준 목록이 바뀐 묶음의 분야 목록 가운데 아직 따라오지 않은 것을 다시 받는다
//      (followDueReason).
//   3) 상상스퀘어 책이 올라 있는 목록은 기준 목록이 그대로여도 돌아가며 다시 본다
//      (followRotation) — 기준 목록과 따로 움직이는 변화까지 잡으려는 것이다.
// 무엇을 다시 받을지는 저장된 값(받은 시각·바뀐 시각·기준 날짜)만 보고 정한다. 따로
// 기억해 두는 것이 없어서 수집기가 다시 떠도, 요청마다 새로 뜨는 Vercel(알라딘)에서도
// 같은 판단이 나온다.
//
// 6시간마다 하는 전수 수집은 그대로 둔다. 이제는 "놓친 것이 있는지 세는 검사"다 —
// 따라가기가 제대로 돌면 전수 수집이 새로 발견하는 변화는 없어야 한다(followLateChanges).

// 기준 목록이 바뀐 뒤 이 시간 동안만 분야 목록을 쫓는다. 그 뒤는 돌아가며 보기와 전수
// 수집이 맡는다 — 서점이 그 분야만 며칠째 안 올리는 것일 수도 있다.
const FOLLOW_CHASE_LIMIT_MS = 3.5 * HOUR_MS;
// 기준 날짜가 뒤처진 목록은 처음 30분은 2분마다, 그 뒤로는 15분마다 다시 받는다.
// (회차가 5분이던 때는 "회차마다"였다. 1분 회차에 그대로 두면 서점이 아직 안 올린 분야
// 목록 수십 개를 1분마다 두드린다.)
const FOLLOW_CHASE_EAGER_MS = 30 * 60 * 1000;
const FOLLOW_CHASE_EAGER_GAP_MS = 2 * 60 * 1000;
const FOLLOW_CHASE_SLOW_MS = 15 * 60 * 1000;
// 기준 날짜가 없는 목록은 "다시 받았는데 그대로"가 아직 안 올라온 것인지 정말 그대로인지
// 가릴 수 없다. 기준 목록이 바뀐 뒤 이만큼 지날 때마다 한 번씩 더 받아 본다 — 바뀐 것이
// 보이면 그 목록은 거기서 끝이라, 늦게 올라오는 분야만 끝까지 쫓게 된다. 실시간은 한 시간
// 안에 기준 목록이 또 바뀌어 처음부터 다시 받으므로 짧게 둔다.
//
// 처음 두 번(2분·5분)은 "종합이 바뀌고 몇 분 뒤에 분야가 따라 바뀌는" 경우를 바로 잡으려는
// 것이다 — 알라딘 분야 실시간은 종합과 같이 바뀌거나 길어야 2분 30초 뒤에 바뀐다
// (2026-12-03 55분 관찰). 10분부터 보던 때는 그 분야가 10분 동안 서점과 달랐다.
const FOLLOW_SETTLE_CHECKS_MS = {
  realtime: [2, 5, 10, 30].map((minutes) => minutes * 60 * 1000),
  fixed: [2, 5, 10, 30, 60, 120, 180].map((minutes) => minutes * 60 * 1000)
};
// 돌아가며 다시 보는 간격. 상상스퀘어 책이 올라 있는 목록(그 순위가 첫 화면 카드에 그대로
// 나간다)만 돌아가며 본다. 기준 목록과 따로 움직이는 변화가 있더라도 이 목록들은 이 간격
// 안에 따라간다. 나머지 목록은 위의 쫓기와 전수 수집이 맡는다. 고정 목록의 간격을 한
// 시간보다 짧게 둔 것은 순위 대조 검사가 한 시간에 한 번 돌기 때문이다 — 두 검사 연속으로
// 같은 자리가 서점보다 늦으면 놓친 것으로 보고 알린다(scripts/notifier.js 의 drift).
const FOLLOW_ROTATE_MS = {
  realtime: { focus: 15 * 60 * 1000, other: 0 },
  fixed: { focus: 50 * 60 * 1000, other: 0 }
};
// 한 회차에 돌아가며 다시 볼 목록 수(2026-12-03 에 세어 보니 상상스퀘어 책이 있는 분야
// 목록은 알라딘 고정 16·실시간 6, 교보 고정 12, 예스24 고정 15·실시간 8 개였다).
//   교보    고정 목록은 같은 기준 날짜 안에서도 순위가 움직인다(rankingContentKey 설명).
//           목록 하나가 API 요청 한 번이라 싸다. 실시간 분야는 종합 실시간에서 나눠 쓴다.
//   알라딘  기준 날짜를 적지 않아 따라왔는지 알 길이 없다.
//   예스24  두지 않는다. 일간은 날짜, 실시간은 시각을 목록마다 적어 줘서 위의 쫓기로 알 수
//           있고, 주간은 한 주에 한 번 바뀐다. 목록 하나가 5쪽이라 돌려 보기에는 비싸다.
const FOLLOW_ROTATE_LIMIT = {
  kyobo: { realtime: 0, fixed: 2 },
  aladin: { realtime: 3, fixed: 2 }
};
// 한 회차에 서점 하나에서 다시 받을 목록 수의 상한. 넘친 것은 다음 회차가 받는다.
const FOLLOW_ROUND_LIMIT = { kyobo: 60, yes24: 30, aladin: 40 };
// 덜 받아 직전 목록을 붙든 것(held)은 이만큼 쉬었다 다시 받는다(loadSource 가 잡아 둔 간격과
// 같다). 받다가 실패한 것은 이보다 빨리 다시 받는다 — FETCH_RETRY_STEPS_MS(2분·5분·20분).
// 예전에는 실패도 20분을 쉬어서, 서점이 순위를 바꾼 그때 한 번 시간 초과가 나면 그 분야가
// 20분 동안 서점과 달랐다.
const FOLLOW_RETRY_MS = INCOMPLETE_RETRY_MS;
// 한 회차에 서점 하나에서 "실패해서 다시 받는" 목록 수의 상한. 서점이 한동안 내려갔다 돌아온
// 직후에 수십 개를 한꺼번에 두드리지 않는다 — 넘친 것은 다음 회차가 받는다.
const FOLLOW_RETRY_ROUND_LIMIT = 8;
// 한국 시간 10:00~10:25 에는 분야 목록을 무더기로 받지 않는다(scripts/collector.js 의
// ALL_SCOPE_HOURS 설명 — admin 배치가 같은 IP 로 같은 서점을 긁는 시간이다). 기준
// 목록 확인은 요청 몇 건이라 그대로 한다.
const FOLLOW_QUIET_KST = [[10 * 60, 10 * 60 + 25]];
// 전수 수집이 찾아낸 변화를 "놓친 것"으로 세는 기준. 기준 목록이 바뀐 지 이만큼
// 지났는데도 분야 목록이 그제야 바뀌었으면 따라가기가 놓친 것이다.
const FOLLOW_LATE_MS = 15 * 60 * 1000;
// 바뀐 것을 본 고정 목록은 이만큼 뒤에 한 번 더 받아 굳었는지 본다(followDueReason 의 confirm).
const FOLLOW_CONFIRM_MS = 10 * 60 * 1000;
// 예스24·알라딘의 기준 목록은 회차마다 첫 쪽만 본다. 첫 쪽 아래(예스24 25위~, 알라딘 51위~)만
// 움직인 것은 그걸로 알 수 없으므로 이 간격으로 목록 전체를 다시 받는다.
const FOLLOW_SENTINEL_FULL_MS = 55 * 60 * 1000;
// 기준 목록보다 이만큼 앞서 바뀐 분야 목록은 같은 때 바뀐 것으로 친다. 전수 수집은
// 목록을 한꺼번에 받아서 분야 목록이 기준 목록보다 몇 초~2분 먼저 저장되기도 한다.
// 그걸 "기준 목록이 바뀐 뒤로 그대로"로 읽으면 이미 바뀐 목록을 세 시간 동안 쫓는다.
const FOLLOW_SAME_BATCH_MS = 3 * 60 * 1000;
// 알라딘은 새벽에 분야 목록을 먼저 바꾸고 종합 목록을 나중에 바꾼다. 2026-12-06 주간은 분야
// 20개가 05:42 전에, 5개가 06:34~06:40, 5개가 06:46 에 바뀌었고 종합은 06:46·06:57 에야
// 바뀌었다. 종합만 기준으로 삼으면 그 한두 시간 동안 분야 목록이 서점보다 늦다(그날은 마침
// 05:41 에 수집기가 새로 떠서 전수 수집이 29개를 "그제야 찾음"으로 잡았다 — 평소에는 06:46
// 종합이 바뀔 때 따라잡혀서 어떤 지표에도 안 남는다).
// 그래서 이 시간대(한국 시각, 분)에는 분야 목록도 돌아가며 보고, 분야 하나가 종합보다 먼저
// 바뀐 것을 보면 그때를 묶음이 바뀐 때로 친다(followFlipAt) — 나머지 분야를 바로 다시 받는다.
// 일간 시간대는 12-06 종합 일간이 01:50 에 바뀐 것과 "자정 무렵"(12-03 관찰)에 맞춘 내 짐작이다.
const FOLLOW_LEAD_KST = {
  daily: [23 * 60, 3 * 60],
  weekly: [2 * 60, 8 * 60]
};
// 그 시간대에 분야 목록 하나를 다시 보는 간격. 분야 30개 남짓이 한 회차(1분)에 하나꼴이다.
const FOLLOW_LEAD_ROTATE_MS = 30 * 60 * 1000;

function inFollowLeadWindow(group, t) {
  if (!group || !group.lead || !Number.isFinite(t)) {
    return false;
  }

  const kst = new Date(t + 9 * HOUR_MS);
  const minutes = kst.getUTCHours() * 60 + kst.getUTCMinutes();
  const [from, to] = group.lead;

  // 23:00~03:00 처럼 자정을 넘는 시간대도 있다.
  return from <= to ? minutes >= from && minutes < to : minutes >= from || minutes < to;
}

// 이 묶음이 마지막으로 바뀐 때. 보통은 기준 목록(종합)이 바뀐 때다. 알라딘처럼 분야가 먼저
// 바뀌는 묶음은, 그 시간대에 분야 목록이 기준 목록보다 FOLLOW_LATE_MS 넘게 뒤에 바뀌었으면
// 그때로 당긴다. 같은 때 함께 바뀐 분야(그 15분 안)로는 다시 당기지 않는다 — 분야마다
// 묶음 전체를 다시 받지 않도록. 저장된 행만 보고 정하므로 요청마다 새로 뜨는 Vercel 도 같다.
function followFlipAt(group, sentinel, meta) {
  let flipAt = Date.parse((sentinel && sentinel.updatedAt) || "");

  if (!group.lead || !Number.isFinite(flipAt)) {
    return flipAt;
  }

  const changes = group.members
    .map((id) => Date.parse(((meta && meta.get(id)) || {}).updatedAt || ""))
    .filter((t) => Number.isFinite(t))
    .sort((a, b) => a - b);

  for (const t of changes) {
    if (t > flipAt + FOLLOW_LATE_MS && inFollowLeadWindow(group, t)) {
      flipAt = t;
    }
  }

  return flipAt;
}

function followMembers(storeId, period) {
  return SOURCES.filter(
    (source) =>
      source.storeId === storeId &&
      source.group === "category" &&
      !source.derived &&
      (period === "realtime" ? source.realtime : !source.realtime && source.period === period)
  ).map((source) => source.id);
}

// 같은 때 같이 바뀌는 목록의 묶음. sentinel 이 그 묶음의 기준 목록(종합)이다.
//   stamped   목록마다 서점이 기준 날짜를 적어 준다 — 분야 목록의 날짜가 기준 목록과
//             같으면 따라온 것이다. 예스24 주간은 날짜를 목록 페이지가 아니라 주 선택
//             목록에서 한 번 받아 나눠 쓰므로(resolveYes24WeekStamp) 목록별 신호가 못 된다.
//   realtime  기준 목록은 실시간 확인(probeRealtimeSources)이 이미 받는다.
const FOLLOW_GROUPS = [
  { key: "kyobo-daily", storeId: "kyobo", label: "교보 일간", sentinel: "kyobo-online-daily", period: "daily", stamped: true },
  { key: "kyobo-weekly", storeId: "kyobo", label: "교보 주간", sentinel: "kyobo-online-weekly", period: "weekly", stamped: true },
  { key: "kyobo-total-weekly", storeId: "kyobo", label: "교보 종합 주간", sentinel: "kyobo-total-weekly", period: "", stamped: true },
  { key: "kyobo-monthly", storeId: "kyobo", label: "교보 월간", sentinel: "kyobo-online-monthly", period: "", stamped: true },
  { key: "yes24-daily", storeId: "yes24", label: "예스24 일간", sentinel: "yes24-day", period: "daily", stamped: true },
  { key: "yes24-weekly", storeId: "yes24", label: "예스24 주간", sentinel: "yes24-bestseller", period: "weekly", stamped: false },
  { key: "aladin-daily", storeId: "aladin", label: "알라딘 일간", sentinel: "aladin-daily", period: "daily", stamped: false, lead: FOLLOW_LEAD_KST.daily },
  { key: "aladin-weekly", storeId: "aladin", label: "알라딘 주간", sentinel: "aladin-weekly", period: "weekly", stamped: false, lead: FOLLOW_LEAD_KST.weekly },
  { key: "yes24-realtime", storeId: "yes24", label: "예스24 실시간", sentinel: "yes24-realtime", period: "realtime", stamped: true, realtime: true },
  { key: "aladin-realtime", storeId: "aladin", label: "알라딘 실시간", sentinel: "aladin-now", period: "realtime", stamped: false, realtime: true }
].map((group) => ({
  ...group,
  realtime: group.realtime === true,
  members: group.period ? followMembers(group.storeId, group.period) : []
}));

function followMetaOf(payload, waitUntil = 0) {
  return {
    updatedAt: payload.updatedAt || "",
    checkedAt: payload.checkedAt || "",
    sourceStamp: payload.sourceStamp || "",
    focusKey: payload.focusKey || "",
    probeKey: payload.probeKey || "",
    waitUntil
  };
}

// 목록마다 판단에 쓰는 값만 받는다. 목록 본문은 받지 않는다(행 하나가 50KB 안팎이다).
async function readSourceMeta(ids) {
  const meta = new Map();

  if (!ids.length) {
    return meta;
  }

  if (getSupabaseConfig()) {
    for (let index = 0; index < ids.length; index += 80) {
      const rows = await supabaseRequest(
        "source_snapshots?select=id,updatedAt:payload->>updatedAt,checkedAt:payload->>checkedAt," +
          "sourceStamp:payload->>sourceStamp,focusKey:payload->>focusKey,probeKey:payload->>probeKey" +
          `&id=in.(${ids
            .slice(index, index + 80)
            .map(encodeURIComponent)
            .join(",")})`
      );

      (Array.isArray(rows) ? rows : []).forEach((row) => {
        meta.set(row.id, followMetaOf(row));
      });
    }

    return meta;
  }

  // Supabase 없이 돌릴 때(시험)는 같은 폴더의 파일 캐시를 본다.
  await Promise.all(
    ids.map(async (id) => {
      try {
        const parsed = JSON.parse(await fs.readFile(getSourceCachePath(id), "utf8"));

        if (parsed && parsed.payload) {
          meta.set(id, followMetaOf(parsed.payload));
        }
      } catch (error) {
        // 행이 없다.
      }
    })
  );

  return meta;
}

// 저장소에서 읽어 온 값을 들고 있는다. 수집기는 맡은 서점의 행을 혼자 쓰므로, 한 번
// 읽은 뒤로는 제 손으로 받은 값(cache)만 따라가면 된다.
const followMetaMemo = new Map();
// 따라가다 실패한 목록을 다시 받을 시각.
const followRetryAt = new Map();

// 이 목록을 다시 받기까지 쉬는 시각. 덜 받아서 직전 목록을 붙들고 있으면(findHoldReason)
// 그 만료가, 받다가 실패했으면 followRetryAt 이 그 시각이다.
//
// 요청 하나 동안만 서점을 맡는 프로세스(Vercel)도 이것만은 제 기억을 쓴다. 실패·보류는
// 저장된 행을 건드리지 않아서 행만 보면 "방금 받다가 안 됐다"를 알 수 없고, 그러면 못 받는
// 목록을 회차마다 다시 두드린다(알라딘 분야 목록 40개 × 2쪽을 5분마다, 길게는 3시간 반).
// 기억이 묵었더라도 — 다른 인스턴스가 그사이 받았어도 — 늦추기만 하므로 해가 없다.
function followWaitUntil(id) {
  const cached = cache.get(id);
  const heldUntil = cached && cached.payload && cached.payload.stale ? cached.expiresAt : 0;

  return Math.max(Number.isFinite(heldUntil) ? heldUntil : 0, followRetryAt.get(id) || 0);
}

async function readFollowMeta(ids) {
  const meta = new Map();
  // 요청 하나 동안만 서점을 맡은 프로세스(Vercel)는 순위 값은 메모리를 믿지 않는다. 같은
  // 행을 다른 인스턴스가 그사이 새로 썼을 수 있다.
  const scoped = Boolean(collectScope.getStore());
  const missing = [];

  for (const id of ids) {
    const cached = scoped ? null : cache.get(id);

    if (cached && cached.payload && cached.payload.checkedAt) {
      meta.set(id, followMetaOf(cached.payload, followWaitUntil(id)));
    } else if (!scoped && followMetaMemo.has(id)) {
      meta.set(id, { ...followMetaMemo.get(id), waitUntil: followWaitUntil(id) });
    } else {
      missing.push(id);
    }
  }

  if (missing.length) {
    const rows = await readSourceMeta(missing);

    rows.forEach((value, id) => {
      meta.set(id, { ...value, waitUntil: followWaitUntil(id) });

      if (!scoped) {
        followMetaMemo.set(id, value);
      }
    });
  }

  // 한 번도 저장된 적 없는 목록(받을 때마다 실패하는 목록)도 쉬는 시각은 지킨다. 행이
  // 없다고 빈 채로 두면 "아직 안 받은 목록"으로 보여 회차마다 다시 받는다.
  const now = Date.now();

  for (const id of ids) {
    if (!meta.has(id)) {
      const waitUntil = followWaitUntil(id);

      if (waitUntil > now) {
        meta.set(id, followMetaOf({}, waitUntil));
      }
    }
  }

  return meta;
}

// 이 분야 목록을 지금 다시 받아야 하는가. 받아야 하면 이유를, 아니면 "" 를 돌려준다.
//   new     기준 목록이 바뀐 뒤로 아직 받지 않았다.
//   behind  받았는데 기준 날짜가 기준 목록보다 뒤처져 있다(서점이 그 분야를 아직 안 올렸다).
//   settle  받았는데 순위가 그대로다. 기준 날짜가 없어 따라온 것인지 알 수 없다.
//   confirm 바뀐 것을 받았다. 서점이 올리는 도중이었을 수 있어 한 번 더 받아 본다.
function followDueReason(group, sentinel, member, now, groupFlipAt) {
  // 묶음이 바뀐 때. 넘겨받지 않으면 기준 목록이 바뀐 때다(followFlipAt).
  const flipAt = Number.isFinite(groupFlipAt)
    ? groupFlipAt
    : Date.parse((sentinel && sentinel.updatedAt) || "");

  if (!Number.isFinite(flipAt)) {
    return "";
  }

  const age = now - flipAt;

  if (age < 0 || age > FOLLOW_CHASE_LIMIT_MS) {
    return "";
  }

  if (!member) {
    return "new";
  }

  if (member.waitUntil > now) {
    return "";
  }

  const checked = Date.parse(member.checkedAt || "") || 0;

  if (checked < flipAt) {
    return "new";
  }

  const changed = Date.parse(member.updatedAt || "") || 0;
  const stamped = group.stamped && sentinel.sourceStamp && member.sourceStamp;

  if (stamped && member.sourceStamp !== sentinel.sourceStamp) {
    const gap = age < FOLLOW_CHASE_EAGER_MS ? FOLLOW_CHASE_EAGER_GAP_MS : FOLLOW_CHASE_SLOW_MS;

    return now - checked >= gap ? "behind" : "";
  }

  if (!stamped && changed < flipAt - FOLLOW_SAME_BATCH_MS) {
    for (const wait of FOLLOW_SETTLE_CHECKS_MS[group.realtime ? "realtime" : "fixed"]) {
      if (age >= wait && checked < flipAt + wait) {
        return "settle";
      }
    }

    return "";
  }

  // 바뀐 것을 본 목록도 조금 뒤에 한 번 더 받는다. 서점이 새 집계를 올리는 도중에 받았으면
  // 그 뒤에 마저 바뀐 순위를 놓친다 — 예전에는 서점이 다 올린 지 몇 시간 뒤에 받아서 없던
  // 일인데, 이제는 서점이 바꾸는 바로 그때 받는다. 또 바뀌어 있으면 거기서 다시 센다.
  if (
    !group.realtime &&
    changed >= flipAt - FOLLOW_SAME_BATCH_MS &&
    now >= changed + FOLLOW_CONFIRM_MS &&
    checked < changed + FOLLOW_CONFIRM_MS
  ) {
    return "confirm";
  }

  return "";
}

// 상상스퀘어 책이 올라 있는 목록 가운데 오래 안 본 것을 고른다(서점별·종류별 상한까지).
function followRotation(groups, meta, now, taken, options = {}) {
  const picked = [];
  const byBucket = new Map();

  for (const group of groups) {
    if (options.realtimeOnly && !group.realtime) {
      continue;
    }

    const kind = group.realtime ? "realtime" : "fixed";
    const limit = (FOLLOW_ROTATE_LIMIT[group.storeId] || {})[kind] || 0;

    if (!limit) {
      continue;
    }

    const bucketKey = `${group.storeId}:${kind}`;
    const bucket = byBucket.get(bucketKey) || { limit, candidates: [] };
    byBucket.set(bucketKey, bucket);

    for (const id of group.members) {
      const member = meta.get(id);

      if (!member || taken.has(id) || member.waitUntil > now) {
        continue;
      }

      const hasFocus = Boolean(member.focusKey) && member.focusKey !== "-";
      // 분야가 종합보다 먼저 바뀌는 시간대에는 상상스퀘어 책이 없는 분야도 돌아가며 본다.
      const other = inFollowLeadWindow(group, now) ? FOLLOW_LEAD_ROTATE_MS : FOLLOW_ROTATE_MS[kind].other;
      const every = hasFocus ? Math.min(FOLLOW_ROTATE_MS[kind].focus, other || Infinity) : other;
      const checked = Date.parse(member.checkedAt || "") || 0;

      if (every && now - checked >= every) {
        bucket.candidates.push({ id, overdue: (now - checked) / every });
      }
    }
  }

  byBucket.forEach((bucket) => {
    bucket.candidates
      .sort((a, b) => b.overdue - a.overdue)
      .slice(0, bucket.limit)
      .forEach((entry) => picked.push(entry.id));
  });

  return picked;
}

function inFollowQuietWindow(now) {
  const kst = new Date(now + 9 * HOUR_MS);
  const minutes = kst.getUTCHours() * 60 + kst.getUTCMinutes();

  return FOLLOW_QUIET_KST.some(([from, to]) => minutes >= from && minutes < to);
}

// 기준 목록의 첫 쪽만 받아 저장된 값과 견준다. 바뀌었으면 true.
// 교보는 API 한 번이 목록 전체라 견줄 것 없이 그냥 다시 받는다(늘 true).
async function probeFixedSentinel(group, known) {
  const definition = sourceById.get(group.sentinel);
  const upTo = PROBE_RANKS[definition.storeId];

  if (!upTo) {
    return true;
  }

  const html = await fetchText(definition.sourceUrl, { accept: "text/html,application/xhtml+xml" });
  let items;
  let stamp = "";

  if (definition.storeId === "yes24") {
    items = html
      .split(/<li class="[^"]*" data-goods-no="/)
      .slice(1)
      .map(mapYes24Block)
      .filter(Boolean);
    stamp = definition.period === "daily" ? parseYes24DayStamp(html) : "";
  } else {
    items = html
      .split(/<div class="ss_book_box"[^>]*>/)
      .slice(1)
      .map(mapAladinBlock)
      .filter(Boolean);
  }

  items = dedupeByRank(items);

  if (!items.length) {
    throw new Error(`${group.label} 첫 페이지에서 목록을 찾지 못했습니다: ${definition.sourceUrl}`);
  }

  // 견줄 값이 아직 없다(이 값을 저장하기 전에 쓴 행). 한 번 온전히 받으면 생긴다.
  if (!known || !known.probeKey) {
    return true;
  }

  if (group.stamped && stamp && known.sourceStamp && stamp !== known.sourceStamp) {
    return true;
  }

  return probeKeyOf(definition.storeId, items) !== known.probeKey;
}

// 기준 목록을 첫 쪽만 보지 않고 통째로 다시 받을 때인가. 오래 안 받았거나, 바뀐 뒤로
// 굳었는지 아직 다시 보지 않았을 때다.
function followSentinelOverdue(known, now) {
  if (!known || !known.checkedAt) {
    return false;
  }

  const checked = Date.parse(known.checkedAt) || 0;
  const changed = Date.parse(known.updatedAt || "") || 0;

  if (now - checked >= FOLLOW_SENTINEL_FULL_MS) {
    return true;
  }

  return now >= changed + FOLLOW_CONFIRM_MS && checked < changed + FOLLOW_CONFIRM_MS;
}

// 서점 따라가기 한 회차. options.blocked 는 이번 회차에 이미 응답이 없던 서점이다
// — 답하지 않는 서점을 목록 수십 개로 다시 두드리지 않는다.
async function followStores(options = {}) {
  const startedAt = Date.now();
  const report = {
    flips: [],
    reloaded: { new: 0, behind: 0, settle: 0, confirm: 0, retry: 0, rotate: 0 },
    changed: 0,
    visible: false,
    failed: 0,
    deferred: 0,
    blocked: []
  };
  const groups = FOLLOW_GROUPS.filter((group) => ownsStore(group.storeId));

  if (!groups.length) {
    return report;
  }

  // 받다가 실패한 목록도 같이 읽는다(아래 4). 묶음에 들지 않은 목록일 수 있다.
  const failedIds = [...fetchFailedAt.keys()].filter((id) => {
    const definition = sourceById.get(id);

    return Boolean(definition) && ownsStore(definition.storeId);
  });
  const ids = [
    ...new Set([...groups.flatMap((group) => [group.sentinel, ...group.members]), ...failedIds])
  ];
  const meta = await readFollowMeta(ids);
  const blocked = new Set(options.blocked || []);
  const scoped = Boolean(collectScope.getStore());

  const load = async (id, loadOptions = {}) => {
    const before = meta.get(id) || null;
    const previous = scoped ? null : (cache.get(id) || {}).payload || null;
    const definition = sourceById.get(id);

    // 요청 하나 동안만 서점을 맡는 프로세스는 들고 있던 사본을 버리고 저장된 행과 견준다
    // (loadSource 는 메모리에 없으면 저장된 행을 직전 값으로 쓴다). 사본이 묵어 있으면 —
    // 그사이 다른 인스턴스가 새 값을 받아 저장했으면 — 저장된 것과 똑같은 순위를 받고도
    // "방금 바뀌었다"고 적는다. 기준 목록이 그러면 분야 목록 30여 개를 헛되이 다시 받는다.
    if (scoped) {
      cache.delete(id);
    }

    const payload = await loadSource(id, { force: true, lazyWrite: loadOptions.lazyWrite === true });
    const ok = !payload.stale && !payload.error;

    if (!ok) {
      // 붙든 것(held)은 loadSource 가 제 간격으로 다시 받게 해 두었다. 실패는 여기서 쉰다.
      const held = payload.cacheState === "held";

      // 실패는 처음에는 2분, 거듭되면 20분까지 벌려 쉰다(FETCH_RETRY_STEPS_MS).
      const wait = held ? FOLLOW_RETRY_MS : fetchRetryWaitMs(id);

      if (!held) {
        report.failed += 1;
        followRetryAt.set(id, Date.now() + wait);
      }

      meta.set(id, { ...(before || followMetaOf({})), waitUntil: Date.now() + wait });
      return { id, ok: false, held, changed: false };
    }

    followRetryAt.delete(id);
    meta.set(id, followMetaOf(payload));

    const changed = payload.updatedAt !== ((before && before.updatedAt) || "");

    if (changed) {
      report.changed += 1;

      // 분야 목록은 상상스퀘어 책의 자리가 달라졌을 때만 첫 화면이 달라진다(focusKeyOf).
      if (
        definition.group !== "category" ||
        !previous ||
        focusKeyOf(previous.items) !== payload.focusKey
      ) {
        report.visible = true;
      }
    }

    return { id, ok: true, changed, payload };
  };

  // 1) 기준 목록.
  await Promise.all(
    groups
      .filter((group) => !group.realtime && !blocked.has(group.storeId))
      .map(async (group) => {
        const known = meta.get(group.sentinel);

        if (known && known.waitUntil > startedAt) {
          return;
        }

        try {
          if (
            !followSentinelOverdue(known, startedAt) &&
            !(await probeFixedSentinel(group, known))
          ) {
            return;
          }

          // 주 범위(기준 날짜)를 6시간 들고 있는다. 새 주가 올라온 것이면 옛 범위가 붙는다.
          if (group.key === "yes24-weekly") {
            yes24WeekCache.clear();
          }

          // 기준 목록은 회차마다 본다(교보는 통째로 받는 것이 곧 보는 것이다). 순위가
          // 그대로면 행을 다시 쓰지 않는다.
          const result = await load(group.sentinel, { lazyWrite: true });

          if (!result.ok) {
            // 기준 목록을 못 받았으면 이 서점의 분야 목록도 이번 회차에는 받지 않는다.
            // 덜 받아 붙든 것(held)은 서점이 답은 한 것이라 막지 않는다 — 기준 목록의
            // "바뀐 시각"이 그대로라 이 묶음의 분야 목록은 어차피 다시 받을 것이 없다.
            if (!result.held) {
              blocked.add(group.storeId);
            }
          } else if (result.changed) {
            report.flips.push({
              group: group.key,
              label: group.label,
              stamp: result.payload.sourceStamp || "",
              members: group.members.length
            });
          }
        } catch (error) {
          report.failed += 1;
          blocked.add(group.storeId);
          console.error(`[follow] ${group.label} 기준 목록 확인 실패:`, error.message || error);
        }
      })
  );

  // 2) 따라오지 않은 분야 목록, 3) 돌아가며 다시 볼 목록.
  const now = Date.now();
  const quiet = inFollowQuietWindow(now);
  const due = [];
  const taken = new Set();
  const order = { new: 0, behind: 1, settle: 2, confirm: 3, retry: 4, rotate: 5 };

  // 분야가 먼저 바뀐 것을 이번 회차에 새로 알아챘는지 보려고, 받기 전의 "묶음이 바뀐 때"를 둔다.
  const flipBefore = new Map();

  for (const group of groups) {
    if (blocked.has(group.storeId)) {
      continue;
    }

    const sentinel = meta.get(group.sentinel);
    const flipAt = followFlipAt(group, sentinel, meta);

    flipBefore.set(group.key, flipAt);

    for (const id of group.members) {
      const why = followDueReason(group, sentinel, meta.get(id), now, flipAt);

      if (!why) {
        continue;
      }

      // 실시간 분야 목록은 서너 개씩이라 조용한 시간에도 받는다.
      if (quiet && !group.realtime) {
        report.deferred += 1;
        continue;
      }

      due.push({ id, why, storeId: group.storeId });
      taken.add(id);
    }
  }

  followRotation(
    groups.filter((group) => !blocked.has(group.storeId)),
    meta,
    now,
    taken,
    { realtimeOnly: quiet }
  ).forEach((id) => {
    due.push({ id, why: "rotate", storeId: sourceById.get(id).storeId });
    taken.add(id);
  });

  // 4) 받다가 실패한 목록. 어느 길에서 실패했든(전수 수집 포함) 잠깐 쉬었다 다시 받는다.
  //    위에서 이미 받기로 한 목록은 그 이유로 받는다 — 성공하면 실패 기록도 지워진다.
  const retrying = new Map();

  for (const id of failedIds) {
    const failure = fetchFailedAt.get(id);
    const definition = sourceById.get(id);
    const known = meta.get(id);

    if (
      !failure ||
      taken.has(id) ||
      blocked.has(definition.storeId) ||
      now < failure.last + fetchRetryWaitMs(id) ||
      (known && known.waitUntil > now)
    ) {
      continue;
    }

    const used = retrying.get(definition.storeId) || 0;

    if ((quiet && !definition.realtime) || used >= FOLLOW_RETRY_ROUND_LIMIT) {
      report.deferred += 1;
      continue;
    }

    retrying.set(definition.storeId, used + 1);
    due.push({ id, why: "retry", storeId: definition.storeId });
    taken.add(id);
  }

  due.sort((a, b) => order[a.why] - order[b.why]);

  const perStore = new Map();
  const picked = due.filter((entry) => {
    const used = perStore.get(entry.storeId) || 0;

    if (used >= (FOLLOW_ROUND_LIMIT[entry.storeId] || 20)) {
      report.deferred += 1;
      return false;
    }

    perStore.set(entry.storeId, used + 1);
    return true;
  });

  await Promise.all(
    picked.map(async (entry) => {
      try {
        const result = await load(entry.id);

        if (result.ok) {
          report.reloaded[entry.why] += 1;
        }
      } catch (error) {
        report.failed += 1;
        console.error(`[follow] ${entry.id}:`, error.message || error);
      }
    })
  );

  // 돌아가며 본 분야 목록이 종합보다 먼저 바뀌어 있었다. 다음 회차가 나머지 분야를 받는다.
  for (const group of groups) {
    if (!group.lead || !flipBefore.has(group.key)) {
      continue;
    }

    const sentinel = meta.get(group.sentinel);
    const before = flipBefore.get(group.key);
    const after = followFlipAt(group, sentinel, meta);
    const sentinelAt = Date.parse((sentinel && sentinel.updatedAt) || "");

    if (Number.isFinite(after) && after > (Number.isFinite(before) ? before : 0) && after > sentinelAt) {
      report.flips.push({
        group: group.key,
        label: `${group.label}(분야 먼저)`,
        stamp: "",
        members: group.members.length,
        lead: true
      });
    }
  }

  report.blocked = [...blocked];
  report.elapsedMs = Date.now() - startedAt;

  return report;
}

// 전수 수집이 그제야 찾아낸 변화. 기준 목록은 그대로인데 분야 목록만 바뀌어 있었다면
// 따라가기가 놓쳤거나, 그 분야가 기준 목록과 따로 움직이는 것이다. 어느 쪽이든 그동안
// 화면이 서점과 달랐다는 뜻이라 세어 둔다(아침 점검에 적는다).
function followLateChanges(before, after, sweepStartedAt) {
  const late = [];

  for (const group of FOLLOW_GROUPS) {
    if (group.realtime || !ownsStore(group.storeId)) {
      continue;
    }

    const sentinelBefore = before.get(group.sentinel);
    const sentinelAfter = after.get(group.sentinel);

    // 기준 목록이 이번 전수 수집에서 바뀌었으면 묶음 전체가 지금 넘어가는 중이다.
    if (
      !sentinelBefore ||
      !sentinelAfter ||
      sentinelBefore.updatedAt !== sentinelAfter.updatedAt
    ) {
      continue;
    }

    // 분야가 먼저 바뀐 것을 따라가기가 이미 알아챘으면 그때부터 잰다.
    const flipAt = followFlipAt(group, sentinelBefore, before) || 0;

    if (sweepStartedAt - flipAt < FOLLOW_LATE_MS) {
      continue;
    }

    for (const id of group.members) {
      const memberBefore = before.get(id);
      const memberAfter = after.get(id);

      if (
        memberBefore &&
        memberAfter &&
        memberBefore.updatedAt &&
        memberAfter.updatedAt !== memberBefore.updatedAt
      ) {
        late.push({ id, storeId: group.storeId, name: sourceById.get(id).name, group: group.label });
      }
    }
  }

  return late;
}

function followFixedIds() {
  return [
    ...new Set(
      FOLLOW_GROUPS.filter((group) => !group.realtime && ownsStore(group.storeId)).flatMap(
        (group) => [group.sentinel, ...group.members]
      )
    )
  ];
}

let snapshotRebuild = null;
let snapshotRebuildForced = null;

// 서점을 마지막으로 들여다본 시각. 스냅샷과 따로 남긴다.
//
// 스냅샷은 순위가 바뀌었을 때만 다시 쓴다(바꾸지 않으면 ▲▼ 비교 기준이 방금으로
// 당겨진다). 그래서 조용한 시간에는 5분마다 확인하고 있어도 화면의 시각이 멈춰
// 있고, 그게 수집이 죽은 것처럼 보였다 — 실제로 여러 번 그렇게 오해했다.
//
// 이 값은 확인할 때마다 갱신되므로 "지금도 보고 있다"를 화면이 말할 수 있다.
const COLLECT_HEARTBEAT_ID = "collect-heartbeat";

async function writeCollectHeartbeat() {
  try {
    await writePersistedSource(
      COLLECT_HEARTBEAT_ID,
      { items: [], checkedAt: new Date().toISOString() },
      Date.now() + 7 * 24 * 60 * 60 * 1000
    );
  } catch (error) {
    // 심장 박동을 못 남긴 것으로 수집을 실패시키지 않는다.
    console.error("[collect] heartbeat write failed:", error);
  }
}

async function readCollectHeartbeat() {
  try {
    const entry = await readPersistedSource(COLLECT_HEARTBEAT_ID);

    return (entry && entry.payload && entry.payload.checkedAt) || "";
  } catch (error) {
    return "";
  }
}

// Refreshing sources is not enough: the snapshot every visitor reads is only
// written by buildDashboard, so without this the dashboard stays frozen at the
// last forced refresh while the source rows keep moving underneath it.
//
// Every path that rebuilds goes through here, including manual refreshes, so
// overlapping requests collapse instead of each writing its own collection --
// two collections seconds apart leave every delta reading zero and make the
// baseline "10 seconds ago" instead of the collection interval.
//
// A caller only joins the in-flight rebuild when that rebuild already forces
// every source the caller asked for. Otherwise it waits and runs its own:
// joining a weaker rebuild would silently drop an explicit refresh request.
function rebuildDashboardSnapshot(reason, forceIds = []) {
  const covered =
    snapshotRebuild &&
    forceIds.every((id) => snapshotRebuildForced && snapshotRebuildForced.has(id));

  if (covered) {
    return snapshotRebuild;
  }

  const previous = snapshotRebuild;
  const forcedSet = new Set(forceIds);

  const run = (async () => {
    if (previous) {
      await previous;
    }

    try {
      const payload = await buildDashboard(forceIds);
      console.log(`[scheduler] dashboard snapshot rebuilt (${reason})`);
      return payload;
    } catch (error) {
      // Swallow rather than reject: the scheduler call sites are fire-and-forget
      // and an unhandled rejection would take the process down. Callers that
      // need the payload check for null.
      console.error(`[scheduler] snapshot rebuild failed (${reason}):`, error);
      return null;
    } finally {
      if (snapshotRebuild === run) {
        snapshotRebuild = null;
        snapshotRebuildForced = null;
      }
    }
  })();

  snapshotRebuild = run;
  snapshotRebuildForced = forcedSet;

  return run;
}

// 시계의 경계에 맞춰 되풀이한다(5분이면 :00 :05 :10 …에 offset 을 더한 때).
// 앞 회차가 길어져도 다음 경계로 넘어갈 뿐 겹치지 않고, 실패해도 다음을 건다.
function repeatOnTheClock(task, intervalMs, offsetMs) {
  const scheduleNext = () => {
    const now = Date.now();
    let next = Math.floor(now / intervalMs) * intervalMs + offsetMs;

    while (next <= now) {
      next += intervalMs;
    }

    setTimeout(async () => {
      try {
        await task();
      } catch (error) {
        console.error("[scheduler] 회차 실패:", error);
      } finally {
        scheduleNext();
      }
    }, next - now);
  };

  scheduleNext();
}

// 스냅샷을 쓰지 않는 수집 — PC 가 알라딘만 맡을 때다. 목록 행만 남기고, 화면에
// 올리는 일(스냅샷)은 GitHub Actions 수집기가 맡는다. 그쪽이 회차마다 바뀐 행을
// 찾아 읽는다(refreshForeignSources).
//
// 주기는 Actions 와 같은 5분이다. 알라딘만 늦으면 세 서점의 수집 시각이 어긋난다.
// Actions 는 경계 + 60초에 돌므로, 이쪽은 경계에 맞춰 먼저 끝내 둔다.
function startRowOnlySchedulers() {
  const refreshStandardAndCatalog = () =>
    Promise.allSettled([
      refreshStandardSources(),
      ownsStore(CATALOG_STORE_ID) ? loadPublisherCatalog({ force: true }) : null
    ]);

  const realtimeTick = async () => {
    const result = await collectRealtimeOnce();
    const changed = result.probe.results
      .filter((entry) => entry.changed)
      .map((entry) => entry.storeId);

    console.log(
      `[scheduler] 실시간 확인 — ${changed.length ? `${changed.join(",")} 바뀜, 다시 받음` : "바뀐 곳 없음"}`
    );
  };

  setTimeout(() => {
    Promise.allSettled([refreshRealtimeSources(), refreshStandardAndCatalog()]).then(() => {
      console.log(`[scheduler] 첫 수집을 마쳤습니다. 이제 ${COLLECT_INTERVAL_MINUTES}분마다 확인합니다.`);
      repeatOnTheClock(realtimeTick, COLLECT_INTERVAL_MINUTES * 60 * 1000, 0);
    });
  }, 1000);

  setInterval(refreshStandardAndCatalog, STANDARD_REFRESH_MS);
}

function startSourceSchedulers() {
  if (!ownsAnyStore()) {
    console.log("[scheduler] 맡은 서점이 없어 수집하지 않습니다.");
    return;
  }

  if (!isSnapshotWriter()) {
    startRowOnlySchedulers();
    return;
  }

  // Rebuild once both passes are done so the first snapshot carries realtime
  // and standard lists together.
  setTimeout(() => {
    Promise.allSettled([refreshRealtimeSources(), refreshStandardSources()]).then(() =>
      rebuildDashboardSnapshot("startup")
    );
  }, 1000);

  setInterval(() => {
    refreshRealtimeSources()
      .catch((error) => {
        console.error("[scheduler] realtime refresh failed:", error);
      })
      // Rebuild even when some sources failed -- partial data beats a stale snapshot.
      .then(() => rebuildDashboardSnapshot("realtime"));
  }, REALTIME_REFRESH_MS);

  setInterval(() => {
    refreshStandardSources()
      .catch((error) => {
        console.error("[scheduler] standard refresh failed:", error);
      })
      .then(() => rebuildDashboardSnapshot("standard"));
  }, STANDARD_REFRESH_MS);
}

// 수집 한 회차 — 맡은 서점을 확인하고, 무엇이든 바뀌었으면 스냅샷을 다시 만든다.
// GitHub Actions 수집기(scripts/collector.js)가 5분마다 부른다.
//
// scope=realtime  맡은 서점의 종합 실시간만 먼저 찔러 보고, 바뀐 서점만 다시 받는다.
//                 맡지 않은 서점(알라딘)은 그쪽이 남긴 행이 바뀌었는지만 본다.
// scope=all       맡은 서점의 실시간·일간·주간·월간을 전부 다시 받는다(6시간마다).
async function runCollection(options = {}) {
  const scope = options.scope === "all" ? "all" : "realtime";
  const startedAt = Date.now();

  if (!isSnapshotWriter()) {
    return {
      ok: false,
      status: 409,
      scope,
      error: `이 프로세스는 스냅샷을 쓰지 않습니다(${describeCollectRole()}). 스냅샷은 GitHub Actions 수집기가 만듭니다.`
    };
  }

  let probe = null;
  let follow = null;
  // 견줄 값을 읽지 못했으면 null 이다. "놓친 것이 없었다"([])와 다르다.
  let late = null;
  let foreign = { changed: false, visible: false, changedIds: [] };

  try {
    foreign = await refreshForeignSources();
  } catch (error) {
    // 알라딘 행을 못 읽었다고 교보·예스24 수집을 멈추지 않는다.
    console.error("[collect] 다른 수집기의 행을 확인하지 못했습니다:", error);
  }

  if (scope === "all") {
    // 전수 수집은 이제 "놓친 것이 있는지 세는 검사"이기도 하다(followLateChanges).
    const before = await readFollowMeta(followFixedIds()).catch(() => null);

    await Promise.allSettled([refreshRealtimeSources(), refreshStandardSources()]);
    // 이 안에서 실패한 목록은 여기서 한 번 더 받는다. 견주기 전에 해야 그제야 찾은 변화도 센다.
    await retrySweepFailures(startedAt).catch((error) => {
      console.error("[collect] 실패한 목록을 다시 받지 못했습니다:", error);
    });

    const after = before ? await readFollowMeta(followFixedIds()).catch(() => null) : null;

    late = before && after ? followLateChanges(before, after, startedAt) : null;
  } else {
    // 바뀐 서점만 다시 가져온다. 세 곳은 순위를 갈아 끼우는 시각이 서로
    // 달라서(교보가 11:00 기준을 올린 순간에도 예스24는 09:00 기준이다),
    // 한 곳이 바뀌었다고 세 곳을 모두 긁으면 안 바뀐 서점의 수집 시각까지
    // 지금으로 당겨진다.
    const result = await collectRealtimeOnce({ force: options.force === true });
    probe = result.probe;

    // 일간·주간·월간과, 종합 실시간과 따로 움직이는 분야 목록을 따라간다(followStores).
    // 여기서 무엇이 잘못돼도 실시간 수집까지 버리지 않는다.
    try {
      follow = await followStores({
        blocked: probe.results.filter((entry) => !entry.ok).map((entry) => entry.storeId)
      });
    } catch (error) {
      console.error("[collect] 서점 따라가기 실패:", error);
    }

    // 첫 화면에 보이는 것이 하나도 안 바뀌었으면 여기서 끝낸다. 스냅샷을 다시 쓰면
    // ▲▼ 의 비교 기준이 방금으로 당겨진다. 분야 목록만 바뀐 것은 목록 행에 이미
    // 저장됐고 화면은 그 행을 읽는다(/api/list). 대신 확인했다는 기록은 반드시 남긴다 —
    // 이 길로 끝나면 스냅샷을 안 쓰므로, 없으면 화면에 흔적이 하나도 없다.
    if (!result.changed && !foreign.visible && !(follow && follow.visible)) {
      await writeCollectHeartbeat();
      return {
        ok: true,
        scope,
        skipped: true,
        reason: "첫 화면에 보이는 순위가 지난 수집과 같아 건너뛰었습니다.",
        probe: probe.results,
        follow,
        foreignChanged: foreign.changedIds,
        elapsedMs: Date.now() - startedAt
      };
    }
  }

  await writeCollectHeartbeat();
  const payload = await rebuildDashboardSnapshot(`collect:${scope}`);
  // 저장에 실패했으면 수집은 실패한 것이다. 만들어 놓고 못 남겼으면 다음
  // 요청부터는 예전 값이 나가므로, 부른 쪽에 성공이라고 말하면 안 된다.
  const storageError = payload ? payload.storageError || "" : "";
  const ok = Boolean(payload) && !storageError;

  // 스냅샷을 못 남겼으면 방금 알아챈 알라딘 변화도 화면에 안 실린 것이다.
  // 알던 버전을 잊어서 다음 회차가 저장된 스냅샷과 다시 견주게 한다.
  if (!ok) {
    knownForeignVersions.clear();
    knownForeignChecked.clear();
    foreignSeeded = false;
  }

  return {
    ok,
    scope,
    skipped: false,
    storageError: storageError || undefined,
    probe: probe ? probe.results : undefined,
    follow: follow || undefined,
    late: scope === "all" ? late : undefined,
    foreignChanged: foreign.changedIds,
    generatedAt: payload ? payload.generatedAt : null,
    elapsedMs: Date.now() - startedAt
  };
}

// 맡은 서점만 받아 목록 행으로 남긴다. 스냅샷은 쓰지 않는다 — 그건 GitHub Actions
// 수집기가 이 행이 바뀐 것을 보고 한다(refreshForeignSources).
//
// Vercel 이 알라딘을 맡을 때 /api/collect-rows 가 부른다. CPU 를 아끼는 것이 전부다.
// 무료 한도(Active CPU 월 4시간)를 넘겨 배포가 멈춘 적이 있다.
// scope=realtime  종합 실시간 하나만 받아 지난 값과 견주고, 바뀌었을 때만 나머지
//                 실시간 목록을 받는다. 조용할 때는 요청 한 번으로 끝난다.
// scope=all       실시간·일간·주간과 상상스퀘어 신간 목록까지 전부(6시간마다).
async function runRowCollection(options = {}) {
  const scope = options.scope === "all" ? "all" : "realtime";
  const startedAt = Date.now();

  if (!ownsAnyStore()) {
    return { ok: false, status: 409, scope, error: "맡은 서점이 없습니다." };
  }

  if (scope === "all") {
    const before = await readFollowMeta(followFixedIds()).catch(() => null);

    await Promise.allSettled([
      refreshRealtimeSources(),
      refreshStandardSources(),
      ownsStore(CATALOG_STORE_ID) ? loadPublisherCatalog({ force: true }) : null
    ]);
    // 이 안에서 실패한 목록은 여기서 한 번 더 받는다(같은 요청 안이라 Vercel 에서도 된다).
    await retrySweepFailures(startedAt).catch((error) => {
      console.error("[collect-rows] 실패한 목록을 다시 받지 못했습니다:", error);
    });

    const after = before ? await readFollowMeta(followFixedIds()).catch(() => null) : null;
    // 견줄 값을 읽지 못했으면 null 이다. "놓친 것이 없었다"([])와 다르다.
    const late = before && after ? followLateChanges(before, after, startedAt) : null;

    return { ok: true, scope, late, rest: restingHosts(), elapsedMs: Date.now() - startedAt };
  }

  const result = await collectRealtimeOnce({ force: options.force === true });
  const probe = result.probe.results;
  let follow = null;

  // 일간·주간과, 종합 실시간과 따로 움직이는 분야 실시간을 따라간다(followStores).
  try {
    follow = await followStores({
      blocked: probe.filter((entry) => !entry.ok).map((entry) => entry.storeId)
    });
  } catch (error) {
    console.error("[collect-rows] 서점 따라가기 실패:", error);
  }

  return {
    // 서점이 막았거나 못 열었으면 실패로 알린다. 부른 쪽이 연속 실패를 센다.
    ok: probe.length > 0 && probe.every((entry) => entry.ok),
    scope,
    changed: result.changed || Boolean(follow && follow.changed),
    probe,
    follow: follow || undefined,
    // 서점이 막아서 쉬고 있으면 부른 쪽(수집기)이 그동안 다시 부르지 않는다.
    rest: restingHosts(),
    elapsedMs: Date.now() - startedAt
  };
}

// 요청 처리를 함수로 떼어 둔다. 상시 서버(로컬·Render)는 createServer로 감싸 쓰고,
// Vercel은 api/index.js가 이걸 그대로 서버리스 핸들러로 내보낸다.
async function handleRequest(request, response) {
  if (!request.url) {
    jsonResponse(response, 400, { error: "Bad request" });
    return;
  }

  const url = new URL(request.url, `http://${request.headers.host || `${HOST}:${PORT}`}`);

  // Vercel의 rewrite는 함수에 목적지 경로(/api/index.js)를 넘긴다. 원래 경로가
  // 사라지므로 "/" 말고는 어느 라우트에도 걸리지 않고 전부 404가 됐다 —
  // /api/dashboard 도 그래서 404였고, 수집 워크플로가 8월 26일부터 매시간
  // 실패하고 있었다. vercel.json이 원래 경로를 __path에 실어 주므로 그걸 쓴다.
  // 상시 서버(로컬·Render)에는 이 파라미터가 없어 아무 일도 하지 않는다.
  const forwardedPath = url.searchParams.get("__path");

  if (forwardedPath && forwardedPath.startsWith("/")) {
    url.searchParams.delete("__path");
    url.pathname = forwardedPath.split("?")[0].split("#")[0];
  }

  if (request.method !== "GET") {
    jsonResponse(response, 405, { error: "Method not allowed" });
    return;
  }

  // 순위표가 바뀌었는지만 묻는 길(readDashboardMeta 위 설명). 스냅샷과 같은 캐시 정책이다.
  if (url.pathname === "/api/dashboard/meta") {
    try {
      const meta = await readDashboardMeta();

      if (!meta) {
        jsonResponse(response, 503, { error: "저장된 순위표가 없습니다." });
        return;
      }

      jsonResponse(response, 200, meta, SNAPSHOT_CACHE_CONTROL);
    } catch (error) {
      console.error("[dashboard] meta read failed:", error);
      jsonResponse(response, 502, { error: "순위표 상태를 읽지 못했습니다." });
    }

    return;
  }

  if (url.pathname === "/api/dashboard") {
    const refreshParam = url.searchParams.get("refresh");

    // 화면이 열릴 때마다 서점을 한 번 들여다본다.
    //
    // 예전에는 저장해 둔 순위표를 그대로 내주기만 해서, 수집이 늦거나 막혀
    // 있으면 화면을 열어도 묵은 값이 그대로 나왔다. 사용자가 열었다는 것은
    // "지금 값을 보겠다"는 뜻이므로 그 자리에서 확인하는 것이 맞다.
    //
    // 전수 수집(refresh=realtime)은 예순 개가 넘어 90초가 걸리고 서점을
    // 몰아쳐 403 을 부른다. 이 길은 종합 실시간 세 개만 받아 보고 바뀐 서점만
    // 다시 받으므로, 조용할 때는 요청 세 번으로 끝난다.
    //
    // 다만 스냅샷을 쓰는 프로세스에서만이다. Vercel 과 PC(알라딘 전용)는 서점에
    // 가지 않는다 — 열어 둔 탭마다 5분에 한 번씩 서점을 돌던 이 길이 수집기를
    // 하나 더 돌리는 것과 같았고, Vercel CPU 한도를 넘긴 원인 중 하나였다.
    // 화면도 이제 quick 을 보내지 않는다. 남은 것은 단독 실행(전부 맡음)용이다.
    const canCollect = isSnapshotWriter() && ownsAnyStore();

    if (refreshParam === "quick" && canCollect) {
      try {
        const result = await collectRealtimeOnce();

        await writeCollectHeartbeat();

        if (result.changed) {
          await rebuildDashboardSnapshot("open");
        }
      } catch (error) {
        // 확인에 실패해도 저장된 순위표는 내준다. 화면이 비는 것보다 낫다.
        console.error("[dashboard] quick check failed:", error);
      }
    }

    const forceIds = canCollect ? getForcedSourceIds(refreshParam) : [];

    if (!forceIds.length) {
      try {
        const [snapshot, lastCheckedAt, assetVersion] = await Promise.all([
          readDashboardSnapshot(),
          readCollectHeartbeat(),
          getAssetVersion()
        ]);
        if (snapshot && snapshot.payload && Array.isArray(snapshot.payload.sections)) {
          jsonResponse(
            response,
            200,
            {
              ...snapshot.payload,
              // 스냅샷을 만든 쪽이 아니라 지금 화면을 내주는 쪽의 버전이다(getAssetVersion).
              assetVersion,
              cacheState: snapshot.source || "snapshot",
              snapshotUpdatedAt: snapshot.updatedAt,
              lastCheckedAt
            },
            refreshParam ? NO_CACHE_CONTROL : SNAPSHOT_CACHE_CONTROL
          );
          return;
        }
      } catch (error) {
        console.error("[storage] dashboard read failed:", error);
      }
    }

    // 저장된 순위표가 없을 때 그 자리에서 만드는 것도 스냅샷을 쓰는 쪽만 한다.
    if (!canCollect) {
      jsonResponse(response, 503, {
        error: "저장된 순위표를 읽지 못했습니다. 수집기가 순위표를 남기면 다시 보입니다."
      });
      return;
    }

    // Through the single-flight so a manual refresh coalesces with a scheduled
    // rebuild instead of writing a second collection seconds apart.
    const payload = await rebuildDashboardSnapshot(
      forceIds.length ? `manual:${refreshParam}` : "on-demand",
      forceIds
    );

    if (!payload) {
      jsonResponse(response, 503, { error: "Dashboard rebuild failed" });
      return;
    }

    jsonResponse(response, 200, payload);
    return;
  }

  if (url.pathname.startsWith("/api/source/")) {
    const id = decodeURIComponent(url.pathname.replace("/api/source/", ""));
    const force = url.searchParams.get("refresh") === "1";

    if (!sourceById.has(id)) {
      jsonResponse(response, 404, { error: "Unknown source" });
      return;
    }

    const payload = await loadSource(id, { force });
    jsonResponse(response, 200, payload);
    return;
  }

  // 분야별 목록 하나를 따로 준다. 대시보드 응답에는 분야별 항목을 담지 않는다 —
  // 서점 전체 분야(84종)를 담으면 응답이 10MB를 넘겨 Vercel CDN이 캐시를 포기하고
  // 매 방문이 4~5초가 된다. 분야는 한 번에 서너 개만 보므로 그때 받아 가면 된다.
  //
  // source_snapshots 에 소스별 행이 이미 있으므로 그 한 행만 읽으면 된다.
  // 분야 하나를 열면 서점 세 곳의 목록이 동시에 필요하다. 하나씩 부르면 왕복이
  // 세 번이라 처음 여는 데 1.1초가 걸렸다 — ids 로 한 번에 받는다.
  // 분야 하나를 열면 서점 세 곳이 한꺼번에 필요하다.
  //
  // 캐시에 얹히느냐가 전부다 — 실측으로 CDN MISS는 1.2~1.4초(함수 기동 비용이
  // 대부분이라 목록을 1개 받든 8개 받든 비슷하다), HIT는 13~31ms다.
  // 그래서 주소를 id 조합이 아니라 분야+기간으로 받는다. id 조합은 부르는 쪽에
  // 따라 달라져 캐시 키가 흩어지지만, 분야+기간은 34×3으로 고정이라 한 번
  // 데워지면 모두가 그 캐시를 쓴다.
  if (url.pathname === "/api/list") {
    const groupKey = url.searchParams.get("group") || "";
    const period = url.searchParams.get("period") || "";

    if (!groupKey || !period) {
      jsonResponse(response, 400, { error: "group 과 period 가 필요합니다." });
      return;
    }

    const ids = SOURCES.filter(
      (source) =>
        source.group === "category" &&
        source.period === period &&
        (source.groupKeys || []).includes(groupKey)
    ).map((source) => source.id);

    if (!ids.length) {
      jsonResponse(
        response,
        404,
        { error: `그런 분야·기간이 없습니다: ${groupKey}/${period}` },
        LIST_CACHE_CONTROL
      );
      return;
    }

    let unread = false;
    const lists = await Promise.all(
      ids.map(async (id) => {
        try {
          return await loadListForClient(id);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          unread = true;
          return { id, items: [], error: `목록을 불러오지 못했습니다. ${message}` };
        }
      })
    );

    // 저장소를 잠깐 못 읽어 빈 목록을 내보낼 때는 캐시에 얹지 않는다. 얹으면 그 빈 답이
    // 1분 동안 모두에게 나간다.
    jsonResponse(response, 200, { lists }, unread ? "no-store" : LIST_CACHE_CONTROL);
    return;
  }



  if (url.pathname === "/api/ranking") {
    try {
      const payload = await loadHistoricalRanking(
        url.searchParams.get("store") || "",
        url.searchParams.get("period") || "",
        url.searchParams.get("date") || ""
      );
      jsonResponse(response, 200, payload);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = Number(error.status) || 502;

      // 400은 요청이 틀린 것이라 로그를 남기지 않는다. 502는 서점 쪽 문제다.
      if (status >= 500) {
        console.error("[ranking] 과거 순위 조회 실패:", message);
      }

      jsonResponse(response, status, { error: message });
    }

    return;
  }

  // 서점 하나를 받아 목록 행으로만 남긴다(runRowCollection). GitHub Actions 수집기가
  // 5분마다 Vercel 의 이 길을 불러 알라딘을 받게 한다 — 알라딘은 해외 접속을 막아
  // Actions 러너(미국)에서는 못 받지만 Vercel(서울)에서는 받아진다.
  // /api/collect 와 같은 비밀값으로 인증한다. 열려 있으면 누구나 Vercel 이 서점을
  // 돌게 해서 CPU 를 쓰게 할 수 있다.
  if (url.pathname === "/api/collect-rows") {
    const secrets = [process.env.COLLECT_SECRET, process.env.CRON_SECRET]
      .map((value) => String(value || ""))
      .filter(Boolean);
    const header = String(request.headers.authorization || "");
    const provided = header.startsWith("Bearer ") ? header.slice(7) : "";

    if (!secrets.length || !secrets.includes(provided)) {
      jsonResponse(response, 401, { error: "인증이 필요합니다." });
      return;
    }

    const storeId = url.searchParams.get("store") || "";

    if (!STORES.some((store) => store.id === storeId)) {
      jsonResponse(response, 400, { error: `그런 서점이 없습니다: ${storeId}` });
      return;
    }

    try {
      const { status, ...result } = await collectScope.run(
        { stores: new Set([storeId]), writer: false },
        () =>
          runRowCollection({
            scope: url.searchParams.get("scope"),
            force: url.searchParams.get("force") === "1"
          })
      );

      jsonResponse(response, status || (result.ok ? 200 : 502), { store: storeId, ...result });
    } catch (error) {
      console.error("[collect-rows] failed:", error);
      jsonResponse(response, 500, { ok: false, store: storeId, error: String(error.message || error) });
    }

    return;
  }

  // 서버리스에는 setInterval이 없으므로 수집을 밖에서 불러 준다(Vercel Cron 또는
  // GitHub Actions). 토큰을 세워 두는 이유는 이 경로가 서점을 긁는 유일한 쓰기
  // 경로여서, 공개돼 있으면 누구나 수집을 돌릴 수 있기 때문이다.
  if (url.pathname === "/api/collect") {
    // Vercel Cron은 CRON_SECRET으로 Authorization 헤더를 보내고, GitHub Actions 쪽은
    // COLLECT_SECRET을 쓴다. 둘 중 아무거나 맞으면 통과시켜 트리거를 바꿔도 그대로 돈다.
    const secrets = [process.env.COLLECT_SECRET, process.env.CRON_SECRET]
      .map((value) => String(value || ""))
      .filter(Boolean);

    if (!secrets.length) {
      jsonResponse(response, 503, {
        error:
          "COLLECT_SECRET(또는 CRON_SECRET)이 설정되지 않아 수집 트리거가 비활성입니다."
      });
      return;
    }

    const header = String(request.headers.authorization || "");
    const provided = header.startsWith("Bearer ")
      ? header.slice(7)
      : url.searchParams.get("token") || "";

    if (!secrets.includes(provided)) {
      jsonResponse(response, 401, { error: "인증이 필요합니다." });
      return;
    }

    // 기본은 실시간만. 일반 목록은 scope=all 로 6시간마다 따로 부른다.
    // Vercel 에서는 스냅샷을 쓰지 않으므로 409 로 거절된다 — 수집은 GitHub
    // Actions 수집기가 직접 돈다(runCollection 위 설명).
    const scope = url.searchParams.get("scope") === "all" ? "all" : "realtime";
    const startedAt = Date.now();

    try {
      const { status, ...result } = await runCollection({
        scope,
        force: url.searchParams.get("force") === "1"
      });

      jsonResponse(response, status || (result.ok ? 200 : 500), result);
    } catch (error) {
      console.error("[collect] failed:", error);
      jsonResponse(response, 500, {
        ok: false,
        scope,
        error: String(error.message || error),
        elapsedMs: Date.now() - startedAt
      });
    }

    return;
  }

  if (url.pathname === "/api/health") {
    const supabaseConfigured = Boolean(getSupabaseConfig());
    const probe = await probeSupabase();
    let snapshot = null;
    try {
      snapshot = await readDashboardSnapshot();
    } catch (error) {
      snapshot = null;
    }

    jsonResponse(response, 200, {
      ok: true,
      now: new Date().toISOString(),
      storage: {
        supabase: supabaseConfigured && probe.reachable,
        supabaseConfigured,
        supabaseError: probe.error,
        snapshotSource: snapshot ? snapshot.source : null,
        snapshotUpdatedAt: snapshot ? snapshot.updatedAt : null,
        hasDashboardSnapshot: Boolean(snapshot)
      },
      scheduler: {
        realtimeMinutes: REALTIME_REFRESH_MS / 60000,
        followMinutes: COLLECT_INTERVAL_MINUTES,
        standardHours: STANDARD_REFRESH_MS / 3600000
      }
    });
    return;
  }

  // 대시보드 화면은 데이터를 HTML에 실어 보낸다. 그러면 페이지가 뜨는 순간
  // 이미 첫 화면을 그릴 수 있어서 /api/dashboard 왕복(캐시가 비면 2~2.6초)을
  // 기다리지 않는다. 나머지 탭에 필요한 전체 데이터는 뒤에서 따로 받는다.
  if (url.pathname === "/" || url.pathname === "/main" || url.pathname === "/main/") {
    await serveDashboardPage(response);
    return;
  }

  await serveStatic(response, url.pathname);
}

// 서버리스에서는 프로세스가 요청마다 사라지므로 .env를 매 요청 앞에서 한 번만 읽고,
// 그 프로미스를 재사용한다. 상시 서버는 부팅에서 이미 끝내 놓는다.
let envReady = null;

function ensureEnv() {
  if (!envReady) {
    envReady = loadEnvFile();
  }

  return envReady;
}

async function handleServerlessRequest(request, response) {
  await ensureEnv();
  await handleRequest(request, response);
}

async function startStandaloneServer() {
  await ensureEnv();
  startSourceSchedulers();

  const probe = await probeSupabase();
  const storageLabel = probe.reachable
    ? "enabled"
    : `disabled (file cache only: ${probe.error})`;

  const server = http.createServer(handleRequest);

  server.listen(PORT, HOST, () => {
    console.log(`Book ranking dashboard ready at http://${HOST}:${PORT}`);
    console.log(`[storage] supabase=${storageLabel}`);
    console.log(`[collect] ${describeCollectRole()}`);

    if (ownsAnyStore()) {
      // 스냅샷을 쓰지 않는 쪽(PC 의 알라딘)은 실시간을 5분마다 확인한다.
      const realtimeMinutes = isSnapshotWriter()
        ? REALTIME_REFRESH_MS / 60000
        : COLLECT_INTERVAL_MINUTES;
      console.log(
        `[scheduler] realtime=${realtimeMinutes}m standard=${STANDARD_REFRESH_MS / 3600000}h`
      );
    }
  });

  return server;
}

// 기본 내보내기는 요청 핸들러여야 한다. Vercel의 서비스 감지는 api/index.js가 아니라
// 이 파일을 그대로 함수 진입점으로 잡는데(빌드 산출물 server.cjs), 그때 module.exports가
// 객체면 "Invalid export found ... The default export must be a function or server"로
// 람다가 부팅조차 못 하고 전 경로가 500이 된다. 실제로 프로덕션이 그 상태였다.
// 이름 있는 내보내기는 속성으로 그대로 남겨 api/index.js와 테스트가 계속 쓰게 한다.
module.exports = handleServerlessRequest;
module.exports.handleRequest = handleRequest;
module.exports.handleServerlessRequest = handleServerlessRequest;
module.exports.ensureEnv = ensureEnv;
module.exports.runCollection = runCollection;
module.exports.describeCollectRole = describeCollectRole;
module.exports.isDryRun = isDryRun;
module.exports.takeRoundStats = takeRoundStats;
module.exports.rememberFailedSources = rememberFailedSources;
module.exports.restingHosts = restingHosts;
// 수집기의 슬랙 알림이 "열려 있는 오류"를 한 행에 적어 두는 데 쓴다(scripts/notifier.js).
module.exports.readCollectHeartbeat = readCollectHeartbeat;
module.exports.readPersistedSource = readPersistedSource;
module.exports.writePersistedSource = writePersistedSource;
module.exports.COLLECT_INTERVAL_MINUTES = COLLECT_INTERVAL_MINUTES;

// Vercel은 이 파일을 require해서 핸들러만 쓰므로 리스너를 열면 안 된다.
// 직접 실행됐을 때만 상시 서버로 뜬다.
if (require.main === module) {
  startStandaloneServer();
}
