const state = {
  dashboard: null,
  assetVersion: "",
  activeView: "focus",
  search: "",
  selectedStore: "all",
  // 순위표를 상상스퀘어 책만 남겨 보여 줄지.
  onlyWatched: false,
  loading: false,
  refreshTimer: null,
  badgeResetTimer: null,
  hasLoadedOnce: false,

  // 분야별 화면을 처음 열 때의 기간. 이유는 CATEGORY_PERIOD_DEFAULT 참고.
  categoryPeriod: "weekly",
  // 분야는 서점을 가로지르는 묶음 키로 고른다(예: "economy").
  categoryGroup: "",
  rankPages: {},
  // null이면 화면 폭으로 정하고, 사용자가 한 번이라도 여닫으면 그 값을 따른다.
  collectStatusOpen: null
};

// 모바일 규칙과 같은 경계를 쓴다(styles.css의 820px). 두 곳이 어긋나면
// 접힌 채로 데스크톱 여백만 잡아먹는 상태가 생긴다.
function isNarrowScreen() {
  return typeof window.matchMedia === "function"
    ? window.matchMedia("(max-width: 820px)").matches
    : false;
}

const elements = {
  dashboard: document.getElementById("dashboard"),
  generatedAt: document.getElementById("generated-at"),
  summaryText: document.getElementById("summary-text"),
  searchInput: document.getElementById("search-input"),
  storeFilters: document.getElementById("store-filters"),
  viewNav: document.querySelector(".view-nav"),
  collectStatus: document.getElementById("collect-status"),
  autoRefreshBadge: document.getElementById("auto-refresh-badge"),
  autoRefreshText: document.getElementById("auto-refresh-text"),
  lastChecked: document.getElementById("last-checked")
};

const BADGE_IDLE_FALLBACK = "자동 갱신 준비 중";

// 주기를 여기에 적어 두면 서버 설정을 바꿀 때 같이 안 고쳐진다. 실제로 그래서
// "실시간 5분 / 일반 10분"이라고 표시하면서 60분마다 수집하고 있었다.
function badgeIdleText() {
  const intervals = state.dashboard && state.dashboard.collectIntervals;

  if (!intervals) {
    return BADGE_IDLE_FALLBACK;
  }

  // "자동 갱신"만 적으면 이 숫자가 순위의 집계 기준으로 읽힌다. 이건 우리가 서점을
  // 다시 들여다보는 간격이고, 순위 자체의 기준은 아래 수집 시점 표에 서점별로 따로 있다.
  //
  // 일간·주간도 이제 같은 간격으로 서점이 바꿨는지 확인하고, 바뀌었으면 그 자리에서
  // 받는다(server.js followStores). 예전 문구는 "일반 6시간"이었다.
  if (intervals.followMinutes) {
    return `서점 확인 주기 · ${intervals.followMinutes}분마다 · 바뀌면 바로 반영`;
  }

  return `우리 수집 주기 · 실시간 ${intervals.realtimeMinutes}분 / 일반 ${intervals.standardHours}시간`;
}
const BADGE_UPDATE_FLASH_MS = 3200;
const WATCH_PUBLISHER_NAME = "상상스퀘어";
const WATCH_PUBLISHER_KEY = WATCH_PUBLISHER_NAME.replace(/\s+/g, "").toLowerCase();
const STORE_ALERT_ORDER = ["kyobo", "yes24", "aladin"];
const RANK_PAGE_SIZE = 20;
const FOCUS_DROPPED_LIMIT = 4;

// 상상스퀘어 카드의 네모·바 칸 순서. 세 칸이 어느 카드에서나 같은 순서로
// 서고, 위쪽 네모가 서점 이름을 달고 있어서, 아래 바의 숫자는 몇 번째
// 칸에 있는지만으로 어느 서점 것인지 읽힌다.
const FOCUS_STORE_COLUMNS = [
  { id: "kyobo", label: "교보" },
  { id: "yes24", label: "예스" },
  { id: "aladin", label: "알라딘" }
];

// 바 네 줄. 종합과 분야를 갈라 둔다 — 예전 타일은 한 기간의 최고를 종합·분야
// 가리지 않고 하나로 보여 줬는데, 그러면 "주간 23위"가 종합인지 분야인지
// 카드에서 알 수 없었다.
const FOCUS_BAR_ROWS = [
  { key: "weekly-standard", label: "주간종합순위", group: "standard", period: "weekly" },
  { key: "daily-standard", label: "일간종합순위", group: "standard", period: "daily" },
  { key: "weekly-category", label: "주간분야순위", group: "category", period: "weekly" },
  { key: "daily-category", label: "일간분야순위", group: "category", period: "daily" }
];

// 바 길이를 정하는 기준. 서점 목록이 TOP 100이라 100위가 바닥이다.
const FOCUS_BAR_SCALE = 100;
// 기간 순서는 화면 어디서나 같다: 주간 → 일간 → 실시간. 분야별 화면의
// 기간 단추도 이 순서를 따르고, 첫 단추가 기본값이 된다.
// 화면에 세우는 순서. 맨 앞이 기본값은 아니다 — 기본값은 아래 CATEGORY_PERIOD_DEFAULT.
const CATEGORY_PERIODS = [
  { key: "realtime", label: "실시간" },
  { key: "daily", label: "일간" },
  { key: "weekly", label: "주간" }
];

// 분야별 화면을 처음 열 때 고를 기간.
//
// 순서와 따로 둔다. 예전에는 목록의 첫 칸을 기본값으로 썼는데, 그러면 버튼 순서를
// 바꾸는 순간 기본값까지 같이 바뀐다. 주간인 데는 이유가 있다 — 교보는 분야별
// 실시간을 아예 내주지 않아서, 실시간으로 열면 첫 화면이 두 서점짜리가 된다.
const CATEGORY_PERIOD_DEFAULT = "weekly";
const VIEW_LABELS = {
  focus: "상상스퀘어 도서 순위",
  weekly: "전체 서점 주간 순위",
  monthly: "월간 베스트",
  daily: "전체 서점 일간 순위",
  category: "분야별 순위",
  realtime: "전체 실시간 TOP 100"
};

function escapeHtml(value) {
  // 0을 빈 문자열로 떨어뜨리면 안 된다. "검색 결과 0권"이 "검색 결과 권"으로,
  // "0권 수집"이 "권 수집"으로 나온다. 숫자 0은 값이 없는 것과 다르다.
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatDateTime(value) {
  if (!value) {
    return "알 수 없음";
  }

  return new Intl.DateTimeFormat("ko-KR", {
    dateStyle: "medium",
    timeStyle: "short"
  }).format(new Date(value));
}

function setAutoRefreshBadge(text, badgeState = "active") {
  if (!elements.autoRefreshBadge || !elements.autoRefreshText) {
    return;
  }

  elements.autoRefreshBadge.dataset.badgeState = badgeState;
  elements.autoRefreshText.textContent = text;
}

function clearBadgeResetTimer() {
  if (state.badgeResetTimer) {
    clearTimeout(state.badgeResetTimer);
    state.badgeResetTimer = null;
  }
}

function showIdleBadge() {
  clearBadgeResetTimer();
  setAutoRefreshBadge(badgeIdleText(), "idle");
}

function showUpdatedBadge() {
  clearBadgeResetTimer();
  setAutoRefreshBadge("자동 갱신 · 방금 업데이트됨", "updated");
  state.badgeResetTimer = window.setTimeout(() => {
    showIdleBadge();
  }, BADGE_UPDATE_FLASH_MS);
}

function normalizePublisherKey(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "");
}

function isWatchedPublisherItem(item) {
  return normalizePublisherKey(item.publisher).includes(WATCH_PUBLISHER_KEY);
}

function getRankValue(rank) {
  const value = Number(rank);
  return Number.isFinite(value) ? value : 9999;
}

function filterBySelectedStore(items) {
  if (state.selectedStore === "all") {
    return items;
  }

  return items.filter((item) => item.storeId === state.selectedStore);
}

// 검색은 순위 목록만 걸러 왔고 상상스퀘어 카드는 그대로 있었다. 같은 화면의
// 같은 입력칸인데 한쪽에만 듣는다. 제목과 출판사로 맞춰 본다 — 노출 항목에
// 들어 있는 값이 그 둘이다.
function focusBookMatchesSearch(book) {
  if (!state.search) {
    return true;
  }

  const parts = [book.title];

  (book.appearances || []).forEach((item) => {
    parts.push(item.title, item.publisher);
  });

  return parts.filter(Boolean).join(" ").toLowerCase().includes(state.search);
}

// 순서는 서버가 정한 그대로 쓴다 — 주요 도서가 맨 앞, 그 뒤는 출간 최신순.
//
// 여기서 다시 정렬하지 않는다. 예전에는 "순위에 든 책"을 앞으로 모으는 정렬이
// 한 줄 있었는데, 그게 출간순을 깨뜨렸다. 노출 0곳인 신간이 몇 달 전에 나온
// 순위권 도서 뒤로 밀려서, 첫 화면에서 최신 출간이 사라졌다. 서버에서 같은
// 묶음을 지웠지만 화면 쪽이 남아 있어 화면만 계속 어긋나 보였다.
function getVisibleFocusBooks() {
  return (state.dashboard?.focusBooks || [])
    .filter(focusBookMatchesSearch)
    .map((book) => ({
      ...book,
      appearances: filterBySelectedStore(book.appearances || []),
      // 이탈도 같이 걸러야 교보를 골랐을 때 알라딘 이탈이 섞이지 않는다.
      droppedOut: filterBySelectedStore(book.droppedOut || [])
    }));
}

// 칩 순서는 순위 종류로 먼저 정한다: 주간 → 일간 → 월간 → 분야별 → 실시간.
// 순위 숫자는 같은 종류 안에서만 견준다. 숫자를 앞세우면 종류가 뒤섞여
// 나오는데, 어느 순위인지가 몇 위인지보다 먼저 읽혀야 하는 화면이다.
// 분야별 안에서도 같은 기간 순서를 쓴다.
const APPEARANCE_GROUP_BASE = { standard: 0, category: 10, "overall-realtime": 20 };
const APPEARANCE_PERIOD_ORDER = { weekly: 0, daily: 1, monthly: 2, realtime: 3 };

// 배포 직전에 캐시된 응답에는 period가 없다. 그때는 목록 이름에서 읽는다 —
// 이름에도 없으면 제 묶음의 맨 뒤에 세운다(순서만 늦어지고 빠지지는 않는다).
function appearancePeriod(item) {
  if (item.period) {
    return item.period;
  }

  const name = String(item.listName || "");

  if (name.includes("주간")) return "weekly";
  if (name.includes("일간") || name.includes("일별")) return "daily";
  if (name.includes("월간")) return "monthly";

  return item.realtime ? "realtime" : "";
}

function appearanceOrder(item) {
  const base = APPEARANCE_GROUP_BASE[item.group] ?? 30;

  return base + (APPEARANCE_PERIOD_ORDER[appearancePeriod(item)] ?? 8);
}

function sortAppearances(items) {
  return [...items].sort(
    (a, b) =>
      appearanceOrder(a) - appearanceOrder(b) ||
      getRankValue(a.rank) - getRankValue(b.rank)
  );
}

function visibleDropouts(book) {
  return (book.droppedOut || []).slice(0, FOCUS_DROPPED_LIMIT);
}

// 서버가 내려주는 listUrl 에는 조각이 없다. 제목을 퍼센트 인코딩한 조각이
// 항목마다 100바이트가 넘어서, 전 서점 분야를 담은 응답에서만 2.2MB였고
// 그 무게 때문에 CDN 캐시가 통째로 꺼졌다. 제목은 이미 항목에 있으니 여기서 만든다.
//
// 자르는 규칙은 server.js 의 textFragmentAnchor 와 같아야 한다. 단어 중간에서
// 끊으면 텍스트 조각이 아예 매칭되지 않는다 — 조각은 단어 경계에서만 일치한다.
function titleFragment(title) {
  const text = String(title || "").replace(/\s+/g, " ").trim();

  if (!text) {
    return "";
  }

  let snippet = text;

  if (text.length > 32) {
    const head = text.slice(0, 32);
    const lastSpace = head.lastIndexOf(" ");
    snippet = lastSpace > 0 ? head.slice(0, lastSpace) : text;
  }

  return `#:~:text=${encodeURIComponent(snippet)}`;
}

