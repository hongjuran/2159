# 마스킹 도구 인수인계 (Handover)

주민등록번호 마스킹 웹 도구의 현재 상태, 핵심 설계 결정, 지금까지 겪은 문제와 해결 방법을 정리한 문서입니다.
사용법·구조 요약은 `README.md`, 이 문서는 "왜 이렇게 되어 있는지"와 "건드릴 때 조심할 점" 위주입니다.

---

## 1. 한눈에 보기

| 항목 | 내용 |
|---|---|
| 목적 | 파일을 첨부하고 실행하면 주민등록번호 뒷 6자리를 자동 마스킹 |
| 지원 형식 | TXT, CSV, TSV, LOG, JSON, MD, XLSX, XLS, PDF, PNG, JPG, BMP, WEBP (여러 파일 동시 처리) |
| 구조 | 서버 없는 순수 정적 사이트. 모든 처리는 브라우저 안에서만 수행 |
| 작업 브랜치 | `claude/resident-id-masking-web-evg5r6` (기본 브랜치 `branch-me`에는 아직 머지 안 됨) |
| 배포 | Cloudflare Workers(정적 에셋), push하면 자동 재배포 |
| 배포 주소 | `https://0718msyumin.chliysauce-ciy.workers.dev` |

**절대 원칙: 파일 내용이 브라우저 밖으로 나가면 안 된다.**
화면에 "파일 내용은 서버로 전송되지 않습니다"라고 명시하고 있으므로, 외부 API(클라우드 OCR 등)나 CDN을 붙이면 이 문구가 거짓이 됩니다.
모든 라이브러리·폰트·OCR 모델을 저장소에 직접 포함(vendoring)한 이유입니다.

---

## 2. 파일 구조

```
index.html                  화면 마크업 (메모보드, 토글, 결과 영역 컨테이너)
css/style.css               스타일 + Pretendard @font-face
js/app.js                   핵심 로직 전부 (파일 처리, 정규식, OCR 파이프라인, 결과 카드, ZIP)
js/digit-ocr/               손글씨 숫자 인식 (자체 제작)
  digit-ocr.js              이진화 + 연결요소 분할 + MLP 추론 (순수 JS)
  digit_model.bin           MNIST로 학습한 784-128-64-10 MLP 가중치 (~430KB, float32)
  digit_model_meta.json     가중치 shape, 테스트 정확도(97.5%)
js/tesseract/               Tesseract.js 5.1.1 (core: LSTM 전용 non-SIMD, lang: kor+eng fast)
js/pdf.min.js, pdf.worker   pdf.js 3.11.174 (PDF 렌더링/텍스트 레이어)
js/pdf-lib.min.js           pdf-lib 1.17.1 (마스킹된 페이지로 새 PDF 조립)
js/xlsx.full.min.js         SheetJS 0.18.5 (엑셀)
assets/fonts/               Pretendard Light/Medium/SemiBold/Bold woff2 (Regular 없음)
assets/favicon*             펭귄 파비콘
wrangler.toml               Cloudflare Workers 정적 에셋 배포 설정 (name = 0718msyumin)
.assetsignore               사이트 업로드 제외 목록 (아래 참고)
_headers                    캐시 정책 (벤더 라이브러리 1년, app.js/css 5분, html 0)
CLAUDE.md                   새 Claude Code 세션이 자동으로 읽는 파일 → 이 문서를 먼저 읽도록 안내
masking.md                  이 문서
```

**저장소 루트 전체가 사이트로 배포됩니다.** 사이트에 올리면 안 되는 파일은 `.assetsignore`에 넣어야 합니다.
현재 제외: `.git`, `.wrangler`, `.assetsignore`, `CLAUDE.md`, `masking.md`, `README.md`, `wrangler.toml`.
`_headers`는 Cloudflare가 캐시 규칙으로 읽어야 하므로 제외하지 않음 (민감 정보 없음).
제외해도 git 저장소에는 남아 있으므로 새 세션에서 참고하는 데 지장 없음.

---

## 3. 마스킹 규칙

- 정규식: `/(?<!\d)(\d{6})([ \t]{0,3}-?[ \t]{0,3})([1-8])\d{6}(?!\d)/g`
  - 생년월일 6자리 + 구분자(하이픈 앞뒤 공백 최대 3칸 허용, 구분자 없음도 허용) + 성별자리(1~8) + 6자리
  - 앞뒤 숫자 경계로 더 긴 숫자열 중간 매칭 방지
- **앞 6자리 + 구분자 + 성별자리는 남기고 뒷 6자리만 가림** (`findMatchRanges`가 마스킹 구간만 반환)
- 텍스트/엑셀: 별표(`******`) 또는 검정 블록(`██████`) 선택
- 이미지/PDF: 항상 검정 사각형 (`REDACTION_PADDING = 4px`)
- 결과 파일명: `원본명_마스킹.확장자`, 전체 다운로드는 `마스킹_결과.zip`

---

## 4. 파일 형식별 처리 흐름

