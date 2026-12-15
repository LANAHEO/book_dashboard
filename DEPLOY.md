# 배포

Book Radar는 두 부분으로 나뉘어 따로 배포된다.

| 무엇 | 어디서 | 어떻게 올라가나 |
|---|---|---|
| 화면(대시보드) | Vercel | `main`에 push |
| **순위 수집기** | **상상스퀘어 EKS** (`ssq-eks`, 네임스페이스 `external`) | **`deploy/collector` 브랜치에 push** |

화면 쪽 절차·환경변수·겪은 고장은 [DEPLOY-VERCEL.md](DEPLOY-VERCEL.md),
수집기 쪽 상세(AWS 준비, 권한, 파드 구성)는 [deploy/collector/README.md](deploy/collector/README.md)가 들고 있다.
이 문서는 그 앞에서 알아 둘 것만 적는다.

라이브: <https://book-dashboard-gilt.vercel.app/>

## 화면은 어떻게 올라가는가

`main`에 푸시하면 Vercel이 자동 배포한다. 손으로 올릴 때는

```bash
vercel --prod
```

빌드 단계가 없고 설치할 의존성도 없다. 그래서 Vercel 프로젝트의 Framework
Preset은 **Other**이고 빌드 관련 칸은 모두 비워 둔다 — 여기에 무언가 적으면
없는 빌드를 기다리다 실패한다.

## 수집기는 상상스퀘어 EKS에서 돈다 (2026-11 변경)

**바뀐 것:** 순위 수집은 더 이상 Vercel·GitHub Actions에서 하지 않는다. 상상스퀘어 EKS
클러스터의 파드 하나(`external/book-collector`)가 1분마다 교보·예스24·알라딘을 모아
Supabase에 남긴다. 화면(Vercel)은 Supabase에 저장된 값을 읽기만 한다.

옮긴 이유는 두 가지다.

- Vercel 무료 CPU 한도를 수집이 다 써서 2026-11-06에 배포가 통째로 멈췄다.
- 알라딘은 해외 접속을 막아 GitHub Actions(미국)에서는 받을 수 없다. EKS는 서울이라 세 서점을 한 곳에서 받는다.

### 수집기 배포: `deploy/collector` 브랜치

`main`에 올린다고 수집기가 바뀌지 않는다. **배포할 커밋을 `deploy/collector` 브랜치로 옮겨야 나간다.**

```bash
git push origin main:deploy/collector      # main 의 지금 커밋을 수집기로 배포
```

그러면 `.github/workflows/deploy-collector.yml`이 이미지를 굽고 EKS의 파드를 갈아 끼운다
(Actions 탭 "수집기 EKS 배포"). AWS 키는 GitHub에 없다 — OIDC로 이 리포의 `deploy/collector`
브랜치만 배포 권한을 잠깐 빌리고, Supabase 키는 AWS SSM(`/book-collector/prod/env`)에서 가져온다.

수집 코드를 고쳤다면(`server.js`의 서점 파서, `scripts/collector.js`) 화면과 수집기가 같은
`server.js`를 쓰므로 `main`(화면)과 `deploy/collector`(수집기)에 둘 다 올린다.

### 수집이 이상하면: IT팀에 문의

화면의 순위가 오래 안 바뀌거나, 수집 시각이 멈춰 있거나, 특정 서점만 비어 있으면
**IT팀에 문의한다.** 클러스터와 로그는 IT팀이 관리한다. 문의할 때 아래를 같이 전하면 빠르다.

- 언제부터 이상했는지, 어느 서점·어느 목록인지
- 수집기 위치: 클러스터 `ssq-eks`, 네임스페이스 `external`, Deployment `book-collector`
- 로그: Grafana(`monitor.ssqworld.com`) → 데이터소스 **loki-prod** →
  `{namespace="external", container="collector"}`, 실패만 보려면 뒤에 `|= "✖ 실패"`