// 폰에서 눌렀을 때 서점의 모바일 "순위 페이지"로 보낸다. 상세 페이지가 아니다 —
// 이 링크의 목적은 그 책이 서점 목록에서 몇 위에 있는지 보여 주는 것이다.
//
// 세 서점을 아이폰 UA 로 직접 열어 보고 정했다. 손댈 곳은 예스24 실시간뿐이었다.
//   교보   목록·상세 모두 <meta viewport=device-width> 라 폰에서 그대로 열린다.
//          mobile.kyobobook.co.kr 은 404 로 아예 없다.
//   알라딘  데스크톱 목록 주소를 서점이 /m/mbest.aspx 로 넘겨 주고, page·cnt 까지
//          그대로 가져간다 — 51위 이후 쪽수도 유지된다.
//   예스24  데스크톱은 viewport 가 width=1170 인 고정폭이라 폰에서 축소돼 보인다.
//          모바일 순위 페이지는 m.yes24.com/home/best?dispNo={분야}&tab={기간} 이고,
//          dispNo 에는 우리가 쓰는 categoryNumber 가 그대로 들어간다.
//
// 기간 탭 번호는 페이지의 #bestMnu 에서 직접 읽었다. 눈으로 훑어서는 못 찾는다 —
// 화면에 적힌 이름이 "일간·주간"이 아니라 "일별·주별"이고, 번호도 이어져 있지
// 않다(월별이 5, 주별이 6이다). 세 기간 모두 국내도서 전체에서 우리 상위 5권과
// 그대로 일치하는 것을 확인하고 정했다.
//
// 쪽수는 넘겨야 한다. 모바일 목록도 한 쪽에 24권이라(우리 100위 데이터에 맞춰
// 재 보니 1쪽 1~24위, 2쪽 25~48위, 3쪽 49~72위) 쪽수를 안 붙이면 60위 책을
// 눌러도 1~24위만 있는 첫 쪽이 열린다. 파라미터 이름은 page 가 아니라 pageNo 다 —
// page 는 조용히 무시되고 늘 첫 쪽이 나온다.
//
// 실시간은 데스크톱 목록이 100위를 한 쪽에 담아서 우리 링크에 쪽 번호가 없다.
// 그래서 URL 에 있는 쪽수를 옮기는 대신 순위에서 직접 계산한다 — 세 기간 모두
// 같은 규칙으로 맞는다.
//
// 화면 폭은 그릴 때 한 번 본다(이 앱에는 resize 리스너가 없다). 폰을 돌려 경계를
// 넘나들면 링크는 다음 자동 새로고침에서 맞춰진다 — 접기/펼치기와 같은 방식이다.
const YES24_LIST_URL =
  /^https?:\/\/(?:www\.)?yes24\.com\/product\/category\/(realtime|day|week)bestseller\?([^#]*)/i;

const YES24_MOBILE_TAB = { realtime: 2, day: 4, week: 6 };
const YES24_MOBILE_PAGE_SIZE = 24;

function yes24MobileListUrl(url, rank) {
  const match = String(url || "").match(YES24_LIST_URL);

  if (!match) {
    return "";
  }

  const tab = YES24_MOBILE_TAB[match[1].toLowerCase()];
  const category = new URLSearchParams(match[2]).get("categoryNumber");

  if (!tab || !category) {
    return "";
  }

  const href = `https://m.yes24.com/home/best?dispNo=${encodeURIComponent(category)}&tab=${tab}`;
  const pageNo = Math.ceil(Number(rank) / YES24_MOBILE_PAGE_SIZE);

  return Number.isFinite(pageNo) && pageNo > 1 ? `${href}&pageNo=${pageNo}` : href;
}

// 순위 목록으로 가는 링크. 그 책 제목까지 스크롤되도록 조각을 붙인다.
//
// 제목 조각이 언제나 우선이다. 서버가 붙여 둔 상품 id 앵커(#ordChk_, #addInputShop_)는
// 카드 하단을 가리켜서 정작 제목이 화면 밖으로 밀린다 — 제목을 모를 때만 쓴다.
function rankHref(item) {
  if (isNarrowScreen()) {
    const mobile = yes24MobileListUrl(item.listUrl, item.rank);

    if (mobile) {
      return mobile + titleFragment(item.title);
    }
  }

  if (!item.listUrl) {
    return item.link || "";
  }

  const fragment = titleFragment(item.title);

  if (!fragment) {
    return item.listUrl;
  }

  return item.listUrl.split("#")[0] + fragment;
}

// 실시간 순위는 서점에서 계속 바뀐다. 우리가 보여 주는 값은 "11:00 기준"처럼
// 특정 시점의 것이고, 누르면 열리는 페이지는 지금 값이라 다를 수밖에 없다.
// 실제로 재 보니 주간·일간·분야 목록은 32건 전부 링크가 연 화면과 같았고,
// 어긋난 12건은 전부 실시간이었다. 그래서 실시간 칸에는 기준 시각과 함께
// "지금 값과 다를 수 있다"를 안내에 붙인다 — 숫자만 두면 오류로 읽힌다.
function rankTimingNote(item) {
  if (!item.realtime) {
    return "";
  }

  const stamp = item.sourceStamp ? `${item.sourceStamp} 기준` : "수집 시점 기준";

  return ` · ${stamp}(서점 페이지는 지금 값이라 다를 수 있습니다)`;
}

function searchableText(item) {
  return [item.title, item.meta, item.secondary, item.publisher]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function filterItems(items) {
  let result = items;

  // 상상스퀘어 책만 보기. 출판사 이름은 세 서점이 모두 "상상스퀘어"로 똑같이
  // 내주므로(실측: 교보 18건·예스24 12건·알라딘 13건 모두 같은 표기) 그 한 가지로
  // 가려낼 수 있다.
  if (state.onlyWatched) {
    result = result.filter(isWatchedPublisherItem);
  }

  if (state.search) {
    result = result.filter((item) => searchableText(item).includes(state.search));
  }

  return result;
}

function renderItem(item) {
  const watchedPublisher = isWatchedPublisherItem(item);
  const leadingRank = getRankValue(item.rank) <= 3;
  const image = item.image
    ? `<div class="cover"><img src="${escapeHtml(item.image)}" alt="${escapeHtml(item.title)}" loading="lazy"></div>`
    : '<div class="cover"></div>';

  // 순위를 보러 온 화면이므로 그 책이 실제로 놓인 목록 위치로 보낸다.
  // 목록 위치를 못 만들었을 때만 상품 상세로 떨어진다.
  const href = rankHref(item);
  const hint = item.listUrl
    ? `${item.title} · ${item.rank}위 위치로 이동${rankTimingNote(item)}`
    : `${item.title} 상세 페이지 열기`;
  const titleStart = href
    ? `<a class="book-title" href="${escapeHtml(href)}" target="_blank" rel="noreferrer" title="${escapeHtml(hint)}">`
    : '<span class="book-title">';
  const titleEnd = href ? "</a>" : "</span>";
  const publisherFlag = watchedPublisher
    ? `<span class="publisher-flag">${escapeHtml(WATCH_PUBLISHER_NAME)}</span>`
    : "";

  return `
    <li class="rank-item ${watchedPublisher ? "rank-item-alert" : ""} ${leadingRank ? "rank-item-leading" : ""}">
      <span class="rank-badge">${escapeHtml(item.rank)}</span>
      ${image}
      <div class="book-copy">
        <div class="book-title-row">
          ${titleStart}${escapeHtml(item.title)}${titleEnd}
          ${publisherFlag}
        </div>
        ${item.meta ? `<div class="book-meta">${escapeHtml(item.meta)}</div>` : ""}
        ${item.secondary ? `<div class="book-secondary">${escapeHtml(item.secondary)}</div>` : ""}
      </div>
    </li>
  `;
}

function getRankPageData(list, items) {
  const paged =
    list.paginate !== false && (list.realtime || items.length > RANK_PAGE_SIZE);

  // 걸러낸 뒤에는 쪽을 나누지 않는다. 상상스퀘어만 보면 100위 목록에서 두세
  // 권만 남는데, 그걸 "1–20 / 21–40"으로 나누면 1쪽만 차 있고 나머지는 빈 쪽이
  // 된다. 검색할 때와 같은 이유다.
  if (!paged || state.search || state.onlyWatched) {
    return {
      items,
      currentPage: 1,
      totalPages: 1,
      paged: false
    };
  }

  const highestRank = Math.max(
    list.realtime ? 100 : 0,
    ...items.map((item) => getRankValue(item.rank)).filter((rank) => rank < 9999)
  );
  const totalPages = Math.max(1, Math.ceil(highestRank / RANK_PAGE_SIZE));
  const requestedPage = Number(state.rankPages[list.id]) || 1;
  const currentPage = Math.min(Math.max(requestedPage, 1), totalPages);
  const from = (currentPage - 1) * RANK_PAGE_SIZE + 1;
  const to = currentPage * RANK_PAGE_SIZE;

  return {
    items: items.filter((item) => {
      const rank = getRankValue(item.rank);
      return rank >= from && rank <= to;
    }),
    currentPage,
    totalPages,
    paged: true
  };
}

function renderRankPagination(list, pageData) {
  if (!pageData.paged || pageData.totalPages <= 1) {
    return "";
  }

  return `
    <div class="rank-range" aria-label="${escapeHtml(list.name)} 순위 구간">
      ${Array.from({ length: pageData.totalPages }, (_, index) => {
        const page = index + 1;
        const from = index * RANK_PAGE_SIZE + 1;
        const to = page * RANK_PAGE_SIZE;

        return `
          <button
            type="button"
            class="rank-range-button ${pageData.currentPage === page ? "active" : ""}"
            data-rank-page="${page}"
            data-list-id="${escapeHtml(list.id)}"
            aria-pressed="${pageData.currentPage === page ? "true" : "false"}"
          >
            ${from}–${to}
          </button>
        `;
      }).join("")}
    </div>
  `;
}

// "상상스퀘어만" 칩. 실시간·분야별·일간·주간·월간 다섯 화면의 머리글에 같은
// 모양으로 선다. 켜면 그 화면의 모든 순위표가 상상스퀘어 책만 남긴다.
function renderWatchedChip() {
  const on = state.onlyWatched;

  return `
    <button
      type="button"
      class="watched-chip${on ? " is-on" : ""}"
      data-watched-filter="toggle"
      aria-pressed="${on ? "true" : "false"}"
      title="${on ? "모든 출판사 보기" : "상상스퀘어 책만 보기"}"
    >${escapeHtml(WATCH_PUBLISHER_NAME)}만</button>
  `;
}

function renderCard(list) {
  const filteredItems = filterItems(list.items);
  const pageData = getRankPageData(list, filteredItems);
  const items = pageData.items;
  const classNames = [
    "panel",
    list.realtime ? "realtime" : "",
    list.group === "overall-realtime" ? "panel-priority" : "",
    list.itemCount >= 80 ? "panel-long" : ""
  ]
    .filter(Boolean)
    .join(" ");
  const panelStyle =
    list.accent && list.softAccent
      ? ` style="--store-accent:${escapeHtml(list.accent)}; --store-soft:${escapeHtml(list.softAccent)}"`
      : "";

  const note = list.error
    ? `<p class="panel-note panel-note-error">${escapeHtml(list.error)}</p>`
    : list.warning
      ? `<p class="panel-note panel-note-warning">${escapeHtml(list.warning)}</p>`
      : list.note
        ? `<p class="panel-note panel-note-info">${escapeHtml(list.note)}</p>`
        : "";

  // 분야별 목록은 항목을 따로 받아오므로, 도착 전에는 비었다고 하면 안 된다.
  const content = list.pendingItems
    ? '<div class="panel-empty panel-loading">순위를 불러오는 중입니다.</div>'
    : items.length > 0
      ? `<ol class="rank-list">${items.map(renderItem).join("")}</ol>`
      : `<div class="panel-empty">${
          state.search
            ? "현재 검색어와 일치하는 책이 없습니다."
            : !(list.items || []).length && !list.error
              ? // 서점 순위 자체가 비었다(새벽의 예스24 작은 분야 실시간, 교보 TOP 100에
                // 그 분야 책이 없을 때). 서점 화면도 "조회되는 상품이 없습니다"다.
                "지금 서점의 이 순위에 오른 책이 없습니다."
              : `이 순위에는 ${escapeHtml(WATCH_PUBLISHER_NAME)} 책이 없습니다.`
        }</div>`;
  // 걸러서 보는 중에는 "100권 수집"이 거짓말이 된다. 화면에는 두세 권만 있는데
  // 100권이라고 적혀 있으면 어느 숫자를 믿어야 할지 알 수 없다.
  const countLabel = state.search
    ? `검색 결과 ${filteredItems.length}권`
    : state.onlyWatched
      ? `${WATCH_PUBLISHER_NAME} ${filteredItems.length}권`
      : list.realtime
        ? `100위 범위 · ${list.itemCount}권 수집`
        : `${list.itemCount}권 수집`;
  const typeLabel = list.typeLabel || (list.realtime ? "실시간" : "베스트");

  return `
    <article class="${classNames}"${panelStyle} data-store-id="${escapeHtml(list.storeId || "")}">
      <div class="panel-head">
        <div>
          <div class="panel-title-line">
            <h3 class="panel-title">${escapeHtml(list.name)}</h3>
            ${list.storeName ? `<span class="store-mini">${escapeHtml(list.storeName)}</span>` : ""}
            ${list.categoryName ? `<span class="store-mini category-mini">${escapeHtml(list.categoryName)}</span>` : ""}
          </div>
          <div class="panel-meta">
            <span>${escapeHtml(typeLabel)}</span>
            <span>${escapeHtml(countLabel)}</span>
            ${renderSourceBasis(list)}
          </div>
        </div>
      </div>
      <div class="panel-body">
        ${note}
        ${renderRankPagination(list, pageData)}
        <div class="rank-scroll">${content}</div>
      </div>
    </article>
  `;
}

function decorateList(list, section) {
  return {
    ...list,
    storeName: list.storeName || section.name,
    accent: list.accent || section.accent,
    softAccent: list.softAccent || section.softAccent
  };
}

function flattenLists(sections) {
  return sections.flatMap((section) =>
    section.lists.map((list) => decorateList(list, section))
  );
}

function getVisibleSections(sections) {
  const filteredSections =
    state.selectedStore === "all"
      ? sections
      : sections.filter((section) => section.id === state.selectedStore);

  return filteredSections.map((section) => ({
    ...section,
    lists: section.lists.map((list) => decorateList(list, section))
  }));
}

function renderStoreFilters(sections) {
  if (!elements.storeFilters) {
    return;
  }

  const filters = [
    { id: "all", name: "전체" },
    ...sections.map((section) => ({
      id: section.id,
      name: section.name
    }))
  ];

  elements.storeFilters.innerHTML = filters
    .map(
      (filter) => `
        <button
          type="button"
          class="store-filter-button ${state.selectedStore === filter.id ? "active" : ""}"
          data-store-filter="${escapeHtml(filter.id)}"
          aria-pressed="${state.selectedStore === filter.id ? "true" : "false"}"
        >
          ${escapeHtml(filter.name)}
        </button>
      `
    )
    .join("");
}

function bestAppearanceFor(appearances, predicate) {
  const ranked = appearances.filter((item) => {
    const rank = Number(item.rank);
    return predicate(item) && Number.isFinite(rank) && rank > 0;
  });

  if (!ranked.length) {
    return null;
  }

  return ranked.reduce((best, item) =>
    Number(item.rank) < Number(best.rank) ? item : best
  );
}

// 카드 한 장에 그릴 것을 한 번에 정한다. 요약도 이 결과를 세게 해서, 화면에
// 없는 노출이 요약 숫자에만 들어가는 일이 없게 한다.
function focusCardPlan(book) {
  const appearances = book.appearances || [];
  const storeBest = (storeId, predicate) =>
    bestAppearanceFor(
      appearances,
      (item) => item.storeId === storeId && predicate(item)
    );

  const isCategoryRealtime = (item) =>
    item.group === "category" && appearancePeriod(item) === "realtime";

  // 카드 전체가 따라갈 분야 하나. 이름 칸도, 분야 실시간 네모도, 분야 바 두
  // 줄도 전부 이 키만 본다.
  const categoryKey = focusCategoryKey(appearances);

  // 첫째 줄: 서점별 종합 실시간.
  const liveBoxes = FOCUS_STORE_COLUMNS.map((store) => ({
    store,
    qualifier: "종합 실시간",
    appearance: storeBest(store.id, (item) => item.group === "overall-realtime")
  }));

  // 둘째 줄: 분야명 + 예스·알라딘 분야 실시간. 첫 칸이 교보가 아닌 이유는
  // 교보가 분야 실시간을 따로 내주지 않기 때문이다 — 그 자리에 이 책이 어느
  // 분야에서 겨루는지를 적어, 옆 두 칸의 숫자가 무슨 분야 순위인지 밝힌다.
  const categoryBoxes = [
    { kind: "name", value: focusCategoryName(appearances, categoryKey) },
    ...["yes24", "aladin"].map((storeId) => {
      const store = FOCUS_STORE_COLUMNS.find((entry) => entry.id === storeId);

      return {
        store,
        qualifier: "분야 실시간",
        appearance: storeBest(
          storeId,
          (item) => isCategoryRealtime(item) && inCategoryKey(item, categoryKey)
        )
      };
    })
  ];

  // 한 칸에 들어갈 수 있는 목록이 둘 이상이면 순위가 좋은 쪽이 이겼다. 그래서
  // 교보 "주간종합순위"는 종합 주간 33위와 온라인 주간 38위 중 33위만 보여
  // 줬고, 온라인 주간을 연 사람에게는 틀린 값이었다. 서버가 그 자리의 주인을
  // primary 로 찍어 주므로, 주인이 있으면 순위와 무관하게 그쪽을 쓴다.
  const rowMatch = (row, item) => {
    if (appearancePeriod(item) !== row.period || item.group !== row.group) {
      return false;
    }

    return row.group === "category" ? inCategoryKey(item, categoryKey) : true;
  };

  const bars = FOCUS_BAR_ROWS.map((row) => ({
    row,
    cells: FOCUS_STORE_COLUMNS.map((store) => {
      const primary = storeBest(
        store.id,
        (item) => rowMatch(row, item) && item.primary
      );

      // 주인 목록이 정해진 자리에서는 그 목록만 본다. 대체하면 줄 이름과
      // 다른 목록의 순위가 나간다 — "주간종합순위 57위"가 실은 교보
      // 온라인 베스트 주간 57위였고, 교보 종합 주간을 열어 본 사람은 그
      // 순위를 찾을 수 없었다. 주인 목록에 없으면 없는 것이 사실이다.
      if (primary || hasPrimaryList(store.id, row)) {
        return { store, appearance: primary };
      }

      return { store, appearance: storeBest(store.id, (item) => rowMatch(row, item)) };
    })
  }));

  const drawn = new Set();
  [...liveBoxes, ...categoryBoxes].forEach(
    (box) => box.appearance && drawn.add(box.appearance)
  );
  bars.forEach((bar) =>
    bar.cells.forEach((cell) => cell.appearance && drawn.add(cell.appearance))
  );

  return { liveBoxes, categoryBoxes, bars, drawn: [...drawn] };
}

// 한 책은 여러 분야에 동시에 오른다. 카드는 그중 하나를 골라 이름을 적고,
// 아래 분야 줄 두 개도 반드시 그 하나를 따라야 한다. 예전에는 이름만 골라 놓고
// 순위는 분야를 가리지 않고 제일 좋은 것을 집어 왔다 — "AI, 신의 탄생 인간의
// 종말" 카드는 분야를 "경제/경영"이라 적고 알라딘 칸에 컴퓨터/모바일 14위를
// 보여 줬다. 알라딘 경제경영 주간에서 그 책은 47위다. 서점과 나란히 놓고 보면
// 그냥 틀린 숫자다. 그래서 여기서 분야 묶음 하나를 정하고, 그 뒤로는 전부
// 그 묶음만 본다.
// 그 (서점·줄) 자리에 주인 목록이 정해져 있는지. 책이 그 목록에 들었는지와는
// 다른 질문이다 — 안 들었으면 "100위 밖"이 맞는 답이고, 다른 목록으로 대체하면
// 줄 이름과 다른 순위가 나간다.
//
// 첫 화면(부트스트랩)에는 목록이 실려 오지 않는다. 그때는 알 수 없으므로
// false 를 돌려 예전처럼 동작하게 두고, 전체 응답이 도착하면 바로잡힌다.
function hasPrimaryList(storeId, row) {
  const sections = (state.dashboard && state.dashboard.sections) || [];

  return sections.some((section) =>
    (section.lists || []).some(
      (list) =>
        list.storeId === storeId &&
        list.primary === true &&
        list.group === row.group &&
        list.period === row.period
    )
  );
}

function focusCategoryKey(appearances) {
  const categories = sortAppearances(
    appearances.filter(
      (item) =>
        item.group === "category" && (item.categoryGroupKeys || []).length > 0
    )
  );

  for (const store of FOCUS_STORE_COLUMNS) {
    const match = categories.find((item) => item.storeId === store.id);

    if (match) {
      return match.categoryGroupKeys[0];
    }
  }

  return "";
}

// 키를 못 정한 경우(= 저장된 스냅샷이 categoryGroupKeys 를 아직 안 담고 있는
// 옛 수집분)에는 거르지 않고 통과시킨다. 여기서 막아 버리면 배포 직후 다음
// 수집이 돌기 전까지 분야 줄이 통째로 "100위 밖"이 된다 — 틀린 분야를 보여
// 주는 것보다 나쁘다.
function inCategoryKey(item, key) {
  if (!key) {
    return true;
  }

  return (item.categoryGroupKeys || []).includes(key);
}

// 분야명은 서점마다 다르게 적는다(경제/경영, 경제 경영, 경제경영). 카드에는
// 칸 순서와 같은 우선순위로 교보 → 예스 → 알라딘 중 먼저 있는 이름을 적는다.
function focusCategoryName(appearances, key) {
  const categories = sortAppearances(
    appearances.filter(
      (item) =>
        item.group === "category" && item.categoryName && inCategoryKey(item, key)
    )
  );

  for (const store of FOCUS_STORE_COLUMNS) {
    const match = categories.find((item) => item.storeId === store.id);

    if (match) {
      return match.categoryName;
    }
  }

  return "";
}

// 순위 타일에 그 서점 색을 얹기 위한 값. 팔레트는 styles.css의 토큰이 원본이고
// 여기서는 그 토큰을 가리키기만 한다 — 색을 두 곳에 적어 두면 갈라진다.
const STORE_ACCENT_VAR = {
  kyobo: "var(--store-kyobo)",
  yes24: "var(--store-yes24)",
  aladin: "var(--store-aladin)"
};

function storeAccentStyle(storeId) {
  const accent = STORE_ACCENT_VAR[storeId];
  return accent ? ` style="--store-accent:${accent}"` : "";
}

// 서점 필터로 감춘 칸과 순위에 없는 칸은 다른 사실이다. 둘을 같은 말로
// 적으면 교보만 골라 본 사람에게 예스24가 순위권 밖이라고 거짓말하게 된다.
function isStoreHidden(storeId) {
  return state.selectedStore !== "all" && state.selectedStore !== storeId;
}

// 카드 맨 위 네모 셋: 서점별 종합 실시간. 지금 이 순간의 순위라 오늘 무슨
// 일이 일어났는지 여기서 먼저 읽힌다.
// 분야명 칸. 교보가 분야 실시간을 따로 내주지 않아 비는 자리에, 옆 두 칸이
// 무슨 분야 순위인지를 적는다.
// 이름표는 "분야" 한 줄뿐이다. 옆 두 칸은 서점 이름 아래 "분야 실시간"이
// 붙어 두 줄이 되므로, 둘째 줄 자리는 styles.css에서 비워 둔 채 남겨 둔다 —
// 그러지 않으면 이 칸의 분야명만 한 줄 위로 올라서 세 칸이 어긋난다.
function renderFocusCategoryNameBox(name) {
  return `
    <div class="focus-live-box is-name${name ? "" : " is-empty"}">
      <span class="focus-live-label"><span class="focus-live-store">분야</span></span>
      <strong>${escapeHtml(name || "분야 없음")}</strong>
    </div>
  `;
}

function renderFocusLiveBox(store, qualifier, appearance) {
  // 이름표는 두 줄로 못 박아 둔다. "알라딘 종합 실시간"을 한 줄에 넣으면
  // 모바일 카드 폭(화면의 88%)에서 말줄임으로 잘리고, 서점마다 줄 수가
  // 달라지면 세 네모의 순위 숫자가 서로 다른 높이에 선다.
  const label = `<span class="focus-live-label"><span class="focus-live-store">${escapeHtml(
    store.label
  )}</span>${escapeHtml(qualifier)}</span>`;
  const accent = storeAccentStyle(store.id);

  if (!appearance) {
    const hidden = isStoreHidden(store.id);

    return `
      <div class="focus-live-box is-empty"${accent}${
        hidden ? ' title="서점 필터에서 이 서점을 빼 둔 상태입니다"' : ""
      }>
        ${label}
        <strong>${hidden ? "필터 제외" : "순위권 밖"}</strong>
      </div>
    `;
  }

  const source = [appearance.storeName, appearance.listName].filter(Boolean).join(" · ");
  const body = `
    ${label}
    <strong>${escapeHtml(appearance.rank)}<span>위</span></strong>
    ${renderRankDelta(appearance)}
  `;
  const href = rankHref(appearance);

  return href
    ? `<a class="focus-live-box"${accent} href="${escapeHtml(href)}" target="_blank" rel="noreferrer" title="${escapeHtml(`${source} ${appearance.rank}위 위치로 이동${deltaHint(appearance)}${rankTimingNote(appearance)}`)}">${body}</a>`
    : `<div class="focus-live-box"${accent}>${body}</div>`;
}

// 바 셀에는 화살표만 남긴다. 열두 칸에 숫자까지 붙이면 카드가 화살표 밭이
// 되므로, 몇 계단인지는 툴팁에 적는다.
function renderCellDelta(appearance) {
  if (appearance.isNew) {
    return `<span class="focus-bar-move is-new">N</span>`;
  }

  if (typeof appearance.rankDelta !== "number" || appearance.rankDelta === 0) {
    return "";
  }

  return appearance.rankDelta > 0
    ? `<span class="focus-bar-move is-up">▲</span>`
    : `<span class="focus-bar-move is-down">▼</span>`;
}

function renderFocusBarCell(store, appearance) {
  if (!appearance) {
    const hidden = isStoreHidden(store.id);

    // 네 줄 모두 서점이 100위까지 내주는 목록이라(RANK_LIMIT=100), 이 칸이
    // 비었다는 건 "100위 밖"이라는 뜻이다. 줄표만 찍어 두면 아직 안 들어온
    // 값인지 순위가 없는 건지 알 수 없었다. 필터로 감춘 칸은 다른 사실이니
    // 그대로 줄표로 남긴다 — 교보만 골라 본 사람에게 예스24가 100위 밖이라고
    // 거짓말하면 안 된다.
    return `<span class="focus-bar-cell is-empty${
      hidden ? "" : " is-out"
    }" title="${escapeHtml(
      hidden ? `${store.label} · 서점 필터에서 빼 둔 상태` : `${store.label} · 100위 안에 없음`
    )}">${hidden ? "–" : "100위 밖"}</span>`;
  }

  const source = [appearance.storeName, appearance.listName].filter(Boolean).join(" · ");
  const body = `${escapeHtml(appearance.rank)}<span>위</span>${renderCellDelta(appearance)}`;
  const href = rankHref(appearance);
  const hint = `${source} ${appearance.rank}위 위치로 이동${deltaHint(appearance)}${rankTimingNote(appearance)}`;

  // 칸을 색으로 채우지는 않지만, 어느 서점 순위인지는 칸마다 밝혀야 한다.
  // 그래서 배경 대신 숫자 자체에 그 서점 색을 입힌다 — 위 네모의 서점 이름과
  // 같은 색이므로 둘이 같은 서점을 가리키는 것으로 읽힌다.
  const accent = storeAccentStyle(store.id);

  return href
    ? `<a class="focus-bar-cell"${accent} href="${escapeHtml(href)}" target="_blank" rel="noreferrer" title="${escapeHtml(hint)}">${body}</a>`
    : `<span class="focus-bar-cell"${accent} title="${escapeHtml(source)}">${body}</span>`;
}

// 네 줄에는 색을 칠하지 않는다. 예전에는 줄 배경에 최고 순위만큼 길이가 차는
// 색 바를 깔고 칸마다 서점색을 얹었는데, 한 카드에 네 줄 × 세 칸이라 카드가
// 색 밭이 되고 정작 읽어야 하는 숫자가 뒤로 밀렸다. 어느 칸이 어느 서점인지는
// 위 네모 줄의 이름표가 열 머리 노릇을 하므로 색 없이도 읽힌다.
function renderFocusBar(bar) {
  const hasAny = bar.cells.some((cell) => cell.appearance);

  return `
    <div class="focus-bar${hasAny ? "" : " is-empty"}">
      <span class="focus-bar-label">${escapeHtml(bar.row.label)}</span>
      <span class="focus-bar-cells">
        ${bar.cells.map((cell) => renderFocusBarCell(cell.store, cell.appearance)).join("")}
      </span>
    </div>
  `;
}

// 직전 수집 대비 이동. 히스토리가 없으면(첫 수집) 아무것도 그리지 않는다.
function renderRankDelta(item) {
  if (item.isNew) {
    return `<span class="rank-delta is-new">NEW</span>`;
  }

  if (typeof item.rankDelta !== "number") {
    return "";
  }

  if (item.rankDelta > 0) {
    return `<span class="rank-delta is-up">▲${escapeHtml(item.rankDelta)}</span>`;
  }

  if (item.rankDelta < 0) {
    return `<span class="rank-delta is-down">▼${escapeHtml(Math.abs(item.rankDelta))}</span>`;
  }

  return `<span class="rank-delta is-flat">—</span>`;
}

// 목록마다 수집 주기가 달라(실시간 60분, 일·주간 6시간) "직전 수집"이 가리키는
// 시각이 다르므로, 툴팁에 실제 기준 시각을 적어 둔다.
function deltaHint(item) {
  const baseline = state.dashboard && state.dashboard.deltaBaselineAt;

  if (!baseline) {
    return "";
  }

  if (item.isNew) {
    return ` · ${formatDateTime(baseline)} 수집에는 없었음`;
  }

  if (typeof item.rankDelta !== "number") {
    return "";
  }

  if (item.rankDelta === 0) {
    return ` · ${formatDateTime(baseline)} 수집과 같은 순위`;
  }

  return ` · ${formatDateTime(baseline)} 수집 ${item.previousRank}위 대비`;
}

// 순위에서 빠진 자리는 칸이 사라져 배지를 붙일 곳이 없으므로 따로 그린다.
// 좋은 소식만 보이고 나쁜 소식이 침묵하는 걸 막는 쪽이 이 화면의 목적에 맞다.
function renderDroppedOut(book) {
  const dropped = visibleDropouts(book);

  if (!dropped.length) {
    return "";
  }

  return dropped
    .map((item) => {
      // "이탈"을 앞에 둔다. 칩은 좁은 화면에서 말줄임되므로 뒤에 두면 하필
      // 뜻을 지닌 단어가 잘려 "88위 → 이..." 로 남는다.
      const label = `이탈 · ${item.storeName} · ${item.listName} · 직전 ${item.previousRank}위`;

      return `<span class="focus-chip is-dropped" title="${escapeHtml(label)}">${escapeHtml(label)}</span>`;
    })
    .join("");
}

// 서점이 밝히는 집계 기준. 우리가 수집한 시각과 다르므로 따로 보여 준다 —
// 실시간 목록도 서점 쪽 기준이 한 시간 전일 수 있다.
// 서점이 밝힌 집계 기준과 우리가 가져온 시각의 차이. 목표는 5분 이내다.
//
// 분 단위로 견줄 수 있는 것은 시각까지 적어 주는 기준뿐이다("2026.09.09 17:00").
// 주간·일간은 기준이 주·날짜 단위라 분으로 잴 것이 없고, 알라딘은 기준 자체를
// 밝히지 않는다. 잴 수 없는 것을 0분이라고 적으면 그게 제일 나쁜 거짓말이므로
// 그런 칸은 왜 못 재는지를 적는다.
const COLLECT_LAG_LIMIT_MINUTES = 5;

function parseStoreStamp(stamp) {
  const m = String(stamp || "").match(/(20\d{2})\.(\d{2})\.(\d{2})\s+(\d{1,2}):(\d{2})/);

  if (!m) {
    return null;
  }

  // 서점 표기는 한국 시간이다. UTC 로 옮겨서 우리 수집 시각과 같은 축에 둔다.
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] - 9, +m[5]);
}

// 서점이 그 기준을 올린 뒤, 우리가 그것을 집어 오기까지 걸린 시간.
//
// 이 숫자가 뜻을 가지려면 collectedAt 이 "값이 바뀐 시각"이어야 한다. 예전에는
// 마지막으로 긁은 시각이어서, 교보가 10:00 기준을 그대로 내주는 동안 전수 수집이
// 같은 값을 10:54 에 다시 긁으면 지연이 54분으로 부풀어 빨갛게 떴다. 늦은 게
// 아니라 서점이 새로 올린 것이 없었을 뿐이다. 지금은 순위가 그대로면 서버가
// collectedAt 을 옮기지 않으므로(server.js 의 sameRanking), 이 뺄셈이 그대로 답이 된다.
function renderCollectLag(group) {
  const storeAt = parseStoreStamp(group.sourceStamp);

  if (storeAt === null) {
    return `<span class="cs-lag-na" title="이 순위의 집계 기준은 시각까지 적혀 있지 않아 분 단위로 견줄 수 없습니다">–</span>`;
  }

  const ours = Date.parse(group.collectedAt || "");

  if (!Number.isFinite(ours)) {
    return `<span class="cs-lag-na">–</span>`;
  }

  // 서점이 이 기준을 올린 뒤 우리가 그것을 집어 오기까지 걸린 시간.
  // updatedAt 은 값이 바뀌었을 때만 움직이므로, 같은 값을 다시 긁어도 늘지 않는다.
  const minutes = Math.max(0, Math.round((ours - storeAt) / 60000));

  // 우리가 늦어서 생길 수 있는 지연의 한계는 "우리 확인 주기"다.
  //
  // 5분마다 들여다보므로, 서점이 13:00 기준을 13:00 에 올렸다면 우리는 늦어도
  // 13:05 에는 그것을 집는다. 그런데 14:02 에 집었다면 서점이 13:00 기준을
  // 14시 가까이 되어서야 내주기 시작했다는 뜻이다 — 우리가 늦은 게 아니다.
  //
  // 처음에는 한 시간을 기준으로 뒀는데 예스24가 51분으로 떠서 그대로 빨갰다.
  // 우리가 더 자주 가져와도 줄지 않는 숫자를 경고색으로 칠하면, 정작 우리가
  // 늦었을 때 그 색을 아무도 믿지 않는다.
  const cycle = collectIntervalMs() / 60000;
  const storeBehind = minutes > Math.max(cycle * 2, 10);
  const over = !storeBehind && minutes > COLLECT_LAG_LIMIT_MINUTES;
  const hint = storeBehind
    ? `이 서점은 아직 ${group.sourceStamp} 기준을 최신으로 내주고 있습니다. 우리가 더 자주 가져와도 줄지 않는 차이입니다.`
    : over
      ? `서점이 ${group.sourceStamp} 기준을 올린 뒤 ${minutes}분 만에 가져왔습니다.`
      : `서점이 ${group.sourceStamp} 기준을 올린 직후(${minutes}분)에 가져왔습니다.`;

  // 서점이 늦은 경우는 색을 빼고 "서점 기준"이라고 적는다. 숫자만 회색으로
  // 두면 무슨 뜻인지 알 수 없다.
  const tone = storeBehind ? " is-store" : over ? " is-over" : " is-ok";
  const text = storeBehind ? `서점 ${minutes}분` : `${minutes}분`;

  return `<span class="cs-lag-value${tone}" title="${escapeHtml(hint)}">${escapeHtml(text)}</span>`;
}

function renderSourceBasis(list) {
  const stamp = list.sourceStamp || "";
  const cadence = list.cadence || "";

  // 알라딘은 어느 페이지에도 집계 기준을 적지 않는다. 비워 두면 위의 "마지막 수집"
  // 시각이 순위 기준으로 읽히므로, 밝히지 않았다는 사실을 그대로 적는다.
  if (!stamp && !cadence) {
    return `<span class="panel-basis is-unknown" title="이 서점은 순위 집계 기준을 페이지에 표기하지 않습니다">서점 기준 미표기</span>`;
  }

  const label = stamp ? `서점 기준 ${stamp}` : `서점 기준 · ${cadence}`;
  const title = [stamp ? `서점이 밝힌 집계 기준: ${stamp}` : "", cadence]
    .filter(Boolean)
    .join(" · ");

  return `<span class="panel-basis" title="${escapeHtml(title)}">${escapeHtml(label)}</span>`;
}

function formatPublishedDate(value) {
  if (!value) {
    return "출간일 확인 중";
  }

  const text = String(value);

  // 출처가 "2026년 8월"까지만 준 경우는 YYYY-MM으로 온다. 없는 일자를
  // 만들어 붙이지 않고 월까지만 보여 준다.
  if (/^\d{4}-\d{2}$/.test(text)) {
    return `출간 ${text.replace("-", ".")}`;
  }

  return `출간 ${text.replaceAll("-", ".")}`;
}

// 카드를 하나씩 훑지 않아도 이번 수집이 어느 쪽으로 움직였는지 보이게 접는다.
// 세는 단위는 책이 아니라 노출(appearance)이다 — 한 책이 목록마다 따로 움직인다.
// 카드에 실제로 그려지는 것만 센다. 화면 배지보다 큰 숫자를 적으면 요약이 방해가 된다.
function summarizeFocusDeltas(books) {
  const summary = { up: 0, down: 0, entered: 0, dropped: 0 };

  books.forEach((book) => {
    focusCardPlan(book).drawn.forEach((item) => {
      if (item.isNew) {
        summary.entered += 1;
      }

      if (typeof item.rankDelta !== "number") {
        return;
      }

      if (item.rankDelta > 0) {
        summary.up += 1;
      } else if (item.rankDelta < 0) {
        summary.down += 1;
      }
    });

    summary.dropped += visibleDropouts(book).length;
  });

  return summary;
}

function renderFocusDeltaSummary(books) {
  // 비교할 직전 수집이 없으면(첫 수집) 0을 늘어놓지 않고 줄 자체를 뺀다.
  if (!(state.dashboard && state.dashboard.deltaBaselineAt)) {
    return "";
  }

  const summary = summarizeFocusDeltas(books);
  // 0인 항목은 적지 않는다. "상승 0"은 읽는 사람에게 아무것도 알려 주지 않는다.
  // 단위는 "곳"이다 — 옆에 "N종 추적"이 붙어 있어 안 적으면 책 수로 읽힌다.
  const parts = [
    ["상승", summary.up],
    ["하락", summary.down],
    ["신규", summary.entered],
    ["이탈", summary.dropped]
  ]
    .filter(([, count]) => count > 0)
    .map(([label, count]) => `${label} ${escapeHtml(count)}곳`);

  return `<p class="focus-delta-summary">${parts.length ? parts.join(" · ") : "변화 없음"}</p>`;
}

function renderFocusBoardV2() {
  const focusBooks = getVisibleFocusBooks();

  return `
    <section class="focus-board section-block focus-board-priority" id="focus-books">
      <div class="section-heading">
        <div>
          <div class="section-label">Sangsang Square</div>
          <h2>상상스퀘어 도서 순위</h2>
          ${renderFocusDeltaSummary(focusBooks)}
        </div>
        <span class="section-count">${
          state.search
            ? `검색 결과 ${escapeHtml(focusBooks.length)}종`
            : `${escapeHtml(focusBooks.length)}종 추적`
        }</span>
      </div>
      ${!focusBooks.length && state.search
        ? '<div class="panel-empty">검색어와 일치하는 상상스퀘어 도서가 없습니다.</div>'
        : ""}
      <div class="focus-grid">
        ${focusBooks
          .map((book) => {
            const appearances = book.appearances || [];
            const plan = focusCardPlan(book);

            // 제목은 그 책 교보문고 상품 페이지로 보낸다. 한때 순위 페이지로
            // 돌렸었는데(카드 안에서 목적지를 하나로 맞추려고), 제목을 누르는
            // 사람이 찾는 것은 순위 안의 위치가 아니라 그 책이다. 순위로 가는
            // 길은 숫자 칸과 바가 이미 전부 맡고 있다.
            //
            // book.link 는 서버가 이 클릭을 위해 만든 값이다 — 카탈로그에서 얻은
            // 교보 링크가 1순위, 없으면 교보 순위에서 얻은 링크, 그다음이 다른
            // 서점이다.
            const titleHref = book.link || "";
            const titleHint = `${book.title} 교보문고 상품 페이지 열기`;

            const droppedOut = renderDroppedOut(book);
            // 카드 아래 상태 표시는 "순위 이탈"만 남았다.
            //
            // "순위 확인"과 "진입 대기"는 뺐다. 둘 다 카드를 보면 이미 아는 것을 한
            // 번 더 적었을 뿐이다 — 순위가 찍혀 있으면 확인된 것이고, 아무것도 없으면
            // 아직 못 들어간 것이다. 그 한 마디 때문에 구분선이 한 줄씩 그어져 모든
            // 카드가 한 칸씩 길었다.
            //
            // 이탈만 다르다. 이건 카드에서 읽어 낼 수 없다. 지금 순위가 없다는 점은
            // 진입 대기와 똑같아 보이는데, 실제로는 직전 수집에 있다가 빠진 것이다.
            // 바로 아래 focus-appearances 가 어디서 빠졌는지까지 이어서 보여 준다.
            const statusLabel = !appearances.length && droppedOut ? "순위 이탈" : "";

            return `
              <article class="focus-card${book.pinned ? " is-pinned" : ""}">
                <div class="focus-head">
                  <div class="focus-title-row">
                    <h3 class="focus-title">
                      ${titleHref
                        ? `<a href="${escapeHtml(titleHref)}" target="_blank" rel="noreferrer" title="${escapeHtml(titleHint)}">${escapeHtml(book.title)}</a>`
                        : escapeHtml(book.title)}
                    </h3>
                    ${book.pinned
                      ? `<span class="focus-pin" title="첫 화면 맨 앞에 고정해 둔 도서입니다">주요 도서</span>`
                      : ""}
                  </div>
                  <p class="focus-published">${escapeHtml(formatPublishedDate(book.latestPublishedAt))}</p>
                </div>
                <div class="focus-live-row">
                  ${plan.liveBoxes
                    .map((box) => renderFocusLiveBox(box.store, box.qualifier, box.appearance))
                    .join("")}
                </div>
                <div class="focus-live-row">
                  ${plan.categoryBoxes
                    .map((box) =>
                      box.kind === "name"
                        ? renderFocusCategoryNameBox(box.value)
                        : renderFocusLiveBox(box.store, box.qualifier, box.appearance)
                    )
                    .join("")}
                </div>
                <div class="focus-bar-list">
                  ${plan.bars.map((bar) => renderFocusBar(bar)).join("")}
                </div>
                ${statusLabel
                  ? `<div class="focus-card-foot">
                  <span class="focus-status dropped">${statusLabel}</span>
                </div>`
                  : ""}
                ${droppedOut ? `<div class="focus-appearances">${droppedOut}</div>` : ""}
              </article>
            `;
          })
          .join("")}
      </div>
    </section>
  `;
}

// 모바일에서 서점 사이를 옆으로 넘겨 보는 자리의 이름표다. 손가락으로 밀어도
// 되고 여기를 눌러도 된다 — 누르면 그 서점 자리로 미끄러진다. 화면을 다시 그리지
// 않고 스크롤만 옮기므로, 보고 있던 순위 구간이 그대로 남는다.
// 이름표는 칸 순서로 가리킨다. 서점 id로 찾으면 주간 화면이 어긋난다 —
// 거기서는 교보 목록이 둘(종합 주간, 온라인 주간)이라 같은 id가 두 번 나온다.
// 그때는 이름도 서점명 대신 목록을 가르는 말로 바꾼다.
function swipeLabel(list, lists) {
  const sameStore = lists.filter((other) => other.storeId === list.storeId);

  if (sameStore.length < 2) {
    return list.storeName;
  }

  // 서점명을 그대로 두고 가르는 말을 뒤에 붙인다 — "교보문고 종합", "교보문고 온라인".
  // 가르는 말만 남기면 짧기는 한데, 그 둘이 어느 서점 것인지가 이름표에서 사라진다.
  const distinct = String(list.name || "").trim().split(/\s+/)[0];

  return distinct ? `${list.storeName} ${distinct}` : list.storeName;
}

function renderSwipeSwitcher(lists, label) {
  if (lists.length < 2) {
    return "";
  }

  return `
    <div class="store-switcher swipe-switcher" aria-label="${escapeHtml(label)}">
      ${lists
        .map(
          (list, index) => `
            <button
              type="button"
              class="store-switcher-button ${index === 0 ? "active" : ""}"
              data-swipe-index="${index}"
              aria-pressed="${index === 0 ? "true" : "false"}"
              style="--switch-accent:${escapeHtml(list.accent)}"
            >
              ${escapeHtml(swipeLabel(list, lists))}
              ${list.typeLabel ? `<span>${escapeHtml(list.typeLabel)}</span>` : ""}
            </button>
          `
        )
        .join("")}
    </div>
  `;
}

function renderStoreSwitcher(
  lists,
  selectedStore,
  dataAttribute,
  label,
  getSubLabel = () => "TOP 100"
) {
  return `
    <div class="store-switcher" aria-label="${escapeHtml(label)}">
      ${lists
        .map(
          (list) => `
            <button
              type="button"
              class="store-switcher-button ${selectedStore === list.storeId ? "active" : ""}"
              ${dataAttribute}="${escapeHtml(list.storeId)}"
              aria-pressed="${selectedStore === list.storeId ? "true" : "false"}"
              style="--switch-accent:${escapeHtml(list.accent)}"
            >
              ${escapeHtml(list.storeName)}
              <span>${escapeHtml(getSubLabel(list))}</span>
            </button>
          `
        )
        .join("")}
    </div>
  `;
}

function renderRealtimeBoard(lists) {
  if (!lists.length) {
    return "";
  }

  const totalCollected = lists.reduce((sum, list) => sum + (list.itemCount || 0), 0);

  return `
    <section class="section-block realtime-board" id="realtime-rankings">
      <div class="section-heading realtime-heading">
        <div>
          <div class="section-label live-label"><span aria-hidden="true"></span> Live now</div>
          <h2>전체 실시간 TOP 100</h2>
          <p>가장 자주 보는 순위입니다. 20위 단위로 빠르게 이동할 수 있습니다.</p>
        </div>
        ${renderWatchedChip()}
        <div class="realtime-total">
          <strong>${escapeHtml(totalCollected)}</strong>
          <span>권 수집</span>
        </div>
      </div>
      ${renderSwipeSwitcher(lists, "실시간 서점 넘겨 보기")}
      <div class="realtime-grid">
        ${lists
          .map(
            (list) => `
              <div class="realtime-store-card" data-store-id="${escapeHtml(list.storeId)}">
                ${renderCard(list)}
              </div>
            `
          )
          .join("")}
      </div>
    </section>
  `;
}

function renderCategoryPeriodSwitcher(lists, accent) {
  const available = CATEGORY_PERIODS.filter((period) =>
    lists.some((list) => list.period === period.key)
  );

  const accentStyle = accent ? ` style="--switch-accent:${escapeHtml(accent)}"` : "";

  return `
    <div class="category-period-switcher" aria-label="분야별 순위 기간 선택"${accentStyle}>
      ${available
        .map(
          (period) => `
            <button
              type="button"
              class="category-period-button ${state.categoryPeriod === period.key ? "active" : ""}"
              data-category-period="${escapeHtml(period.key)}"
              aria-pressed="${state.categoryPeriod === period.key ? "true" : "false"}"
            >
              ${escapeHtml(period.label)}
            </button>
          `
        )
        .join("")}
    </div>
  `;
}

// 분야별 항목은 대시보드 응답에 없다(서점 전체 분야를 담으면 10MB를 넘겨 CDN 캐시가
// 꺼진다). 지금 보고 있는 분야 세 개만 /api/list 로 받아 두고 재사용한다.
const loadedLists = new Map();
// 분야+기간 단위로 받는다. 지금 요청이 나가 있는 것 — 같은 주소를 겹쳐 부르지 않는다.
const loadingGroups = new Set();
// 분야+기간을 마지막으로 받은 때. 한 번 받은 것은 refresh 로 부를 때만 다시 받는다.
const groupLoadedAt = new Map();
const failedGroups = new Map();
// 받다가 실패한 때. 그 분야는 이만큼 지나기 전에는 다시 부르지 않는다 — 실패하면 다시
// 그리고, 다시 그리면 또 부르고, 또 실패해서 요청이 끝없이 도는 것을 여기서 끊는다
// (2026-12-03, 옆 분야 미리 받기가 404 를 받자 초당 수십 번 돌았다).
const groupFailedAt = new Map();
const GROUP_RETRY_MS = 30 * 1000;

function shownGroupToken() {
  return `${state.categoryGroup}:${state.categoryPeriod}`;
}

// 캐시에 얹히느냐가 전부다 — CDN MISS는 1.2~1.4초, HIT는 13~31ms다.
// 그래서 주소를 분야+기간으로 고정한다. 34분야 × 3기간 = 102개뿐이라
// 누군가 한 번 열면 그 뒤로는 모두가 캐시를 쓴다.
//
// refresh: 이미 받아 둔 분야를 다시 받는다(refreshShownGroup). 예전에는 한 번 받은 분야
// 목록을 화면을 닫을 때까지 다시 받지 않았다. 아침에 열어 둔 화면의 분야 순위는 저녁까지
// 아침 것이었고, 그 숫자를 서점과 견주면 당연히 달랐다.
function requestGroup(groupKey, period, options = {}) {
  const token = `${groupKey}:${period}`;
  const already = groupLoadedAt.has(token);

  if (loadingGroups.has(token) || (already && !options.refresh)) {
    return;
  }

  // 방금 실패한 분야는 잠깐 쉰다. 누가 부르든(그리기·5분 확인·옆 분야 미리 받기) 같다.
  if (Date.now() - (groupFailedAt.get(token) || 0) < GROUP_RETRY_MS) {
    return;
  }

  loadingGroups.add(token);

  fetch(`/api/list?group=${encodeURIComponent(groupKey)}&period=${encodeURIComponent(period)}`)
    .then((response) => {
      // 그 분야에 이 기간의 목록이 없다는 답이다(알라딘 장르소설 실시간처럼). 실패가 아니다.
      if (response.status === 404) {
        return { lists: [] };
      }

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      return response.json();
    })
    .then((payload) => {
      // 다시 받았는데 달라진 것이 없으면 다시 그리지 않는다(보던 자리가 흔들린다).
      let changed = failedGroups.has(token);
      let unread = false;

      for (const list of payload.lists || []) {
        if (list && list.id) {
          const before = loadedLists.get(list.id);

          // 서버가 저장소를 잠깐 못 읽으면 빈 목록에 사유만 적어 준다. 보이던 순위를 그것으로
          // 덮지 않는다 — 방금까지 맞던 값이다. 조금 뒤에 다시 받는다.
          if (
            before &&
            (before.items || []).length &&
            list.error &&
            !(list.items || []).length
          ) {
            unread = true;
            continue;
          }

          if (
            !before ||
            before.updatedAt !== list.updatedAt ||
            (before.warning || "") !== (list.warning || "") ||
            (before.error || "") !== (list.error || "")
          ) {
            changed = true;
          }

          loadedLists.set(list.id, list);
        }
      }

      if (unread) {
        groupFailedAt.set(token, Date.now());
      } else {
        groupLoadedAt.set(token, Date.now());
        groupFailedAt.delete(token);
      }

      failedGroups.delete(token);

      return changed;
    })
    .catch((error) => {
      groupFailedAt.set(token, Date.now());

      // 다시 받다가 실패한 것은 조용히 넘긴다 — 보이던 목록은 방금까지 맞던 값이고
      // 다음 확인에서 다시 받는다. 처음 받다가 실패했을 때만 그 자리에 사유를 적는다.
      if (already) {
        return false;
      }

      failedGroups.set(token, `목록을 불러오지 못했습니다. ${error.message}`);

      // 사유를 적을 자리는 지금 보고 있는 분야뿐이다. 미리 받던 옆 분야가 실패한 것으로는
      // 화면을 다시 그리지 않는다.
      return token === shownGroupToken();
    })
    .then((changed) => {
      loadingGroups.delete(token);

      if (changed) {
        renderDashboard();
      }
    });
}

// 지금 보고 있는 분야를 다시 받는다. 열어 둔 화면이 5분마다 순위표가 바뀌었는지 물을 때
// 같이 부른다(refreshIfChanged). 분야 목록은 순위표(스냅샷)와 따로 저장되고 따로 바뀌므로
// 순위표가 그대로여도 분야 목록은 달라져 있을 수 있다.
//
// 가려진 탭은 받지 않고 빚으로 적어 둔다. 탭으로 돌아오는 순간 갚는다(watchTabReturn).
// 종일 열어만 둔 탭이 5분마다 목록을 받아 가면 보는 사람 없이 저장소만 읽힌다.
let groupRefreshOwed = false;

function refreshShownGroup() {
  if (document.visibilityState === "hidden") {
    groupRefreshOwed = true;
    return;
  }

  groupRefreshOwed = false;

  const showing =
    state.activeView === "category" && state.categoryGroup && state.categoryPeriod
      ? `${state.categoryGroup}:${state.categoryPeriod}`
      : "";

  // 보고 있는 분야만 다시 받는다. 보지 않는 분야(미리 받아 둔 옆 분야 포함)는 그 분야를
  // 열 때 받은 지 오래됐으면 다시 받는다(renderCategoryBoard 의 groupIsStale) — 보지도
  // 않는 분야를 5분마다 전부 다시 받으면 저장소만 읽힌다.
  if (showing && (groupLoadedAt.has(showing) || failedGroups.has(showing))) {
    requestGroup(state.categoryGroup, state.categoryPeriod, { refresh: true });
  }
}

// 받아 둔 분야가 한 수집 주기(5분)보다 오래됐는가. 한 번도 안 받았으면 오래된 것이다.
function groupIsStale(token) {
  const loadedAt = groupLoadedAt.get(token);

  return !loadedAt || Date.now() - loadedAt > collectIntervalMs();
}

function withLoadedItems(list) {
  if (!list.itemsDeferred) {
    return list;
  }

  const loaded = loadedLists.get(list.id);

  if (!loaded) {
    // 지금 보고 있는 분야로 찾는다. 목록의 첫 분야로 찾으면 두 분야가 함께 쓰는 목록
    // (교보 중등·고등 참고서)은 둘째 분야 화면에서 실패 사유를 못 찾아 "불러오는 중"으로 남는다.
    const failure = failedGroups.get(`${state.categoryGroup}:${list.period}`);

    if (failure) {
      return { ...list, error: failure };
    }

    return { ...list, pendingItems: true };
  }

  // 권수·기준 날짜·경고도 따로 받은 목록의 것을 쓴다. 순위표에 실린 값은 순위표를 마지막으로
  // 만든 때의 것이라, 항목만 새것으로 바꾸면 "100권 수집 · 12월 2일 기준" 같은 머리글이
  // 아래 순위와 어긋난다.
  return {
    ...list,
    items: loaded.items || [],
    itemCount: Number.isFinite(loaded.itemCount) ? loaded.itemCount : list.itemCount,
    // 서점이 비워 둔 목록에는 기준 시각이 없다(server.js isYes24NoProducts). 순위표를 만든
    // 때의 옛 기준 시각을 빈 목록 옆에 붙이지 않는다.
    sourceStamp: loaded.sourceStamp || ((loaded.items || []).length ? list.sourceStamp : ""),
    updatedAt: loaded.updatedAt || list.updatedAt,
    checkedAt: loaded.checkedAt || list.checkedAt,
    warning: loaded.warning || "",
    stale: Boolean(loaded.stale),
    error: loaded.error || ""
  };
}

function categoryGroupsWithLists(lists) {
  const groups = (state.dashboard && state.dashboard.categoryGroups) || [];
  const available = new Set();

  for (const list of lists) {
    for (const key of list.groupKeys || []) {
      available.add(key);
    }
  }

  return groups.filter((group) => available.has(group.key));
}

// 실시간·일간·주간 화면과 같은 구성으로 그린다. 분야를 하나 고르면 그 분야의
// 세 서점 순위가 나란히 선다 — 서점을 바꿔 가며 볼 필요가 없다.
// 한 서점에만 있는 분야는 그 서점 칸만 선다(예: 알라딘 장르소설).
function renderCategoryBoard(lists) {
  if (!lists.length) {
    return `
      <section class="section-block category-board" id="category-rankings">
        <div class="section-heading">
          <div>
            <div class="section-label">Categories</div>
            <h2>분야별 순위</h2>
            <p>분야별 순위는 교보문고, 예스24, 알라딘에서 볼 수 있습니다.</p>
          </div>
        </div>
        <div class="section-empty">상단에서 서점을 선택하면 분야별 순위를 볼 수 있습니다.</div>
      </section>
    `;
  }

  const groups = categoryGroupsWithLists(lists);

  if (!groups.length) {
    return "";
  }

  if (!groups.some((group) => group.key === state.categoryGroup)) {
    state.categoryGroup = groups[0].key;
  }

  const groupLists = lists.filter((list) =>
    (list.groupKeys || []).includes(state.categoryGroup)
  );

  // 교보는 분야별 실시간을 제공하지 않아 그 칸은 세우지 않는다(아래 참고).
  // 기간 목록도 이걸 반영해야 한다 — 교보에만 있는 분야(한국소개도서)는
  // 실시간을 남겨 두면 칸이 하나도 없는 화면이 된다.
  const shownLists = groupLists.filter(
    (list) => !(list.storeId === "kyobo" && list.realtime)
  );

  // 기간은 이 분야에 실제로 있는 것만 고른다. 서점이 안 내주는 조합이 있어서
  // (알라딘 장르소설 실시간처럼) 전체 기준으로 고르면 빈 화면이 된다.
  const periods = CATEGORY_PERIODS.filter((period) =>
    shownLists.some((list) => list.period === period.key)
  );

  if (!periods.length) {
    return "";
  }

  // 이 분야에 지금 고른 기간이 없으면 다른 것으로 바꿔 준다. 기본값(주간)이
  // 있으면 그걸 쓰고, 그것마저 없는 분야에서만 남은 것 중 첫 번째를 쓴다.
  if (!periods.some((period) => period.key === state.categoryPeriod)) {
    const fallback = periods.find((period) => period.key === CATEGORY_PERIOD_DEFAULT);

    state.categoryPeriod = (fallback || periods[0]).key;
  }

  // 교보는 분야별 실시간을 제공하지 않는다. 우리가 종합 실시간 100위를 분야로
  // 쪼개 만든 목록이라, 클릭하면 갈 수 있는 곳이 종합 실시간 페이지뿐이다 —
  // 분야 페이지로는 갈 수가 없고(/realtime/domestic/13 은 404) 그 페이지에서
  // 그 책을 찾는 데 3.4~4.9초가 걸리며, 순위가 흔들리면 아예 없기도 하다.
  // 옆 두 서점은 각자 분야 페이지로 정확히 가므로, 교보만 어긋난 칸이 된다.
  // 그래서 실시간에서는 교보 칸을 세우지 않고 이유를 밝힌다.
  // 일간·주간은 교보도 분야 페이지가 있어 그대로 세 칸이 선다.
  const hiddenStores = groupLists.filter(
    (list) => list.period === state.categoryPeriod && list.storeId === "kyobo" && list.realtime
  );

  const activeLists = sortByStoreOrder(
    shownLists.filter((list) => list.period === state.categoryPeriod)
  ).map(withLoadedItems);

  // 지금 분야를 받아 두고, 좌우 이웃도 한가할 때 미리 당긴다.
  // 분야는 좌우로 훑어 보는 자리라 다음에 누를 것이 대개 옆에 있다.
  // 받아 둔 지 한 주기(5분)가 넘은 분야는 보이던 값을 그대로 둔 채 뒤에서 다시 받는다.
  // 달라졌으면 그때 다시 그린다. 미리 받아 둔 옆 분야를 한참 뒤에 눌렀을 때 옛 순위가
  // 그대로 남지 않게 하려는 것이다.
  // 받다가 실패한 분야는 잠깐 쉬었다가 다시 받는다(requestGroup 의 GROUP_RETRY_MS) — 쉬지
  // 않으면 다시 그리기 → 다시 요청 → 또 실패로 맴돈다.
  const shownToken = shownGroupToken();

  if (activeLists.some((list) => list.pendingItems) || groupIsStale(shownToken)) {
    // 방금 받았는데도 빈 칸이 남은 것(서점이 그 목록을 안 내준 경우)은 다시 부르지 않는다.
    requestGroup(state.categoryGroup, state.categoryPeriod, { refresh: groupIsStale(shownToken) });
  } else {
    const idle = window.requestIdleCallback || ((fn) => window.setTimeout(fn, 300));
    const groupIndex = groups.findIndex((group) => group.key === state.categoryGroup);
    const period = state.categoryPeriod;
    // 이 기간의 목록이 없는 분야는 받을 것이 없다(알라딘 장르소설에는 실시간이 없다).
    const neighbours = [1, -1, 2, -2]
      .map((offset) => groups[groupIndex + offset])
      .filter(
        (group) =>
          group &&
          lists.some(
            (list) => list.period === period && (list.groupKeys || []).includes(group.key)
          )
      );

    idle(() => {
      for (const group of neighbours) {
        requestGroup(group.key, period);
      }
    });
  }

  const activeGroup = groups.find((group) => group.key === state.categoryGroup);
  const totalCollected = activeLists.reduce((sum, list) => sum + (list.itemCount || 0), 0);
  const storeNote = hiddenStores.length
    ? "교보문고는 분야별 실시간 순위를 제공하지 않아 일간·주간에서만 볼 수 있습니다."
    : activeLists.length < 3
      ? `이 분야는 ${activeLists.map((list) => list.storeName).join("·")}에만 있습니다.`
      : "";

  return `
    <section class="section-block category-board" id="category-rankings">
      <div class="section-heading">
        <div>
          <div class="section-label">Categories</div>
          <h2>분야별 순위</h2>
          <p>분야를 고르면 세 서점 순위가 나란히 섭니다.${storeNote ? " " + escapeHtml(storeNote) : ""}</p>
        </div>
        ${renderWatchedChip()}
        <div class="realtime-total">
          <strong>${escapeHtml(totalCollected)}</strong>
          <span>권 수집</span>
        </div>
      </div>
      ${renderCategoryPeriodSwitcher(shownLists, activeLists[0] && activeLists[0].accent)}
      <div class="category-selector" aria-label="분야 선택">
        ${groups
          .map(
            (group) => `
              <button
                type="button"
                class="category-selector-button ${group.key === state.categoryGroup ? "active" : ""}"
                data-category-group="${escapeHtml(group.key)}"
                aria-pressed="${group.key === state.categoryGroup ? "true" : "false"}"
              >
                ${escapeHtml(group.label)}
              </button>
            `
          )
          .join("")}
      </div>
      ${renderSwipeSwitcher(activeLists, "분야별 서점 넘겨 보기")}
      <div class="standard-grid">
        ${activeLists.map(renderCard).join("")}
      </div>
    </section>
  `;
}

function sortByStoreOrder(lists) {
  return [...lists].sort(
    (a, b) =>
      STORE_ALERT_ORDER.indexOf(a.storeId) - STORE_ALERT_ORDER.indexOf(b.storeId)
  );
}

function renderOverallPeriodBoard(lists, options) {
  if (!lists.length) {
    return "";
  }

  // extraLists·extraTitle 은 지웠다. 월간을 주간 화면 밑에 끼워 넣으려고 둔
  // 장치였는데, 월간이 제 탭을 갖게 되어 쓰는 곳이 없어졌다.
  const { id, label, title, description } = options;
  const totalCollected = lists.reduce((sum, list) => sum + (list.itemCount || 0), 0);

  return `
    <section class="section-block standard-board" id="${escapeHtml(id)}">
      <div class="section-heading">
        <div>
          <div class="section-label">${escapeHtml(label)}</div>
          <h2>${escapeHtml(title)}</h2>
          <p>${escapeHtml(description)}</p>
        </div>
        ${renderWatchedChip()}
        <div class="realtime-total">
          <strong>${escapeHtml(totalCollected)}</strong>
          <span>권 수집</span>
        </div>
      </div>
      ${renderSwipeSwitcher(sortByStoreOrder(lists), `${title} 서점 넘겨 보기`)}
      <div class="standard-grid">
        ${sortByStoreOrder(lists).map(renderCard).join("")}
      </div>
    </section>
  `;
}

function renderDashboardSections(visibleSections) {
  const lists = flattenLists(visibleSections);
  const standardLists = lists.filter((list) => list.group === "standard" || !list.group);
  const byPeriod = (period) => standardLists.filter((list) => list.period === period);

  const views = {
    focus: () => renderFocusBoardV2(),
    realtime: () =>
      renderRealtimeBoard(lists.filter((list) => list.group === "overall-realtime")),
    category: () => renderCategoryBoard(lists.filter((list) => list.group === "category")),
    daily: () =>
      renderOverallPeriodBoard(byPeriod("daily"), {
        id: "daily-rankings",
        label: "Daily",
        title: "전체 서점 일간 순위",
        description: "서점 3곳의 일간 베스트를 100위까지 나란히 봅니다."
      }),
    weekly: () =>
      renderOverallPeriodBoard(byPeriod("weekly"), {
        id: "weekly-rankings",
        label: "Weekly",
        title: "전체 서점 주간 순위",
        description: "서점 3곳의 주간 베스트를 100위까지 나란히 봅니다."
      }),
    // 월간은 교보만 내준다. 예스24·알라딘에는 월간 집계가 없어서 한 칸짜리
    // 화면이 되는데, 주간 밑에 딸려 있을 때보다 이쪽이 찾기 쉽다.
    monthly: () =>
      renderOverallPeriodBoard(byPeriod("monthly"), {
        id: "monthly-rankings",
        label: "Monthly",
        title: "월간 베스트",
        description: "월간 베스트는 교보문고만 제공합니다. 100위까지 봅니다."
      })
  };

  return `
    <div class="dashboard-stack">
      ${(views[state.activeView] || views.focus)()}
    </div>
  `;
}

function updateSummary() {
  if (!state.dashboard) {
    elements.summaryText.textContent = "데이터를 준비하고 있습니다.";
    return;
  }

  const visibleLists = flattenLists(getVisibleSections(state.dashboard.sections));
  const totalBooks = visibleLists.reduce((sum, list) => sum + list.itemCount, 0);
  const viewLabel = VIEW_LABELS[state.activeView] || "";
  const searchSuffix = state.search
    ? ` 현재 검색어: "${elements.searchInput.value.trim()}"`
    : "";

  elements.summaryText.textContent =
    `${viewLabel} 화면입니다. 수집된 도서는 모두 ${totalBooks}권입니다.${searchSuffix}`;
}

function syncViewNav() {
  elements.viewNav?.querySelectorAll("[data-view]").forEach((button) => {
    if (button.dataset.view === state.activeView) {
      button.setAttribute("aria-current", "true");
    } else {
      button.removeAttribute("aria-current");
    }
  });
}

// 시각만 짧게. 날짜가 오늘이 아니면 날짜까지 붙인다 — 일간·주간은 어제 것을 보고
// 있을 수 있어서, "09:09"만 적으면 오늘 아침으로 읽힌다.
function formatClock(value) {
  if (!value) {
    return "";
  }

  const at = new Date(value);

  if (Number.isNaN(at.getTime())) {
    return "";
  }

  const sameDay = at.toDateString() === new Date().toDateString();

  return new Intl.DateTimeFormat("ko-KR", {
    ...(sameDay ? {} : { month: "numeric", day: "numeric" }),
    hour: "2-digit",
    minute: "2-digit"
  }).format(at);
}

function latestMoment(...values) {
  let best = "";
  let bestAt = -Infinity;

  for (const value of values) {
    const at = value ? Date.parse(value) : NaN;

    if (Number.isFinite(at) && at > bestAt) {
      bestAt = at;
      best = value;
    }
  }

  return best;
}

// 위 큰 숫자 밑에 "순위가 마지막으로 바뀐 때"를 적는다.
//
// 두 값은 다르고, 다른 것이 정상이다. 서점을 5분마다 확인해도 서점이 순위를
// 안 바꾸면 바꿀 것이 없다. 그때 이 줄이 한 시간 전을 가리키는 것은 수집이
// 멈춘 것이 아니라 서점이 조용했다는 뜻이다.
function renderRankChanged() {
  const el = elements.lastChecked;

  if (!el) {
    return;
  }

  const changed = state.dashboard && state.dashboard.generatedAt;
  const at = changed ? Date.parse(changed) : NaN;

  if (!Number.isFinite(at)) {
    el.textContent = "서점별 수집 시점은 아래 표에 있습니다";
    return;
  }

  el.textContent = `순위 변동 ${formatClock(changed)} · 서점별 시점은 아래 표에 있습니다`;
}

// 상단에 우리 갱신 주기만 적혀 있으면 그 숫자가 순위의 기준인지 우리가 긁은 시각인지
// 구분되지 않는다. 서점이 밝힌 기준 시점을 먼저 보여 주고, 우리 수집 시각은 그 뒤에
// 부차적으로 적는다 — 사용자가 알고 싶은 것은 "이 순위가 언제 것이냐"다.
function renderStoreStatus() {
  const stores = (state.dashboard && state.dashboard.storeStatus) || [];

  if (!elements.collectStatus) {
    return;
  }

  if (!stores.length) {
    elements.collectStatus.innerHTML = "";
    return;
  }

  const cards = stores
    .map((store) => {
      const rows = store.groups
        .map((group) => {
          const basis = group.sourceStamp
            ? `<strong class="cs-basis">${escapeHtml(group.sourceStamp)}</strong>`
            : `<strong class="cs-basis cs-basis-unknown">서점 미표기</strong>`;
          const cadence = group.cadence
            ? `<span class="cs-cadence">${escapeHtml(group.cadence)}</span>`
            : "";
          // 이 칸에서 사람이 기대하는 것은 "마지막으로 가져온 시각"이다. 값이 바뀐
          // 시각을 여기 적었더니, 교보 주간처럼 한 주 내내 같은 목록은 "9월 10일"이
          // 찍혀서 엿새째 수집이 죽은 것처럼 보였다 — 실제로는 매 주기 가져와
          // 서점과 똑같은 값을 받고 있었다.
          //
          // 그래서 가져온 시각을 앞에 놓고, 값이 바뀐 시각은 다를 때만 아래에
          // 덧붙인다. 두 값이 다르다는 것은 "그 뒤로 서점이 안 바꿨다"는 뜻이지
          // 수집이 멈췄다는 뜻이 아니다.
          const collected = formatClock(group.checkedAt) || formatClock(group.collectedAt);
          const changedAt = formatClock(group.collectedAt);
          const changed = changedAt && changedAt !== collected ? changedAt : "";
          const flag = group.error
            ? '<span class="cs-flag cs-flag-error">수집 실패</span>'
            : group.stale
              ? '<span class="cs-flag cs-flag-stale">이전 값</span>'
              : "";

          return `
            <tr>
              <th scope="row">${escapeHtml(group.label)}${flag}</th>
              <td class="cs-basis-cell">${basis}${cadence}</td>
              <td class="cs-collected">
                <span>${escapeHtml(collected || "-")}</span>
                ${changed ? `<span class="cs-next">값 갱신 ${escapeHtml(changed)}</span>` : ""}
              </td>
              <td class="cs-lag">${renderCollectLag(group)}</td>
            </tr>
          `;
        })
        .join("");

      return `
        <article class="cs-card" style="--store-accent:${escapeHtml(store.accent || "#111111")}">
          <h2 class="cs-store">${escapeHtml(store.storeName)}</h2>
          <table class="cs-table">
            <thead>
              <tr>
                <th scope="col">구분</th>
                <th scope="col">서점이 밝힌 순위 기준</th>
                <th scope="col">우리 수집</th>
                <th scope="col">지연</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </article>
      `;
    })
    .join("");

  // 표 3장은 데스크톱에선 한눈에 들어오지만 모바일에선 첫 화면을 통째로 먹는다.
  // 좁은 화면에서는 접어 두고, 넓은 화면에서는 펼친 채로 둔다.
  // 사용자가 직접 여닫으면 그 선택을 갱신 후에도 유지한다.
  const open = state.collectStatusOpen === null ? !isNarrowScreen() : state.collectStatusOpen;

  elements.collectStatus.innerHTML = `
    <details class="cs-box"${open ? " open" : ""}>
      <summary class="cs-summary">
        <span class="cs-summary-title">데이터 수집 시점</span>
        <span class="cs-summary-hint">서점 3곳 기준 보기</span>
      </summary>
      ${renderSwipeSwitcher(stores, "수집 시점 서점 넘겨 보기")}
      <div class="cs-grid">${cards}</div>
    </details>
  `;

  const box = elements.collectStatus.querySelector(".cs-box");

  if (box) {
    box.addEventListener("toggle", () => {
      state.collectStatusOpen = box.open;
      // 접혀 있는 동안에는 폭이 0이라 어느 칸을 보고 있는지 잴 수 없다.
      // 펼치는 순간 다시 맞춘다.
      wireSwipeTracks(elements.collectStatus);
    });
  }

  wireSwipeTracks(elements.collectStatus);
}

function renderDashboard() {
  if (!state.dashboard) {
    elements.dashboard.innerHTML = '<div class="panel-empty">데이터를 불러오고 있습니다.</div>';
    return;
  }

  // 그릴 때마다 지금 보고 있는 화면을 적어 둔다. 상태가 바뀌는 길이 여럿이라
  // (탭·서점·분야·기간·검색) 각각에 적어 두면 하나를 빠뜨리기 쉬운데, 어느 길로
  // 바뀌든 결국 여기를 지난다.
  saveViewState();

  const visibleSections = getVisibleSections(state.dashboard.sections);

  // 맨 위 큰 숫자는 "마지막으로 서점을 확인한 시각"이다.
  //
  // 예전에는 순위표를 마지막으로 다시 만든 시각을 적었다. 그건 서점이 순위를
  // 바꿨을 때만 움직이므로, 조용한 40분이 지나면 40분째 아무것도 안 한 것처럼
  // 보인다. 오늘 이 숫자 하나 때문에 수집이 멈췄다고 여러 번 읽혔다.
  // 순위가 언제 바뀌었는지는 바로 아래 줄에 적는다.
  // 둘 중 더 최근 것을 쓴다. 확인 기록은 순위표를 다시 만들기 *전에* 남기므로,
  // 순위가 바뀐 회차에는 순위표 쪽이 몇 초 늦다. 그대로 두면 큰 숫자가 아래
  // 줄보다 이른 시각을 가리켜 거꾸로 보인다.
  elements.generatedAt.textContent = formatDateTime(
    latestMoment(state.dashboard.lastCheckedAt, state.dashboard.generatedAt)
  );
  renderRankChanged();
  renderStoreStatus();
  renderStoreFilters(state.dashboard.sections);
  elements.dashboard.innerHTML = renderDashboardSections(visibleSections);
  wireSwipeTracks();
  updateSummary();
}

// 넘기는 것 자체는 브라우저가 한다(styles.css의 scroll-snap). 여기서는 지금 어느
// 서점을 보고 있는지 이름표에 표시만 맞춘다. 화면을 다시 그리면 요소가 통째로
// 바뀌므로 그릴 때마다 다시 건다.
function wireSwipeTracks(root = elements.dashboard) {
  if (!root) {
    return;
  }

  root
    .querySelectorAll(".realtime-grid, .standard-grid, .focus-grid, .cs-grid")
    .forEach((track) => {
      const switcher = findSwipeSwitcher(track);
      // 상상스퀘어는 칸이 스무 개가 넘어 이름표를 달 수 없다. 대신 몇 번째를
      // 보고 있는지 머리글의 "N종 추적" 자리에 적는다.
      const counter = track.classList.contains("focus-grid")
        ? track.parentElement && track.parentElement.querySelector(".section-count")
        : null;

      if (!switcher && !counter) {
        return;
      }

      const idleLabel = counter ? counter.textContent.trim() : "";

      const sync = (moved) => {
        // 가로로 못 넘기는 화면(데스크톱)에서는 손댈 것이 없다.
        if (track.scrollWidth <= track.clientWidth + 1) {
          if (counter) {
            counter.textContent = idleLabel;
          }
          return;
        }

        const index = nearestPanelIndex(track);

        // 넘기기 전에는 머리글이 제 할 말을 하게 둔다("28종 추적", "검색 결과 3종").
        // 몇 번째인지는 실제로 넘기기 시작한 다음부터 쓸모가 있다.
        if (counter && !moved) {
          counter.textContent = idleLabel;
        }

        if (switcher) {
          switcher.querySelectorAll("[data-swipe-index]").forEach((button, i) => {
            const active = i === index;
            button.classList.toggle("active", active);
            button.setAttribute("aria-pressed", active ? "true" : "false");
          });
        }

        if (counter && moved) {
          counter.textContent = `${index + 1} / ${track.children.length}`;
        }
      };

      // 접었다 펼 때 같은 요소에 다시 걸릴 수 있다. 스크롤 감시는 한 번만 건다.
      if (track.dataset.swipeWired !== "1") {
        track.dataset.swipeWired = "1";

        // 스크롤은 손가락 하나에 수십 번 뜬다. 멈춘 뒤에 한 번만 맞춘다.
        let timer = null;
        track.addEventListener(
          "scroll",
          () => {
            window.clearTimeout(timer);
            timer = window.setTimeout(() => sync(true), 90);
          },
          { passive: true }
        );
      }

      sync(false);
    });
}

// 서점 이름표를 누르면 그 자리로 미끄러진다. 다시 그리지 않으므로 보고 있던
// 순위 구간(21~40위 같은)이 그대로 남는다. 수집 시점 표는 #dashboard 바깥에
// 있어서, 같은 처리를 두 곳에 걸어 준다.
function handleSwipeButtonClick(event) {
  const button = event.target.closest("[data-swipe-index]");

  if (!button) {
    return false;
  }

  const switcher = button.closest(".swipe-switcher");
  const track = switcher && switcher.nextElementSibling;
  const panel = track && track.children[Number(button.dataset.swipeIndex)];

  if (panel) {
    track.scrollTo({ left: panel.offsetLeft, behavior: "smooth" });
  }

  return true;
}

function nearestPanelIndex(track) {
  const panels = [...track.children];

  return panels.reduce(
    (best, panel, i) =>
      Math.abs(panel.offsetLeft - track.scrollLeft) <
      Math.abs(panels[best].offsetLeft - track.scrollLeft)
        ? i
        : best,
    0
  );
}

function findSwipeSwitcher(track) {
  let node = track.previousElementSibling;

  while (node) {
    if (node.classList && node.classList.contains("swipe-switcher")) {
      return node;
    }
    // 월간 구역처럼 사이에 소제목이 끼는 경우가 있다. 이름표를 지나 다른 목록에
    // 닿으면 그 위는 남의 것이므로 멈춘다.
    if (node.classList && (node.classList.contains("standard-grid") || node.classList.contains("realtime-grid"))) {
      return null;
    }
    node = node.previousElementSibling;
  }

  return null;
}

function setLoading(loading) {
  state.loading = loading;
  elements.dashboard.setAttribute("aria-busy", loading ? "true" : "false");

  if (loading) {
    elements.summaryText.textContent = "데이터를 새로 수집하는 중입니다.";
    clearBadgeResetTimer();
    setAutoRefreshBadge(
      state.hasLoadedOnce ? "자동 갱신 · 업데이트 중" : "데이터를 불러오는 중",
      "loading"
    );
  }
}

async function loadDashboard(refresh = "") {
  const query = refresh ? `?refresh=${encodeURIComponent(refresh)}` : "";

  try {
    setLoading(true);
    const response = await fetch(`/api/dashboard${query}`);

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const payload = await response.json();

    // 화면을 켜둔 채 프런트엔드 파일이 바뀌면 예전 코드로 새 데이터를 그리게 되므로,
    // 버전이 달라진 순간 한 번 새로고침한다.
    if (
      state.assetVersion &&
      payload.assetVersion &&
      payload.assetVersion !== state.assetVersion
    ) {
      window.location.reload();
      return;
    }

    state.assetVersion = payload.assetVersion || "";
    state.dashboard = payload;
    renderDashboard();
    if (state.hasLoadedOnce) {
      showUpdatedBadge();
    } else {
      state.hasLoadedOnce = true;
      showIdleBadge();
    }
  } catch (error) {
    // 한 번 실패했다고 화면을 비우지 않는다. 그 순간 보이던 값은 방금까지 맞던
    // 값이고 다음 시도에서 대개 돌아온다. 지우면 잠깐의 통신 오류에 멀쩡한
    // 순위표가 통째로 사라진다.
    if (state.hasLoadedOnce) {
      setAutoRefreshBadge("자동 갱신 · 다시 시도합니다", "error");
    } else {
      elements.dashboard.innerHTML =
        `<div class="panel-empty">대시보드를 불러오지 못했습니다.<br>${escapeHtml(error.message)}</div>`;
      elements.generatedAt.textContent = "불러오기 실패";
      elements.summaryText.textContent = "서버 응답을 확인해 주세요.";
      setAutoRefreshBadge("자동 갱신 상태를 확인해 주세요", "error");
    }
  } finally {
    setLoading(false);
    // 다음 갱신 예약은 성공했을 때만 걸고 있었다. 그래서 한 번이라도 실패하면
    // 타이머가 영영 다시 걸리지 않아, 서버는 계속 모으는데 열어 둔 화면만
    // 멈췄다 — 탭을 다른 데 갔다 돌아오기 전에는 복구되지 않았다.
    //
    // 수집기에서 배운 것과 같은 규칙이다: 되풀이돼야 하는 일은 한 번 실패로
    // 끝나면 안 된다. 성공하든 실패하든 다음을 예약한다.
    scheduleDashboardRefresh();
  }
}

// 화면을 열어 둔 동안에도 값이 따라가야 한다. 예전에는 목록의 nextRefreshAt
// (수집 시각 + 캐시 수명)에서 가장 이른 것을 기다렸는데, 실시간 캐시 수명이
// 60분이라 화면은 한 시간에 한 번만 다시 받았다. 수집은 5분마다 하고 있었으니
// 화면 숫자가 최대 한 시간 뒤처졌고, 그 숫자를 누르면 서점은 그동안 바뀐 지금
// 순위를 보여 줬다 — "클릭하면 다르게 나온다"의 원인이 이것이다.
//
// 그래서 캐시 수명이 아니라 실제 수집 주기를 따른다.
function scheduleDashboardRefresh() {
  if (state.refreshTimer) {
    clearTimeout(state.refreshTimer);
    state.refreshTimer = null;
  }

  // 첫 요청부터 실패해 데이터가 아예 없을 때도 예약한다. 예전에는 여기서
  // 돌아서서, 실패 화면이 스스로 되돌아올 길이 없었다.
  const delay = state.dashboard ? Math.max(collectIntervalMs(), 60_000) : 30_000;

  state.refreshTimer = window.setTimeout(() => {
    // 가려진 탭은 묻지 않는다. 확인 주기가 1분이 된 뒤로는 종일 열어만 둔 탭 하나가 하루
    // 1,440번 서버를 깨운다. 탭으로 돌아오면 그 순간 바로 묻는다(watchTabReturn).
    if (state.dashboard && document.visibilityState === "hidden") {
      scheduleDashboardRefresh();
      return;
    }

    // 저장된 순위표를 읽기만 한다. 예전에는 여기서 서점까지 확인시켰는데
    // (refresh=quick), 그러면 열어 둔 탭 하나하나가 5분마다 서버에게 서점을
    // 돌게 해서 수집기를 하나 더 돌리는 셈이었다 — Vercel CPU 한도를 넘긴 원인
    // 중 하나다. 수집은 이제 5분마다 따로 돌므로 읽기만 해도 늦지 않는다.
    refreshIfChanged();
  }, delay);
}

// 순위표가 바뀌었을 때만 전체를 받는다.
//
// 순위표(약 800KB)는 순위가 바뀔 때만 다시 만들어지는데, 열어 둔 탭은 5분마다
// 확인한다. 그때마다 통째로 받으면 대부분 같은 800KB 를 또 받는 것이고, Vercel
// 무료 플랜의 전송량 한도(월 10GB)를 탭 몇 개가 다 쓸 수 있다. 그래서 먼저
// "언제 만든 순위표인가"만 묻고(약 200바이트), 달라졌을 때만 전체를 받는다.
// 위쪽 "마지막 확인" 시각은 순위가 안 바뀌어도 5분마다 움직여야 하므로 그것만 고친다.
async function refreshIfChanged() {
  let needFull = !state.dashboard;

  // 분야 목록은 순위표와 따로 바뀐다. 순위표가 그대로여도 보고 있는 분야는 다시 받는다.
  refreshShownGroup();

  if (!needFull) {
    try {
      const response = await fetch("/api/dashboard/meta");

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const meta = await response.json();

      // 화면 파일이 바뀌었으면 loadDashboard 와 같은 이유로 한 번 새로고침한다.
      if (meta.assetVersion && state.assetVersion && meta.assetVersion !== state.assetVersion) {
        window.location.reload();
        return;
      }

      if (meta.generatedAt !== state.dashboard.generatedAt) {
        needFull = true;
      } else if (meta.lastCheckedAt) {
        state.dashboard.lastCheckedAt = meta.lastCheckedAt;
        elements.generatedAt.textContent = formatDateTime(
          latestMoment(state.dashboard.lastCheckedAt, state.dashboard.generatedAt)
        );
      }
    } catch (error) {
      // 작은 확인이 실패하면 전체를 받아 본다. 실패 표시와 재시도는 loadDashboard 가 맡는다.
      needFull = true;
    }
  }

  if (needFull) {
    // loadDashboard 는 성공하든 실패하든 다음 확인을 스스로 예약한다.
    await loadDashboard();
    return;
  }

  scheduleDashboardRefresh();
}

function collectIntervalMs() {
  const intervals = (state.dashboard && state.dashboard.collectIntervals) || {};

  return (Number(intervals.realtimeMinutes) || 5) * 60_000;
}

// 탭을 다른 데 두고 있으면 브라우저가 타이머를 늦추거나 멈춘다. 돌아왔을 때
// 화면이 묵었으면 기다리지 않고 바로 받는다 — 열어 둔 채 한참 뒤에 순위를
// 누르는 경우가 실제로 어긋남을 만들던 자리다.
function watchTabReturn() {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible" || !state.dashboard) {
      return;
    }

    // 돌아왔을 때가 "지금 값을 보겠다"는 순간이므로 저장된 최신값을 다시 확인한다.
    const age = Date.now() - Date.parse(state.dashboard.lastCheckedAt || "");

    if (!Number.isFinite(age) || age >= collectIntervalMs()) {
      refreshIfChanged();
    } else if (groupRefreshOwed) {
      // 가려져 있는 동안 미뤄 둔 분야 목록을 지금 받는다.
      refreshShownGroup();
    }
  });
}

