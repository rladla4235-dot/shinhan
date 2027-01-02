/* 외벽스캔 v2 시험판 — 서비스워커 v35 (2027-01-02) · 버전 2027-01-02-v35
 *  · 이전 버전(캐시 없는 passthrough)은 그대로 두고, 버전 표시 + network-first(HTTP 캐시 무시)로
 *    새 배포가 폰에 바로 반영되게 한다. 실패 시 마지막으로 성공한 응답을 캐시에서 꺼낸다.
 *  · v7: 초심플·사진 중심(Hero) 개편
 *  · v8: 일반 균열(선) 길이 표시
 *  · v9: 실시간 카메라 균열 오버레이
 *  · v10: 승인 5명 번호 잠금 게이트(SHA-256 해시 · 서버측 1인 1기기) · 저장 바텀시트 '층/비고/유형' ·
 *        ··· 더보기 시트 「☁️ 드라이브 보고서용 업로드」(반기/아파트/동/층/유형 자동 분류 + 순회점검_대장)
 *        · 일반 「💾 저장」은 폰 갤러리 저장만(드라이브 전송 없음)
 *        · v11: 첫 화면 사용설명 영상 팝업(게이트 통과 뒤 1번) · 번호 잠금 010 포함 11자리/뒤 8자리 모두 허용 · 외부 모델 주소 제거
 *        · v12: 메인 「☁ 보고서」 1터치 업로드 · 점검 큐(최대 20장 일괄 업로드) · 동/층 원터치 · A4 보고서 PDF·요약/원본 CSV · 사용문의 전화링크
 *        · v13: 실시간 각도계·수평계 HUD(작은 알약 1개) + 기울기(cos θ) 기반 수치 자동 보정(카메라 촬영 사진만) · 실시간 카메라 바닥 향함 안내
 *        · v14: 박리·철근노출 실제 윤곽선 색칠+큰 사이즈 카드 라벨(24px 점선 상자→윤곽선) · 실시간 미리보기도 윤곽선 · 하단 버튼줄 여백/··· 버튼 폭 조정
 *        · v15: 자동 로그인 — 기기 ID·인증을 localStorage+쿠키 양쪽 백업(쿠키에서 복구) · 이미 인증된 기기는 서버 확인을 기다리지 않고 즉시 열기 · 일시적 네트워크 오류/busy로 재로그인 화면 띄우지 않음
 *        · v16: 분석 속도 개선 — 1회차(전체 ROI) AI 추론에서 확신도 높은 균열이 뚜렷하게 잡히면 60% 크롭 4회 생략(조기 확정) · 내장 샘플 3장(#051·#027·#106) 분석 결과 메모리 캐시
 *        ·      로그인 보강 — 기기 인증 3중 저장(localStorage+1년 쿠키+IndexedDB 자동 복구) · 형님 전용 마스터 키(해시만 코드에 둠)
 *        · v17: 초고속 로딩 — 샘플 JPG 3장·로고·계산 워커(73KB)를 외부 파일(assets/, scan-worker.js)로 분리(HTML 2.05MB→경량)
 *        ·      게이트 연결 강화(fetch POST→JSONP·자동 1회 재시도) — 같은 출처 GET 은 계속 network-first 로 바로 갱신·실패 시 캐시 폴백
 *        · v18: 로그인 전 게이트 첫 화면 하단에 「📲 바탕화면에 깔기」·「사용 문의 · 기기 변경 📞 천성진 관리이사」 버튼 배치
 *        ·      설치 버튼 터치 불량 수정(더보기 시트 「설치」 알약 포함 install-bar 전체 클릭 · guideSheet z-index 상향)
 *        ·      바닥 각도 판정 보강(deviceorientationabsolute 수신 · beta 35~45° 포함 |beta|<=48 · 첫 화면 실시간 각도 HUD · 샘플에서도 바닥 안내)
 *        · v18b: 고층 외벽 상향 촬영(beta 95~180°)을 바닥으로 오인하던 판정 수정 — 바닥은 beta -15~45°·|gamma|<=35° 일 때만 차단
 *        ·      상향 자세(beta>90°)는 각도 HUD에 「상향 N°」로 표시 · beta -180~-90°(뒤로 젖힘)도 상향으로 처리
 *        · v19: 실시간 미리보기 '정밀' — 박리·철근노출 내부 빨간 후보 억제 · 저대비 약한 골 확장 · 3×3 닫힘+Zhang-Suen 1px 골격선 · Chaikin 곡선 윤곽 · 분석 오버레이 0.5초 주기
 *        · v20: 2단계 원본 해상도 2×2 겹침 타일 SAHI 자동 재분석 · 실시간 미리보기 건축 직선/직각(창틀·문틀) 계단형 경계 억제
 *        ·      카메라 바닥 안내(camFloorNotice) 자세 변화 즉시 반영
 *        · v21: AI 추론 백엔드 WebGPU 상시 기본(executionProviders ['webgpu','webgl','wasm'] → 실패·비정상 출력이면 wasm 자동 폴백)
 *        ·      정밀 스캔 최종 판정에 '자로 잰 듯한 일직선'(창틀·배관·금속 줄·스프링 코일) 제외 규칙 추가
 *        ·      onnxruntime-web CDN 2순위(unpkg) 폴백 · 실제 활성 백엔드 콘솔·QA 훅(__WS_BACKEND__) 노출
 *        · v22: 상업 안전 v3 AI 모델(crack_ai_v3.onnx · 3,034장 학습) 탑재 — 구 crack_ai_v2.onnx 는 백업으로 그대로 보존
 *        ·      「··· 더보기」 시트에 학습 데이터 출처 1줄(CC BY 4.0) · 「3,034장 학습모델 통합」 멘트
 *        ·      사진 위 균열 라벨·화면·저장 각인의 두께(mm) 숫자 표시 제거 — '균열 의심' 작은 배지 1개만(내부 3.0mm 기준 그대로 · 박리 주황 면적 그대로)
 *        · v23: v3(3,034장) AI 고확신 마스크(conf ≥ 0.50) 안의 넓은 파임·거칠기 핵 → 회색 콘크리트 박리·기둥 파임·철근노출도 주황 면적(박리·철근노출 의심)으로 보강
 *        ·      기존 붉은 녹·방청·거친 박리면 휴리스틱은 그대로(#051 21.2%·A22-27 11% 유지) · 얇은 균열선(S-01)은 핵이 남지 않아 제외 · 3.0mm 고정·두께 숫자 표시 금지 그대로
 *        · v24: AI 박리·파임 증거의 밝기 140 상한·붉은 녹 편향 제거 — 마스크 바깥 고리(주변 벽면) 밝기 중앙값과 30 이상 차이 나는 면(어두운·중간 회색 골재 노출·파임)을 동등 인정
 *        ·      D04 가운데 회색 깨진 띠까지 한 덩어리 · MDMCS 회색 박리 3곳 검출 · 기존 기준(3.0mm·#051 21.2%·A22-27 11%·S-01 주황 0·비균열 오탐 0) 그대로
 *        · v25: 상업 안전 v4 AI 모델(crack_ai_v4.onnx · 15,994장 학습) 탑재 — 구 crack_ai_v2/v3.onnx 는 백업으로 보존 ·
 *        ·      「15,994장 학습모델 통합」 · 출처 1줄에 NCCD-PF·BD3·Wang RC·DamSegment·J-STAGE 추가 · 3.0mm·두께 숫자 금지·주황 박리 면적·WebGPU 그대로
 *        · v26: 보안 강화 — 모바일 전용 게이트 · noindex·no-referrer · 게이트 통과 뒤에만 워커·모델 로드 ·
 *        ·      AI 모델 AES-256-GCM 암호문(crack_ai_v4.onnx.enc) + Apps Script 게이트 열쇠(mk) 복호화 · 구 v2/v3 평문 모델 삭제 · 검출 기준은 v25 그대로
 *        · v27: 균열 누락·오탐 3종 수정 — 일직선 제외 문턱 완화(3063·/crack/ 실제 균열 검출 · lw9·coilD 유지) · AI 박리면 가늘고 긴 띠(균열 틈) 제외 · AI 박리면 1% 미만 미표시 ·
 *        ·      게이트 차단 시 거친 박리면 미표시(3202) · 균열 연속성(lineCov<0.45) 미달 후보 제외(걸레받이 2494) · 붉은 녹 휴리스틱 질감 조건(천장 조명 2500) · 3.0mm 기준 그대로
 *        · v28: 카메라 촬영 줌 — 촬영 화면 1x·2x·3x(기본 2x)+핀치(1.0~4.0x) · 하드웨어 줌 우선/디지털 가운데 1/z 크롭 폴백 · 줌 촬영 결과 1.0x 보기 ·
 *        ·      첫 화면 기본 샘플 자동 표시 제거 → 진입 즉시 카메라 촬영 화면(2x) 자동 오픈 · 자동 오픈 거절 시 「📷 카메라 촬영 시작」+「갤러리」 버튼 · 3.0mm 기준 그대로
 *        · v29: 촬영 뒤 정지 사진 분석 중 폰을 내려도 분석이 중단·차단되지 않게 수정(형님 제보 '사진 찍고 폰을 아래로 향하면 분석하던걸 멈추네') ·
 *        ·      사진을 이미 찍은/고른 뒤의 분석 단계에서는 기울기 차단·바닥 안내를 끔 · 바닥 향함 판정은 실시간 카메라 화면(camFloorNotice)과 셔터 누른 순간에만
 *        · v30: AI 모델 v6_last(crack_ai_v6.onnx.enc · v6_safe 42,294장 학습) AES-256-GCM 암호문 교체 — 같은 열쇠(Apps Script v6 mk)로 복호화 · 평문 폴백 제거 ·
 *        ·      「42,294장 학습모델 통합」 · 출처 1줄 CONCRETE-25FEB·CUBIT-InSeg 추가 · 3.0mm·두께 숫자 금지·WebGPU·v29 폰 내림 수정 그대로
 *        · v31: v30 10장 라이브 테스트에서 찾은 모델 외 버그 2건 수정 — 옛 '거친 박리면' 휴리스틱 오탐(08 NEG_A22-27: AI 박리 0건이면 단독 peel 주황 카드 미표시 · 붉은 녹·05·06 AI 검출 그대로) ·
 *        ·      사전 게이트 edgeFrac 예외(벽면 ≥ 85% · 색퍼짐 ≤ 15° 확실한 단색 회색 콘크리트는 굵은 골재·드론 질감으로 차단 안 하고 v6 모델까지 진행 · 09·10 차단 유지) · 3.0mm·두께 숫자 금지·WebGPU 그대로
 *        · v32: v31 고해상도 미학습 12장 검증에서 찾은 게이트 과차단·문구 버그 수정 — 고벽면(벽면 ≥ 95%)은 색퍼짐 ≤ 70°·색차 큰 블록 ≤ 55% 까지 완화 통과(v6 모델까지 진행 · 02·07) ·
 *        ·      v31 edgeFrac 예외(벽면 ≥ 85%·색퍼짐 ≤ 15°) 그대로 · P28-08(벽면 77.5%·색퍼짐 86.7°)·A22-22(벽면 3.8%) 차단 유지 · 게이트 차단 안내를 실제 탈락 조건(벽면·색퍼짐·경계·색차 블록)으로 동적 표시 · 3.0mm·두께 숫자 금지·WebGPU 그대로
 *        · v34: v32 기준 3가지 보강 — 기울어진 자로 잰 직선 그림자 차단(measureArchStraight wCV ≤ 0.25 · crmsRatio ≤ 0.004) ·
 *        ·      박리·철근노출(면) 안쪽 중복 빨간 균열선 억제(면 확정 뒤 균열 점 70% 이상이 면 폴리곤 안이면 미인정 · 밖으로 길게 뻗은 균열은 유지) ·
 *        ·      표시 기준(3.0mm) 미만 미세 균열 흔적 안내 한 줄(실제 후보가 폭 3.0mm 미만이라 제외된 경우에만 · 04·06 · 개별 추정 두께 숫자 없음 · 정상 벽·박리 사진·게이트 차단 사진에는 표시 안 함) · 3.0mm·두께 숫자 금지·WebGPU 그대로
 *        · v35: 분석 완료 결과 큰 배너(#verdictBar, 화면 최상단) — 3가지 상태 원문 그대로 ·
 *        ·      ① 3.0mm 이상 균열 의심 → 빨강 「균열이 발견되었습니다」 · 보조 「균열 의심 N곳 · 보수 상담을 권장합니다.」 · 음성 「균열이 발견되었습니다. 보수 상담을 권장합니다.」 ·
 *        ·      ② 3.0mm 미만 미세 흔적만 → 노랑 「정밀검사 필요」 + 「미세 균열 흔적 감지 (3.0mm 미만) · 현장 직접 확인 권장」 · 음성 「미세 균열 흔적이 감지되었습니다. 현장 정밀 확인이 필요합니다.」 ·
 *        ·      ③ 0건 → 초록 「균열이 발견되지 않았습니다」 · 보조 「현재 사진에서는 균열 의심 흔적이 없습니다. (촬영 각도·거리 확인)」 · 음성 「균열이 발견되지 않았습니다.」 ·
 *        ·      분석 완료 직후 1회 한국어 음성 안내(speechSynthesis ko-KR · 이전 발화 cancel) + 배너 우측 「🔊 음성 ON/OFF」 토글(localStorage wsv2.tts.on · 기본 ON) ·
 *        ·      저장 PNG 머리글·둘째 줄·인쇄 요약도 같은 문구 · 검출 기준·판정(v34)·두께 숫자 금지·WebGPU·승인 5명 잠금 그대로
 *        · 캐시 정리는 ws-v2- 접두사만 — 같은 도메인의 /scan/ 과 충돌하지 않는다
 */