### 텍스트 / 엑셀
정규식 치환. 엑셀은 모든 시트·셀 검사, 숫자 셀이라도 표시 문자열(`cell.w`)이 매칭되면 문자열 셀로 바꿔 저장.
엑셀 미리보기는 `sheet_to_html`이 `cell.h`를 쓰므로 `v/w/h` 세 개를 모두 갱신해야 함 (과거 버그).

### 디지털 PDF (텍스트 레이어 있음)
pdf.js `getTextContent()` 좌표로 박스 계산.
단, 글자가 있어도 페이지에 30만 픽셀 이상 이미지가 있으면(`pageHasScanSizedImage`) 스캔 페이지일 수 있으므로 OCR도 같이 돌려 결과를 합친다.
날짜 도장, 스캐너가 붙인 글자 층, PDF 합치기 프로그램이 넣은 머리글 때문에 스캔 페이지가 "글자 있음"으로 판정되는 경우가 있기 때문. QR·로고 정도 크기의 이미지는 OCR을 돌리지 않는다.

### 스캔 PDF / 이미지 (OCR)
`ocrRedactionBoxes()` 공통 헬퍼:
1. `computeOcrScale()`로 **약 2.2MP**가 되도록 확대/축소 (0.4x ~ 3x)
2. Tesseract(kor+eng, **PSM 3**)로 1차 인식 → `findRedactionBoxes()`
3. **확대가 필요했던 저해상도 페이지만** 최대 3x(~4.6MP)로 2차 인식, 겹치지 않는 결과만 추가
4. 손글씨 폴백(`findHandwrittenBoxes`)
5. PDF는 마스킹된 페이지를 PNG로 굽고 pdf-lib로 새 PDF 조립 → **원본 글자가 텍스트로 남지 않음**
6. 이미지는 박스를 원본 해상도 캔버스에 다시 그려 원본 크기 유지

`findRedactionBoxes()`: OCR이 번호를 여러 토큰으로 쪼개는 경우("721219", "-", "1328111")를 위해
3→2→1 단어 윈도우로 이어붙여 검사. **실제 매칭된 글자 범위와 겹치는 단어만** 박스로 사용(이웃 셀 이름까지 칠해지던 버그 방지).
정확 매칭 실패 시, 실제 숫자 9개 이상인 경우에만 닮은꼴 문자 보정(G→6, o/O→0, S→5, l/I/|→1 등)으로 재시도.

### 손글씨 숫자 (실험적)
Tesseract는 손글씨를 못 읽음. 대신:
- 인쇄된 "주민등록번호" 라벨(바이그램 2개 이상 일치)은 읽혔는데 옆에 유효 번호가 없으면 → 라벨 오른쪽 영역을
  `DigitOCR.recognizeDigitsInRegion()`에 넘김 (Otsu 이진화 → 연결요소 분할 → 28x28 정규화 → MLP 분류)
- 13자리 형식 + 평균 신뢰도 0.75 이상일 때만 채택
- 1차 PSM 3에서 라벨을 못 찾고 페이지 글자 수가 40자 이하(희소 페이지)면 PSM 6으로 한 번 더 시도
- 라벨 기준점은 "줄의 마지막 단어"가 아니라 "마지막 한글/콜론 단어" (OCR이 손글씨를 쓰레기 단어로 같은 줄에 붙이기 때문)
- 결과에 "손글씨로 추정되어 자동 인식" 안내 문구를 반드시 표시

---

## 5. 지금까지의 주요 버그와 교훈 (중요)

OCR은 해상도·레이아웃에 매우 민감합니다. **설정을 바꾸면 반드시 실제 스캔 문서 전체로 회귀 테스트**하세요.

| 증상 | 원인 | 해결 |
|---|---|---|
| 스캔 PDF에서 표 전체를 못 읽음 | 영어 모델만 사용 → 한글 위주 페이지의 레이아웃 분석이 표 영역을 통째로 누락 | kor+eng + PSM 3 명시 |
| `721219 - 1328111` 형태 누락 | 하이픈 앞뒤 공백 → 3토큰 분리 | 정규식 구분자 확장 + 3단어 윈도우 |
| 번호 전체가 가려짐 | 매칭 구간 전체를 박스로 사용 | 뒷 6자리 구간만 반환 |
| 이웃 셀 이름까지 가려짐 | 윈도우 전체 단어 박스를 합침 | 겹치는 단어만 박스 |
| 고해상도(300dpi) 페이지 전체 미인식 | 고정 2x 렌더 → 약 35MP 캔버스에서 Tesseract 실패 | 픽셀 예산 기반 가변 스케일(~2.2MP) |
| 저해상도(72dpi) 페이지 일부 줄 미인식 | 2.2MP에선 글자가 작아 오인식 | 저해상도만 3x 2차 패스 + 닮은꼴 보정 |
| 4.5MP 단일 패스로 통일 시도 | 고해상도 페이지가 10/10 → 0/10 | **단일 해상도로 통일하지 말 것** |
| 스캔 페이지 전체 또는 일부 줄 미인식(배포 후 재발 보고) | 스캔 이미지에 글자가 조금이라도 섞인 페이지는 텍스트 레이어만 보고 OCR을 건너뜀 | 큰 이미지가 있는 페이지는 텍스트 레이어 + OCR 병합. **"글자 있음 = 디지털 PDF"로 단정하지 말 것** |
| `hidden` 속성이 안 먹음 | `display:flex`가 `[hidden]`을 덮어씀 | `.xxx[hidden]{display:none}` 명시 |
| ZIP 내 한글 파일명 깨짐 | UTF-8 플래그 누락 | general purpose flag `0x0800` |
| 배포 시 `.git` 공개 | assets 디렉터리가 저장소 루트 | `.assetsignore` |