function bindEvents() {
  elements.viewNav?.addEventListener("click", (event) => {
    const button = event.target.closest("[data-view]");
    if (!button || button.dataset.view === state.activeView) {
      return;
    }

    state.activeView = button.dataset.view;
    syncViewNav();
    renderDashboard();
    // 화면을 갈아끼우는 것이므로 스크롤은 애니메이션 없이 맨 위로 돌려놓는다.
    window.scrollTo({ top: 0, behavior: "instant" });
  });

  elements.searchInput.addEventListener("input", () => {
    state.search = elements.searchInput.value.trim().toLowerCase();
    renderDashboard();
  });

  elements.collectStatus?.addEventListener("click", (event) => {
    if (handleSwipeButtonClick(event)) {
      // 이름표는 <summary> 밖이지만, 눌렀을 때 표가 접히지 않게 막아 둔다.
      event.preventDefault();
    }
  });

  elements.storeFilters.addEventListener("click", (event) => {
    const target = event.target.closest("[data-store-filter]");
    if (!target) {
      return;
    }

    state.selectedStore = target.dataset.storeFilter;
    renderDashboard();
  });

  elements.dashboard.addEventListener("click", (event) => {
    const rankPageButton = event.target.closest("[data-rank-page]");
    if (rankPageButton) {
      state.rankPages[rankPageButton.dataset.listId] = Number(
        rankPageButton.dataset.rankPage
      );
      renderDashboard();
      return;
    }

    if (handleSwipeButtonClick(event)) {
      return;
    }

    const watchedButton = event.target.closest("[data-watched-filter]");
    if (watchedButton) {
      state.onlyWatched = !state.onlyWatched;
      // 쪽 번호는 걸러내기 전 기준이라 그대로 두면 빈 쪽이 열린다.
      state.rankPages = {};
      renderDashboard();
      return;
    }

    const categoryPeriodButton = event.target.closest("[data-category-period]");
    if (categoryPeriodButton) {
      state.categoryPeriod = categoryPeriodButton.dataset.categoryPeriod;
      renderDashboard();
      return;
    }

    // 분야는 서점별 목록이 아니라 서점을 가로지르는 묶음으로 고른다.
    const categoryGroupButton = event.target.closest("[data-category-group]");
    if (categoryGroupButton) {
      state.categoryGroup = categoryGroupButton.dataset.categoryGroup;
      renderDashboard();
      return;
    }
  });
}