var WS_V2_SW_VERSION = '2027-01-02-v35';
var WS_V2_CACHE = 'ws-v2-' + WS_V2_SW_VERSION;

self.addEventListener('install', function () { self.skipWaiting(); });

self.addEventListener('activate', function (event) {
  event.waitUntil((async function () {
    try {
      var keys = await caches.keys();
      await Promise.all(keys.filter(function (k) { return k.indexOf('ws-v2-') === 0 && k !== WS_V2_CACHE; }).map(function (k) { return caches.delete(k); }));
    } catch (e) {}
    await self.clients.claim();
  })());
});

self.addEventListener('message', function (event) {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
  if (event.data && event.data.type === 'VERSION' && event.ports && event.ports[0]) {
    event.ports[0].postMessage({ version: WS_V2_SW_VERSION });
  }
});

self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') return;
  var url;
  try { url = new URL(req.url); } catch (e) { return; }
  if (url.origin !== self.location.origin) return;   // CDN(onnxruntime) 등은 브라우저 기본 처리
  event.respondWith(
    fetch(req, { cache: 'no-store' }).then(function (res) {
      if (res && res.ok && res.type === 'basic') {
        var copy = res.clone();
        caches.open(WS_V2_CACHE).then(function (c) { c.put(req, copy); }).catch(function () {});
      }
      return res;
    }).catch(function () {
      return caches.match(req).then(function (hit) { return hit || Response.error(); });
    })
  );
});