로그에는 회차마다 시작·끝, 서점별로 받은 목록 수, 실패한 목록과 이유가 한국 시간으로 찍힌다.
읽는 법은 [deploy/collector/README.md "돌고 있는지 보기"](deploy/collector/README.md#돌고-있는지-보기)에 있다.

### 슬랙 알림

오류가 생기면 슬랙으로 바로 알리고, 하루 한 번(기본 08:00) 아침 점검을 보낸다.

| 누가 | 무엇을 | 언제 |
|---|---|---|
| 수집기 (`scripts/notifier.js`) | 목록 수집 실패, 저장 실패, 회차 연속 실패, 알라딘 수집 실패, 화면 응답 없음, 순위 불일치, 서점보다 늦음(같은 책·같은 목록의 순위가 두 검사 연속 서점보다 늦음), 수집 지연, 장시간 보류 | 생긴 회차에 한 번, 풀리면 "복구됨" 한 번, 안 풀리면 3시간마다 |
| 수집기 | 아침 점검 — 지난 24시간 동안 수집이 끊긴 구간이 있었는지, 오류 알림 건수, 서점 원본 대조 결과, 서점이 일간·주간 순위를 새로 올린 때("서점 따라가기"), 6시간마다 전부 다시 받아 견줬을 때 그제야 찾은 변화 수("전수 대조"), 직전 순위를 유지한 구간(새벽 예스24), 못 받았다가 다시 받은 목록, 그리고 지금 상태 | 매일 08:00 (변수 `SLACK_REPORT_AT`으로 바꾼다. 예: `08:00,18:00`) |
| 수집기 | 버셀 지출 한도 도달 — 버셀이 사이트를 자동으로 멈춤(503 DEPLOYMENT_PAUSED). 다시 켜는 방법을 같이 적는다 | 수집기가 사이트를 부른 그 회차에 바로(1분 안), 다시 켜지면 "복구됨" |
| 수집기 | 수집이 20분 넘게 비었다가 다시 떴을 때, 얼마나 비었는지 | 다시 뜬 순간 |
| 감시 워크플로 (`watchdog.yml`, Actions 탭 "대시보드 감시") | 화면이 안 열림, 수집이 25분 넘게 멈춤 | GitHub 예약이 뜰 때마다 — 예약은 드물게 떠서 몇 시간 늦을 수 있다 |

목록 몇 개가 한 번 삐끗한 것은 알리지 않는다. 실패한 목록은 저절로 다시 받는다 — 전수 수집
안에서 실패했으면 그 수집이 끝난 자리에서 한 번, 그래도 안 되면 2분 뒤, 또 안 되면 5분 뒤,
그 뒤로는 20분 간격이다. 같은 목록이 5분 가까이 거듭 안 되면 알린다. 한 서점에서 한 번에 열 개 이상 실패하면
서점이 막았거나 내려간 것이라 바로 알린다. 기준은 전부 `scripts/notifier.js` 맨 위에 있다.

새벽에 매일 생기는 두 가지는 서점이 원래 그런 것이라 알리지 않는다(2026-12-15부터).

- **예스24 일간이 자정 무렵부터 새벽 5시 무렵까지 직전 날짜 순위에 머무는 것.** 예스24가 새
  날짜 순위를 다 올리기 전에는 1쪽(24위)만 내줘서, 화면은 직전 날짜의 100위까지를 "이전 값"으로
  보여 준다. 07:00이 지나도 그대로일 때만 "장시간 보류"로 알린다. 다른 목록은 세 시간이 기준이다.
- **예스24 작은 분야(여행·인물·전집 등)의 실시간 순위가 비는 것.** 판매가 적은 새벽에는 예스24
  화면에도 "조회되는 상품이 없습니다"만 나온다. 수집기는 이 답을 실패가 아니라 빈 목록으로 받고,
  화면에는 "지금 서점의 이 순위에 오른 책이 없습니다"가 나온다. 예전에는 이걸 수집 실패로 쳐서
  새벽마다 "예스24 목록 수집 실패"와 "복구됨"이 번갈아 갔다. 종합 실시간 TOP 100이 비어 오면
  여전히 실패로 친다.

수집은 1분마다 돈다(2026-12-03부터). 그래서 "연달아 실패"는 횟수가 아니라 시간으로 센다 —
회차 실패·알라딘 수집 실패·회차마다 받는 목록의 실패는 5분 가까이 이어져야 알린다. 서점이나
Vercel이 1~2분 삐끗한 것으로는 알림이 가지 않는다.

아침 점검의 제목은 셋 중 하나다. ✅ 정상, 🟡 지금은 정상이지만 그동안 확인할 일이 있었음
(수집이 14분 넘게 끊김, 오류 알림, 순위 불일치, 고정 목록이 4분의 1 넘게 줄어든 채 들어옴),
⚠️ 지금 열려 있는 오류가 있음. 08:00이 지나도 아침 점검이 오지 않으면 수집기가 꺼져 있다는
뜻이다 — 수집기가 세 시간 안에 다시 뜨면 그때 보낸다.

**켜는 법:** 슬랙에서 Incoming Webhook 주소를 만들어 GitHub 리포
**Settings → Secrets and variables → Actions**에 시크릿 `SLACK_WEBHOOK_URL`로 넣는다.
그 뒤 처음 뜨는 수집기가 "슬랙 알림이 연결됐습니다"를 보낸다(바로 보려면 Actions "순위 수집" →
Run workflow). 연결만 확인하려면 "대시보드 감시" → Run workflow에서 시험 칸을 켠다.
**이 리포는 공개라 주소를 코드·문서·이슈에 적으면 안 된다.** 시크릿을 지우면 알림만 꺼지고
수집은 그대로 돈다.

수집기를 EKS로 넘길 때는 같은 주소를 SSM(`/book-collector/prod/env`)에 `SLACK_WEBHOOK_URL`로,
화면 주소를 `BASE_URL`로 넣는다. dry-run 수집기는 주소가 있어도 보내지 않는다 — 실제 수집기와
나란히 도는 동안 같은 오류가 두 번 가지 않게 하려는 것이다. 감시 워크플로는 수집기가 어디서
돌든 화면에 남는 수집 기록만 보므로 그대로 둔다.

### 전환 상태

| 날짜 | 상태 |
|---|---|
| 2026-11-13 | EKS 수집기 배포. **dry-run**(서점은 실제로 받되 Supabase에는 안 씀)으로 기존 GitHub Actions 수집기와 나란히 돌며 확인 중 |
| (다음) | Actions 수집기(`collect.yml`) 끄고 EKS를 `COLLECT_DRY_RUN=0`으로 — 이때부터 EKS가 유일한 수집기 |
| (다음) | Vercel의 수집 경로(`/api/collect-rows`, `/api/collect`) 정리 |

순서를 지킨다. 두 곳이 동시에 쓰면 순위 이력이 두 번 쌓여 ▲▼ 비교가 엉킨다 — Actions를 먼저 끄고 EKS 쓰기를 켠다.

## 저장은 Supabase만 쓴다

`VERCEL` 환경변수가 있으면 파일 캐시를 건너뛴다. 함수의 파일 시스템은 읽기
전용이고 호출마다 날아가므로, `SUPABASE_URL`과 `SUPABASE_SERVICE_ROLE_KEY`가
없으면 수집한 순위가 남지 않는다.

값이 실제로 붙는지는 이렇게 확인한다.

```bash
node scripts/check-env.js --live
curl -s https://book-dashboard-gilt.vercel.app/api/health   # supabase: true 여야 한다
```

## 로컬 실행

### 화면

```powershell
npm start
```

또는 `start-dashboard.cmd`. <http://localhost:3000>에서 뜬다.

### 수집기 (개발·확인용)

서점 파서나 수집 로직을 고쳤으면 배포 전에 로컬에서 돌려 본다. Node 20 이상만 있으면 된다.

```bash
npm run collect:once   # 한 회차만 돌고 끝낸다 — 고친 뒤 확인은 이걸로
npm run collect:dry    # 1분마다 계속 돈다(Ctrl+C 로 끈다)
```

- **기본이 dry-run이다.** 서점은 실제로 받지만 Supabase에는 쓰지 않는다. `.env`에 Supabase 키가
  있으면 읽기만 한다. 로컬에서 실수로 운영 데이터를 덮어쓰지 않게 `.env`에 `COLLECT_DRY_RUN=0`을
  적어 두어도 무시한다.
- 로컬은 한국 IP라 알라딘도 받아진다.
- 받은 목록은 `.cache/rankings/*.json`에 남는다. 파서 결과는 여기서 본다.
- 출력은 EKS 로그와 같은 형식이다 — `✔ 회차 끝`, `서점 교보 86/86 …`, 실패하면 `✖ 실패 …` 줄.
- 한국 시간 03·09·15·21시대에 시작하면 전부 다시 받는 전수 수집(1~2분)이 된다. 그 외 회차는 실시간과 "서점 따라가기"다 — 일간·주간의 기준 목록이 바뀌었는지 보고, 바뀐 묶음의 분야 목록만 받는다(로그의 `따라감` 줄, [DEPLOY-VERCEL.md "서점 따라가기"](DEPLOY-VERCEL.md#서점-따라가기--일간주간월간도-5분마다-본다)).

배포될 이미지 그대로 돌려 보려면 [deploy/collector/README.md](deploy/collector/README.md#로컬에서-작업하기)의 `docker` 명령을 쓴다.

## 런타임 요구사항

- Node.js 20 이상
- 설치할 의존성 없음 (`npm install`은 빌드 단계를 만족시키려고 있을 뿐이다)
- `0.0.0.0`에 붙고 `PORT` 환경변수를 따른다
- 헬스체크 경로: `/api/health`

## 커스텀 도메인

Vercel 프로젝트 **Settings → Domains**에 도메인을 추가하고, Vercel이 알려 주는
대상으로 DNS 레코드를 가리킨다.

## 예전 플랫폼에서 남은 파일

Render에 올리던 `Dockerfile`·`render.yaml`과, 내 PC를 터널로 공개하던
`CLOUDFLARE_TUNNEL_SETUP.md`·`start-public-dashboard.cmd`는 2026-11-26에 지웠다.
아무것도 읽지 않던 파일들이다.

`.dockerignore`는 남겨 둔다. Render 시절에 만든 파일이지만 지금도 쓰인다 — EKS
수집기 이미지가 리포 루트를 컨텍스트로 빌드되므로
(`docker build -f deploy/collector/Dockerfile … .`), 이 파일이 `.git`·`.env`·
`.cache`를 빌드에 딸려 들어가지 않게 막는다. 지우면 안 된다.