// 새로고침해도 보던 화면 그대로 돌아오게 한다.
//
// 어느 탭을 보고 있었는지는 메모리에만 있어서, 새로고침하면 늘 첫 화면(상상스퀘어)
// 으로 떨어졌다. 주소의 #에 적어 두는 방법은 못 쓴다 — 이 화면은 #을 지우기
// 때문이다(아래 removeAddressHash). 그래서 브라우저 탭 저장소에 적는다.
//
// sessionStorage 를 쓰는 이유: 새로고침과 이 화면이 스스로 하는 재시작(배포가
// 생기면 window.location.reload 를 부른다)에는 남아 있고, 브라우저를 껐다 켜고
// 새로 들어올 때는 첫 화면부터 시작한다. 지난주에 보던 분야가 튀어나오면
// 그게 더 당황스럽다.
const VIEW_STATE_KEY = "book-radar-view";

function saveViewState() {
  try {
    window.sessionStorage.setItem(
      VIEW_STATE_KEY,
      JSON.stringify({
        activeView: state.activeView,
        selectedStore: state.selectedStore,
        categoryPeriod: state.categoryPeriod,
        categoryGroup: state.categoryGroup,
        search: state.search,
        onlyWatched: state.onlyWatched,
        // 아직 못 되돌린 위치가 있으면 그 값을 지킨다. 되돌리기 전에 그림이
        // 한 번 돌면 그때의 scrollY(0)로 덮여서, 새로고침을 두 번 하면 위치를
        // 잃는다.
        scrollY: pendingScrollY > 0 ? pendingScrollY : Math.round(window.scrollY)
      })
    );
  } catch (error) {
    // 저장소를 막아 둔 브라우저도 있다. 기억 못 하는 것뿐이니 넘어간다.
  }
}

