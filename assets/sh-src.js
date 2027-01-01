/* 신한건설산업 홈페이지 — 8개 홍보 채널 유입(?src=) · 문의 버튼 클릭 전환 집계 (2027-01-01)
   · 개인정보 수집 0건 · 쿠키 0건 · 화면(DOM)·문구·버튼 변경 0px
   · ?src= 는 아래 8개 화이트리스트만 인정하고, 그 밖의 값은 무시한다(임의 키 생성 방지)
   · ?src= 가 없어도 유입 referrer 가 채널 도메인이면 자동 분류한다
   · 기존 방문 집계(index.html 의 total · mYYYYMM · naver/daum/google/direct · today_YYYYMMDD)는 그대로 두고,
     채널별 ch_<src> · ch_<src>_mYYYYMM 과 전환(conv_apply_<src> · conv_cta_<src> · 월별 _mYYYYMM)만 더한다 */
(function () {
  'use strict';

  var NS = 'shinhanconst2026';
  var API = 'https://abacus.jasoncameron.dev/hit/' + NS + '/';
  var CH = { naverblog: 1, tistory: 1, youtube: 1, daangn: 1, kakao: 1, insta: 1, fb: 1, tiktok: 1 };
  var KEY_SRC = 'sh_src'; /* 세션 동안 유입 채널(또는 naver/daum/google/direct) 1개만 기억 */

  function kstParts() {
    var d = new Date();
    var ym = 'm' + d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0');
    var k = new Date(Date.now() + 9 * 3600 * 1000);
    var day = 'today_' + k.getUTCFullYear() + String(k.getUTCMonth() + 1).padStart(2, '0') + String(k.getUTCDate()).padStart(2, '0');
    return { ym: ym, day: day };
  }
  function legacySrc(ref) {
    return ref.indexOf('naver') >= 0 ? 'naver' : ((ref.indexOf('daum') >= 0 || ref.indexOf('kakao') >= 0) ? 'daum' : (ref.indexOf('google') >= 0 ? 'google' : 'direct'));
  }
  function channelFrom(ref) {
    if (ref.indexOf('blog.naver.com') >= 0) return 'naverblog';
    if (ref.indexOf('tistory.com') >= 0) return 'tistory';
    if (ref.indexOf('youtube.com') >= 0 || ref.indexOf('youtu.be') >= 0) return 'youtube';
    if (ref.indexOf('daangn.com') >= 0 || ref.indexOf('danggeun.in') >= 0) return 'daangn';
    if (ref.indexOf('pf.kakao.com') >= 0) return 'kakao';
    if (ref.indexOf('instagram.com') >= 0) return 'insta';
    if (ref.indexOf('facebook.com') >= 0) return 'fb';
    if (ref.indexOf('tiktok.com') >= 0) return 'tiktok';
    return '';
  }
  function detect() {
    var ref = (document.referrer || '').toLowerCase();
    var q = '';
    try { q = (new URLSearchParams(location.search).get('src') || '').trim().toLowerCase(); } catch (e) {}
    return { ch: CH[q] ? q : channelFrom(ref), legacy: legacySrc(ref), ref: ref };
  }
  function hit(key) {
    try { fetch(API + key, { mode: 'cors', keepalive: true }).catch(function () {}); } catch (e) {}
  }
  function sessionGet(k) { try { return sessionStorage.getItem(k) || ''; } catch (e) { return ''; } }
  function sessionSet(k, v) { try { sessionStorage.setItem(k, v); } catch (e) {} }

  var d = detect();

  /* 세션 대표 유입 src(전환 집계 기준): 이번 로드가 세션 첫 방문 집계를 담당할 때만 채널로 바꾸고,
     이미 집계된 세션의 채널은 그대로 둔다. 채널 신호가 없으면 첫 값 유지, 첫 방문이면 검색/직접(legacy) */
  var wasLogged = !!sessionGet('sh_vis_logged');
  var storedSrc = sessionGet(KEY_SRC);
  if (d.ch) { if (!wasLogged || !storedSrc) sessionSet(KEY_SRC, d.ch); }
  else if (!storedSrc) sessionSet(KEY_SRC, d.legacy);

  function curSrc() { return sessionGet(KEY_SRC) || d.ch || d.legacy; }

  /* ── 서브페이지(/apply/ · 작업내용 4페이지) 착지 집계 ──
     채널 신호(?src= 또는 채널 referrer)가 있을 때만 새 세션 방문으로 1번 집계한다.
     메인(/)은 index.html 안의 기존 trackVisit 이 같은 키(total·월별·today·ch_*)를 집계하므로 여기서는 건너뛴다.
     채널 신호가 없는 일반 방문은 요청 0건으로 기존과 완전히 같다. */
  var p = location.pathname;
  var isHome = (p === '/' || p === '/index.html');
  if (!isHome && d.ch && !sessionGet('sh_vis_logged')) {
    sessionSet('sh_vis_logged', '1');
    var t = kstParts();
    hit('total');
    hit(t.ym);
    hit(d.legacy);
    hit(t.day);
    hit('ch_' + d.ch);
    hit('ch_' + d.ch + '_' + t.ym);
  }

  /* ── 문의 버튼 클릭 전환: 전화(tel:) · 카카오톡 채널(pf.kakao.com/_GfxcDX) ──
     한 페이지 화면 안에서 전화·카톡 버튼을 여러 번 눌러도 1번만 센다(오터치·중복 발화 방지) */
  var ctaDone = false;
  try {
    document.addEventListener('click', function (ev) {
      try {
        var el = ev.target;
        while (el && el.nodeType === 1 && el.tagName !== 'A') el = el.parentElement;
        if (!el || el.tagName !== 'A') return;
        var href = (el.getAttribute('href') || '').toLowerCase();
        var isCta = (href.indexOf('tel:') === 0) || (href.indexOf('pf.kakao.com/_gfxcdx') >= 0);
        if (!isCta || ctaDone) return;
        ctaDone = true;
        var s = curSrc();
        var tt = kstParts();
        hit('conv_cta_' + s);
        hit('conv_cta_' + s + '_' + tt.ym);
      } catch (e) {}
    }, true);
  } catch (e) {}

  window.SHTrack = {
    src: curSrc,
    /* /apply/ 접수·제출 성공 시에만 호출 */
    convApply: function () {
      var s = curSrc();
      var tt = kstParts();
      hit('conv_apply_' + s);
      hit('conv_apply_' + s + '_' + tt.ym);
    }
  };
})();