검증 기준 문서(실제 노무비 위임장 5페이지, 저해상도 2장 + 300dpi 3장): **56/56 마스킹**, 약 90초.
※ 실제 개인정보 문서는 저장소·작업 디렉터리에 보관하지 않음 (테스트 후 삭제 원칙).

---

## 6. 화면(UI) 구성과 사용자 요청으로 정해진 규칙

- 타이틀/탭: "마스킹 도구", 파비콘 펭귄, 폰트 Pretendard (Regular 미포함 → 기본 굵기는 Medium으로 표시됨)
- 첨부 영역: SVG 클립 아이콘, "여기로 파일 드래그 OR 파일 선택", 점선은 전부 1px
- 옵션: "텍스트 인코딩"(UTF-8/EUC-KR) · "텍스트/엑셀 마스킹 방법"(별표/검정 블록) 좌우 2열
- 결과: 파일별 토글 카드, 카드마다 "산출물 다운로드"(폴더 아이콘)
  - 파일 1개: 상단 요약 숨김(카드와 중복 방지), 전체 다운로드 버튼 숨김
  - 파일 2개 이상: "총 N개 파일 중 X개 마스킹 완료, Y개 주민등록번호를 찾지 못함, Z개 처리 실패" + "전체 산출물 다운로드"(ZIP)
  - 미검출/실패 파일 카드는 레드, 전부 실패면 바깥 영역도 레드
  - PDF 안내 문구: `*다운로드 되는 PDF는 이미지로 재구성되어…` (#999999, Light 300)
  - 페이지 이동 버튼: "◀ 이전" / "다음 ▶"
- 하단: "사용 방법 · 주의사항" 메모보드(연보라/하늘색, 고정, 1px 점선, 모노스페이스) 접기 토글 → "마스킹 규칙" 토글. 둘 다 박스 없는 텍스트 토글

---

## 7. 배포 (Cloudflare)

- Workers & Pages 통합 UI의 Git 연동 → 배포 명령 `npx wrangler deploy`, 빌드 명령 없음, 루트 `/`
- **프로덕션 브랜치를 `claude/resident-id-masking-web-evg5r6`로 지정해야 함** (기본 `branch-me`에는 파일이 없어 실패했었음)
- `wrangler.toml`의 `name`과 대시보드 프로젝트 이름이 같아야 함 (`0718msyumin`)
- 캐시: `app.js`/`style.css` 5분 → 배포 직후 반영 안 보이면 강력 새로고침(Ctrl+Shift+R)
- 사이트는 저장소 공개 여부와 무관하게 누구나 접근 가능. 제한하려면 Cloudflare Access 설정 (아직 미설정)
- 저장소를 비공개로 바꿔도 배포·자동 재배포에는 영향 없음 (Cloudflare GitHub 앱 권한 유지). 배포 실패 시 GitHub Settings → Applications에서 Cloudflare 앱의 저장소 접근 권한 확인
- 커스텀 도메인 미연결

---

## 8. 테스트 방법

```bash
python3 -m http.server 8931
# Playwright(Chromium: /opt/pw-browsers/chromium, NODE_PATH=/opt/node22/lib/node_modules)로
# 파일 첨부 → #runBtn 클릭 → .result-card__status 확인 → 다운로드 결과를 렌더링해 육안 확인
```
- `page.waitForFunction(fn, undefined, { timeout })` — 옵션은 **세 번째 인자** (두 번째에 넣으면 30초 기본값)
- Playwright `suggestedFilename()`은 한글 파일명을 `download`로 보고함 → 실제 `a.download` 값으로 확인
- 회귀 최소 세트: CSV, 엑셀, 영문 RRN 이미지, 디지털 PDF, 스캔 PDF(저해상도+고해상도 혼합), 다중 파일, 미검출 파일

---

## 9. 알려진 한계 / 남은 과제

- OCR 결과는 100% 보장 불가 → UI에서 "반드시 미리보기 확인" 유지할 것
- 손글씨: 라벨이 인쇄돼 있어야 함, 붙여 쓴 숫자·흘림체는 오인식 가능, 신뢰도가 높아도 틀릴 수 있음
- 저해상도 페이지는 성별자리 숫자가 박스 패딩에 살짝 걸릴 수 있음 (과소보다 과대 마스킹 방향)
- 마스킹된 PDF는 ~2.2MP 이미지로 재조립 → 300dpi 원본보다 해상도 낮음(약 150dpi 상당)
- 처리 속도: 스캔 PDF 페이지당 약 10~20초, 저해상도 페이지는 2차 패스로 더 걸림
- `branch-me` 머지, 커스텀 도메인, Cloudflare Access는 미진행