function restoreViewState() {
  let saved = null;

  try {
    saved = JSON.parse(window.sessionStorage.getItem(VIEW_STATE_KEY) || "null");
  } catch (error) {
    saved = null;
  }

  if (!saved || typeof saved !== "object") {
    return;
  }

  // 저장된 값이라고 그대로 믿지 않는다. 예전 버전이 적어 둔 탭 이름이 지금은
  // 없을 수 있고, 그러면 빈 화면이 된다.
  if (VIEW_LABELS[saved.activeView]) {
    state.activeView = saved.activeView;
  }

  if (typeof saved.selectedStore === "string") {
    state.selectedStore = saved.selectedStore;
  }

  // 기간 이름을 손으로 적어 두면 하나를 빠뜨린다 — 실제로 "실시간"을 빠뜨려서,
  // 실시간을 보다 새로고침하면 주간으로 떨어졌다. 목록에서 직접 확인한다.
  if (CATEGORY_PERIODS.some((period) => period.key === saved.categoryPeriod)) {
    state.categoryPeriod = saved.categoryPeriod;
  }

  if (typeof saved.categoryGroup === "string") {
    state.categoryGroup = saved.categoryGroup;
  }

  state.onlyWatched = saved.onlyWatched === true;

  if (typeof saved.search === "string" && saved.search) {
    state.search = saved.search;

    if (elements.searchInput) {
      elements.searchInput.value = saved.search;
    }
  }

  pendingScrollY = Number(saved.scrollY) || 0;
}

// 그리기 전에는 문서가 짧아서 스크롤이 안 먹는다. 첫 그림이 끝난 뒤 한 번만
// 되돌리고, 그 뒤 자동 갱신으로 다시 그릴 때는 건드리지 않는다.
let pendingScrollY = 0;

function restoreScrollOnce() {
  if (pendingScrollY <= 0) {
    return;
  }

  const target = pendingScrollY;

  // 문서가 아직 그만큼 길지 않으면 내려갈 수가 없다. 첫 그림은 HTML에 실려 온
  // 첫 화면 분량뿐이라, 분야별처럼 전체 데이터가 있어야 그려지는 화면에서는
  // 여기서 내려 봐야 중간에 걸린다 — 실측에서 438 로 저장해 두고 77 에 멈췄다.
  // 그럴 때는 값을 지우지 말고 다음 그림까지 들고 간다.
  const reachable = document.documentElement.scrollHeight - window.innerHeight;

  if (reachable < target - 4) {
    return;
  }

  pendingScrollY = 0;

  window.requestAnimationFrame(() => {
    window.scrollTo({ top: target, behavior: "instant" });
  });
}

function removeAddressHash() {
  if (!window.location.hash) {
    return;
  }

  window.history.replaceState(
    null,
    document.title,
    `${window.location.pathname}${window.location.search}`
  );
}

removeAddressHash();
window.addEventListener("hashchange", removeAddressHash);
watchTabReturn();
bindEvents();
showIdleBadge();
// 서버가 첫 화면 데이터를 HTML에 실어 보낸다(window.__BOOTSTRAP__).
// 있으면 그걸로 곧바로 그리고, 나머지 탭에 필요한 전체 데이터는 뒤에서 받는다.
// 없으면(저장이 아직 없거나 실패) 예전처럼 API부터 기다린다.
function start() {
  // 그리기 전에 되살린다. 그린 다음에 되살리면 첫 화면이 한 번 깜빡이고
  // 보던 화면으로 바뀐다.
  restoreViewState();
  syncViewNav();

  const bootstrap = window.__BOOTSTRAP__;

  if (bootstrap && Array.isArray(bootstrap.focusBooks)) {
    state.dashboard = bootstrap;
    // assetVersion 은 설정하지 않는다. 그 검사는 화면을 오래 켜 둔 채 배포가
    // 일어났을 때를 위한 것인데, 여기서 채워 두면 첫 응답이 조금만 달라도
    // (스냅샷과 부트스트랩이 다른 수집에서 왔을 때) 새로고침 루프가 된다.
    // 실제로 그렇게 됐다 — 한 번 여는 동안 페이지가 6번 다시 떴다.
    state.hasLoadedOnce = true;
    renderDashboard();
    restoreScrollOnce();
    showIdleBadge();
  }

  // 저장된 순위표 전체를 받는다. 열릴 때 서점까지 확인시키던 두 번째 요청
  // (refresh=quick)은 뺐다 — 화면은 이제 서점에 가지 않는다(scheduleDashboardRefresh 참고).
  // loadDashboard 는 실패해도 예외를 던지지 않는다.
  loadDashboard().then(() => {
    // 부트스트랩이 없어 여기서 처음 그린 경우에도 되돌려 준다.
    restoreScrollOnce();
  });
}

start();
