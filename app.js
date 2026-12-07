import {
  TIME_LIMIT, GUIDE_DELAY, MAX_ATTEMPTS, challenges, guides, cameraErrorCode,
  canUseCamera, startCamera, stopCamera, loadFaceDetector, createChallengeSet, createGestureJudge,
} from './face.js';
import { policyHeadings, policySteps } from './policy-data.js';

const byId = (id) => document.getElementById(id);
const screens = [...document.querySelectorAll('.screen')];
const stepItems = [...document.querySelectorAll('.stepper [data-step]')];
const screenSteps = { intro: 1, live: 2, fallback: 3, done: 4, next: 4 };
const screenTitles = { intro: '안내', live: '무작위 안면인증', fallback: '대체 인증', done: '본인확인 완료', next: '약관 동의 및 비밀번호 설정' };
const icons = 'http://www.w3.org/2000/svg';
const video = byId('camera-video');
const policyDialog = byId('policy-dialog');
const saveDialog = byId('save-dialog');
const nextForm = byId('next-form');
const pin = byId('pin');
const methods = byId('fallback-methods');
const methodInputs = [...methods.querySelectorAll('input[type="radio"]')];
const slotElements = [...byId('pin-slots').children];

const reasons = {
  permission: '카메라 권한이 꺼져 있어요',
  nocamera: '카메라를 찾을 수 없어요',
  busy: '카메라를 다른 앱이 쓰고 있어요',
  unsupported: '이 브라우저에서는 카메라를 쓸 수 없어요',
  network: '얼굴 분석 모듈을 불러오지 못했어요',
  timeout: '3번 안에 동작을 확인하지 못했어요',
};
const alternatives = {
  phone: {
    name: '휴대폰 본인확인', button: '휴대폰 본인확인 시작', duration: '예상 소요 30초',
    steps: ['휴대폰 번호 입력', '문자 인증번호 확인', '본인확인 완료'],
  },
  account1won: {
    name: '계좌 1원 인증', button: '1원 인증 시작', duration: '예상 소요 약 1분',
    steps: ['보유 계좌 입력', '입금자명 숫자 4자리 입력', '본인확인 완료'],
  },
};
const DRAFT_KEY = 'account-opening-ux-draft';
const DAY = 24 * 60 * 60 * 1000;
const MODEL_TIMEOUT = 20_000;
const state = {
  screen: 'intro', consent: false, demo: false, attempt: 1, failures: 0, timeouts: 0, retries: 0,
  challenges: [], current: 0, startedAt: 0, finishedAt: 0, method: 'face', faceFailed: false,
  fallbackReason: null, fallbackMethod: null,
};

let live = null;
let fallbackTimer = 0;
let fallbackStage = 'ready';
let toastTimer = 0;
let renderedGuide = null;
let sessionDraft = null;

function node(tag, value, className) {
  const item = document.createElement(tag);
  if (value) item.textContent = value;
  if (className) item.className = className;
  return item;
}

function setIcon(use, name) {
  use.setAttribute('href', '#' + name);
}

function checkIcon() {
  const svg = document.createElementNS(icons, 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(icons, 'use');
  setIcon(use, 'i-check');
  svg.append(use);
  return svg;
}

function renderStepper() {
  const current = screenSteps[state.screen];
  for (const item of stepItems) {
    const step = Number(item.dataset.step);
    const skipped = step === 3 && current === 4 && state.method === 'face';
    const failed = step === 2 && state.faceFailed;
    const complete = step < current && !skipped && !failed;
    item.classList.toggle('is-skipped', skipped);
    item.classList.toggle('is-failed', failed);
    item.classList.toggle('is-complete', complete);
    if (step === current) item.setAttribute('aria-current', 'step');
    else item.removeAttribute('aria-current');
    const skipLabel = item.querySelector('.step-skip');
    if (skipLabel) skipLabel.hidden = !skipped;
    item.querySelector('[data-step-status]').textContent = complete ? ' 완료' : '';
  }
}

function showScreen(name) {
  if (state.screen === 'live' && name !== 'live') {
    releaseLive(live);
    live = null;
  }
  if (state.screen === 'fallback' && name !== 'fallback') {
    clearTimeout(fallbackTimer);
    fallbackTimer = 0;
  }
  if (state.screen === 'next' && name !== 'next') resetNext();
  state.screen = name;
  for (const screen of screens) screen.hidden = screen.dataset.screen !== name;
  document.title = screenTitles[name] + ' · 계좌 개설';
  byId('back').disabled = name === 'intro';
  byId('demo-badge').hidden = !state.demo;
  renderStepper();

  if (name === 'intro') byId('resume-row').hidden = !readDraft();
  if (name === 'fallback') renderFallback();
  if (name === 'done') {
    state.finishedAt ||= Date.now();
    renderDone();
  }
  if (name === 'next') resetNext();

  window.scrollTo(0, 0);
  byId(name + '-title').focus({ preventScroll: true });
}

function resetJourney() {
  Object.assign(state, {
    consent: false, demo: false, attempt: 1, failures: 0, timeouts: 0, retries: 0,
    challenges: [], current: 0, startedAt: 0, finishedAt: 0, method: 'face', faceFailed: false,
    fallbackReason: null, fallbackMethod: null,
  });
  byId('consent').checked = false;
  byId('start-camera').disabled = true;
  document.querySelector('.consent-details').open = false;
  fallbackStage = 'ready';
}

function goIntro() {
  resetJourney();
  showScreen('intro');
}

function setGuide(key) {
  if (renderedGuide === key) return;
  renderedGuide = key;
  const guide = guides[key] ?? { text: reasons[key], tone: 'error' };
  byId('guide-banner').dataset.tone = guide.tone ?? '';
  const text = byId('guide-text');
  if (guide.emphasis) text.replaceChildren(node('b', guide.emphasis), guide.text.slice(guide.emphasis.length));
  else text.textContent = guide.text;
  setIcon(byId('guide-icon'), guide.tone === 'success' ? 'i-check' : 'i-info');
}

function setInstruction(title, copy, icon, loading = false) {
  byId('instruction-title').textContent = title;
  byId('instruction-copy').textContent = copy;
  byId('instruction-copy').hidden = !copy;
  byId('live-spinner').hidden = !loading;
  byId('instruction-icon').hidden = loading;
  setIcon(byId('instruction-symbol'), icon);
}

function setPhase(session, phase) {
  session.phase = phase;
  session.phaseSince = session.activeTime;
  byId('viewer').dataset.phase = phase;
  byId('timer').hidden = phase !== 'challenge';
  byId('time-ring').style.strokeDashoffset = phase === 'challenge' ? '0' : '100';
  byId('time-ring').dataset.tone = '';
  byId('restart-live').disabled = ['camera', 'init', 'error', 'passed'].includes(phase);
  byId('simulate-failure').disabled = phase === 'error';
}

function renderDots() {
  const dots = state.challenges.map((challenge, index) => {
    const dot = node('li');
    const status = challenge.done ? '완료' : index === state.current ? '진행 중' : '대기';
    dot.classList.toggle('is-complete', challenge.done);
    dot.classList.toggle('is-current', index === state.current && !challenge.done);
    if (index === state.current && !challenge.done) dot.setAttribute('aria-current', 'step');
    dot.append(node('span', challenge.label + ' · ' + status, 'sr-only'), checkIcon());
    return dot;
  });
  byId('challenge-dots').replaceChildren(...dots);
  byId('attempt').textContent = '시도 ' + state.attempt + '/' + MAX_ATTEMPTS;
}

function renderProgress(part = 0) {
  const done = state.challenges.filter((challenge) => challenge.done).length;
  const fraction = state.challenges.length ? Math.min(1, (done + part) / state.challenges.length) : 0;
  const ring = byId('progress-ring');
  ring.style.strokeDashoffset = String(100 * (1 - fraction));
  ring.style.visibility = fraction === 0 ? 'hidden' : '';
}

function renderCountdown(elapsed) {
  const remaining = Math.max(0, (TIME_LIMIT - elapsed) / TIME_LIMIT);
  const ring = byId('time-ring');
  ring.style.strokeDashoffset = String(100 * (1 - remaining));
  ring.dataset.tone = remaining <= .1 ? 'danger' : remaining <= .3 ? 'warn' : '';
  byId('timer').textContent = Math.ceil(remaining * TIME_LIMIT / 1000) + '초';
}

function prepareGuide(session) {
  setPhase(session, 'guide');
  session.stableSince = null;
  session.lastSampleAt = null;
  session.judge = null;
  setGuide(state.demo ? 'ready' : 'absent');
  setInstruction('얼굴을 화면 안에 맞춰 주세요', state.demo ? '(데모: 자동 진행)' : '카메라를 똑바로 봐 주세요', 'i-scan');
}

function newAttempt(session, retry = false) {
  state.challenges = createChallengeSet();
  state.current = 0;
  renderDots();
  renderProgress();
  if (retry) {
    setPhase(session, 'retry');
    setGuide('retry');
    setInstruction('시간이 조금 지났어요. 다시 시도할게요', '', 'i-scan');
  } else {
    prepareGuide(session);
  }
  scheduleFrame(session);
}

function startChallenge(session) {
  const { type } = state.challenges[state.current];
  const challenge = challenges[type];
  state.faceFailed = false;
  renderStepper();
  setPhase(session, 'challenge');
  session.judge = createGestureJudge(type);
  session.demoDuration = 2600 + Math.random() * 1600;
  session.part = 0;
  renderCountdown(0);
  setInstruction(challenge.title, challenge.copy + (state.demo ? ' (데모: 자동 진행)' : ''), challenge.icon);
}

function passChallenge(session) {
  state.challenges[state.current].done = true;
  setPhase(session, 'passed');
  setInstruction('확인됐어요', '', 'i-check');
  renderDots();
  renderProgress();
}

function handleTimeout(session) {
  state.timeouts++;
  state.failures++;
  if (state.failures >= MAX_ATTEMPTS) {
    liveError(session, 'timeout');
    return;
  }
  state.attempt = state.failures + 1;
  state.retries++;
  newAttempt(session, true);
}

function scheduleFrame(session) {
  if (live !== session || session.frame || document.hidden || policyDialog.open) return;
  if (['guide', 'challenge', 'passed', 'retry'].includes(session.phase)) {
    session.frame = requestAnimationFrame((now) => runFrame(session, now));
  }
}

function runFrame(session, now) {
  session.frame = 0;
  if (live !== session || document.hidden || policyDialog.open) return;
  session.activeTime += session.lastTick === null ? 0 : now - session.lastTick;
  session.lastTick = now;
  const elapsed = session.activeTime - session.phaseSince;

  if (session.phase === 'passed') {
    if (elapsed >= 600) {
      state.current++;
      if (state.current === state.challenges.length) {
        finish('face');
        return;
      }
      renderDots();
      prepareGuide(session);
    }
  } else if (session.phase === 'retry') {
    if (elapsed >= 1100) prepareGuide(session);
  } else {
    runAnalysis(session, elapsed);
  }
  scheduleFrame(session);
}

function runAnalysis(session, elapsed) {
  if (session.phase === 'challenge' && elapsed >= TIME_LIMIT) {
    handleTimeout(session);
    return;
  }

  let sample;
  try {
    sample = state.demo ? { guide: 'ready' } : session.detector.sample(video, performance.now());
  } catch {
    liveError(session, 'network');
    return;
  }
  if (sample) {
    if (session.lastSampleAt !== null && session.activeTime - session.lastSampleAt > 220) {
      session.stableSince = null;
    }
    session.lastSampleAt = session.activeTime;
    setGuide(sample.guide);
  }

  if (session.phase === 'guide') {
    if (sample?.guide === 'ready') {
      session.stableSince ??= session.activeTime;
      if (session.activeTime - session.stableSince >= GUIDE_DELAY) startChallenge(session);
    } else if (sample || (session.lastSampleAt !== null && session.activeTime - session.lastSampleAt > 220)) {
      session.stableSince = null;
    }
    return;
  }

  renderCountdown(elapsed);
  if (state.demo) {
    session.part = Math.min(1, elapsed / session.demoDuration);
  } else if (sample) {
    session.part = session.judge.update(sample, session.activeTime);
  } else if (session.lastSampleAt !== null && session.activeTime - session.lastSampleAt > 220) {
    session.judge.reset();
    session.part = 0;
  }
  if (session.part >= 1) passChallenge(session);
  else renderProgress(session.part);
}

function pauseFrames(session) {
  if (!session) return;
  cancelAnimationFrame(session.frame);
  session.frame = 0;
  session.lastTick = null;
  session.stableSince = null;
  session.lastSampleAt = null;
  session.judge?.reset();
  if (session.phase === 'challenge' && !state.demo) {
    session.part = 0;
    renderProgress();
  }
}

function releaseLive(session) {
  if (!session) return;
  session.controller.abort();
  pauseFrames(session);
  clearTimeout(session.modelTimer);
  clearTimeout(session.errorTimer);
  stopCamera(video);
  session.detector?.close();
  session.detector = null;
}

function liveError(session, code) {
  if (live !== session || session.phase === 'error') return;
  releaseLive(session);
  video.hidden = true;
  state.fallbackReason = code;
  state.faceFailed = true;
  renderStepper();
  setPhase(session, 'error');
  setGuide(code);
  setInstruction(reasons[code], '다른 방법으로 계속할 수 있어요', 'i-shield');
  session.errorTimer = window.setTimeout(() => {
    if (live === session) enterFallback(code);
  }, 1400);
}

function beginLive(demo) {
  if (live) {
    releaseLive(live);
    live = null;
  }
  Object.assign(state, {
    demo, method: 'face', startedAt: Date.now(), finishedAt: 0,
    failures: 0, timeouts: 0, retries: 0, attempt: 1, current: 0, challenges: [], faceFailed: false,
    fallbackReason: null, fallbackMethod: null,
  });
  fallbackStage = 'ready';
  const session = {
    controller: new AbortController(), phase: '', activeTime: 0, phaseSince: 0,
    lastTick: null, frame: 0, modelTimer: 0, errorTimer: 0, detector: null,
  };
  live = session;
  renderedGuide = null;
  byId('demo-face').hidden = !demo;
  byId('viewer-caption').textContent = demo ? '데모 · 카메라 미사용' : '실시간 분석 중';
  video.hidden = true;
  renderDots();
  renderProgress();
  showScreen('live');

  if (demo) {
    newAttempt(session);
    return;
  }
  if (!canUseCamera()) {
    liveError(session, 'unsupported');
    return;
  }

  video.hidden = false;
  setPhase(session, 'camera');
  setGuide('camera');
  setInstruction('카메라를 켜는 중이에요', '', 'i-camera', true);
  // 사용자 탭의 호출 스택에서 실제 카메라 요청을 시작한다.
  const cameraRequest = startCamera(video, session.controller.signal);
  initializeAnalysis(session, cameraRequest);
}

async function initializeAnalysis(session, cameraRequest) {
  const { signal } = session.controller;
  let stream;
  try {
    stream = await cameraRequest;
  } catch (error) {
    if (!signal.aborted) liveError(session, cameraErrorCode(error));
    return;
  }
  if (signal.aborted) return;
  for (const track of stream.getVideoTracks()) {
    if (track.readyState === 'ended') {
      liveError(session, 'busy');
      return;
    }
    track.addEventListener('ended', () => liveError(session, 'busy'), { signal });
  }

  setPhase(session, 'init');
  setGuide('initializing');
  setInstruction('분석 모듈을 준비하고 있어요', '얼굴 인식 모델을 불러오는 중 · 처음에는 조금 걸릴 수 있어요', 'i-scan', true);
  session.modelTimer = window.setTimeout(() => liveError(session, 'network'), MODEL_TIMEOUT);
  try {
    const detector = await loadFaceDetector(signal);
    if (signal.aborted) detector.close();
    else {
      session.detector = detector;
      newAttempt(session);
    }
  } catch {
    if (!signal.aborted) liveError(session, 'network');
  } finally {
    clearTimeout(session.modelTimer);
  }
}

function enterFallback(reason, selection = null) {
  state.startedAt ||= Date.now();
  state.fallbackReason = reason;
  state.fallbackMethod = selection;
  fallbackStage = 'ready';
  showScreen('fallback');
}

function renderFallback() {
  byId('fallback-reason').textContent = reasons[state.fallbackReason];
  // 권한·기기·네트워크 문제는 카메라를 다시 켜볼 여지가 있으므로 재시도를 제공한다.
  byId('retry-camera').hidden = !['permission', 'nocamera', 'busy', 'network'].includes(state.fallbackReason);
  for (const input of methodInputs) {
    input.checked = input.value === state.fallbackMethod;
    input.disabled = fallbackStage === 'running';
  }

  const selected = methodInputs.find((input) => input.checked);
  const panel = byId('method-panel');
  panel.hidden = !selected;
  if (!selected) return;
  selected.closest('.method-card').after(panel);
  const alternative = alternatives[state.fallbackMethod];
  byId('method-steps').replaceChildren(...alternative.steps.map((step) => node('li', step)));
  byId('method-duration').textContent = alternative.duration;
  byId('start-method').textContent = alternative.button;
  byId('method-ready').hidden = fallbackStage !== 'ready';
  byId('method-progress').hidden = fallbackStage !== 'running';
  byId('method-success').hidden = fallbackStage !== 'success';
}

function startAlternative() {
  if (fallbackStage !== 'ready' || !state.fallbackMethod) return;
  fallbackStage = 'running';
  renderFallback();
  fallbackTimer = window.setTimeout(() => {
    fallbackTimer = 0;
    if (state.screen !== 'fallback') return;
    fallbackStage = 'success';
    renderFallback();
    const focused = document.activeElement;
    if (focused === document.body || focused === byId('start-method')) {
      byId('continue-method').focus();
    }
  }, 2200);
}

function readDraft() {
  let draft = sessionDraft;
  try {
    const saved = localStorage.getItem(DRAFT_KEY);
    if (saved && !draft) draft = JSON.parse(saved);
  } catch {
    // 저장소에 접근할 수 없으면 현재 페이지에서 보관한 초안을 사용한다.
  }
  if (!draft || !Number.isFinite(draft.expiresAt) || draft.expiresAt <= Date.now()
    || !Number.isFinite(draft.startedAt) || !Object.hasOwn(reasons, draft.reason)) {
    if (draft) clearDraft();
    return null;
  }
  return draft;
}

function saveDraft() {
  sessionDraft = {
    expiresAt: Date.now() + DAY, startedAt: state.startedAt, reason: state.fallbackReason,
    selection: state.fallbackMethod, failures: state.failures, retries: state.retries, demo: state.demo,
  };
  try {
    localStorage.setItem(DRAFT_KEY, JSON.stringify(sessionDraft));
  } catch {
    // 저장소가 차단되어도 같은 페이지 안에서는 이어서 볼 수 있다.
  }
}

function clearDraft() {
  sessionDraft = null;
  try {
    localStorage.removeItem(DRAFT_KEY);
  } catch {
    // 저장소가 차단된 환경에서는 별도 정리가 필요 없다.
  }
}

function finish(method) {
  state.method = method;
  clearDraft();
  showScreen('done');
}

function renderDone() {
  byId('result-method').textContent = state.method === 'face' ? '무작위 안면인증 (전면 카메라)' : alternatives[state.method].name;
  byId('privacy-copy').textContent = state.method === 'face'
    ? '얼굴 원본 사진은 저장되지 않았어요. 대조에 사용한 특징점은 인증 직후 폐기됩니다.'
    : '본인확인에 사용한 정보는 인증 목적으로만 확인되고 따로 저장되지 않아요.';
  const seconds = Math.max(0, Math.floor((state.finishedAt - state.startedAt) / 1000));
  const minutesPart = String(Math.floor(seconds / 60)).padStart(2, '0');
  const secondsPart = String(seconds % 60).padStart(2, '0');
  byId('result-time').textContent = minutesPart + ':' + secondsPart;
  byId('result-retries').textContent = state.retries + '회';
  const passed = state.method === 'face' ? state.challenges.filter((challenge) => challenge.done) : [];
  const result = byId('result-challenges');
  if (passed.length) result.replaceChildren(...passed.map(({ label }) => node('span', label, 'badge')));
  else result.textContent = '—';
}

function renderPin() {
  const digits = pin.value.replace(/[^0-9]/g, '').slice(0, 6);
  if (pin.value !== digits) pin.value = digits;
  slotElements.forEach((slot, index) => slot.classList.toggle('is-filled', index < digits.length));
}

function resetNext() {
  nextForm.reset();
  pin.value = '';
  renderPin();
  clearTimeout(toastTimer);
  byId('toast').hidden = true;
  byId('prototype-end').hidden = true;
}

function renderPolicy(index) {
  const data = policySteps[index];
  for (const [position, button] of [...byId('policy-tabs').children].entries()) {
    button.setAttribute('aria-pressed', String(position === index));
  }
  const blocks = ['why', 'how', 'retention', 'balance'].map((key) => {
    const block = node('section', null, 'policy-block');
    block.append(node('h3', policyHeadings[key]));
    if (Array.isArray(data[key])) {
      const list = node('ul');
      list.append(...data[key].map((item) => node('li', item)));
      block.append(list);
    } else {
      block.append(node('p', data[key]));
    }
    if (key === 'balance') {
      const chips = node('div', null, 'metric-chips');
      chips.append(...data.metrics.map((metric) => node('span', metric, 'badge')));
      block.append(node('h4', policyHeadings.metrics), chips);
    }
    return block;
  });
  byId('policy-content').replaceChildren(...blocks);
}

function showScene(index) {
  policyDialog.close();
  if (index === 0) goIntro();
  if (index === 1) beginLive(true);
  if (index === 2 && state.screen !== 'fallback') {
    resetJourney();
    state.demo = true;
    state.failures = MAX_ATTEMPTS;
    state.attempt = MAX_ATTEMPTS;
    enterFallback('timeout');
  }
  if (index === 3 && !['done', 'next'].includes(state.screen)) {
    resetJourney();
    state.demo = true;
    state.startedAt = Date.now();
    showScreen('done');
  } else if (index === 3 && state.screen === 'next') {
    showScreen('done');
  }
}

for (const [index, data] of policySteps.entries()) {
  const tab = node('button', data.label);
  const scene = node('button', data.label);
  tab.type = scene.type = 'button';
  tab.addEventListener('click', () => renderPolicy(index));
  scene.addEventListener('click', () => showScene(index));
  byId('policy-tabs').append(tab);
  byId('scene-buttons').append(scene);
}

for (const dialog of [policyDialog, saveDialog]) {
  let startedOutside = false;
  dialog.addEventListener('pointerdown', (event) => {
    startedOutside = event.target === dialog;
  });
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog && startedOutside) dialog.close();
    startedOutside = false;
  });
}

byId('open-policy').addEventListener('click', () => {
  renderPolicy(screenSteps[state.screen] - 1);
  policyDialog.showModal();
  policyDialog.querySelector('.sheet-body').scrollTop = 0;
  byId('policy-tabs').querySelector('[aria-pressed="true"]').focus({ preventScroll: true });
  pauseFrames(live);
});
byId('close-policy').addEventListener('click', () => policyDialog.close());
policyDialog.addEventListener('close', () => {
  if (live) scheduleFrame(live);
});

byId('back').addEventListener('click', () => {
  if (state.screen === 'next') showScreen('done');
  else if (state.screen !== 'intro') goIntro();
});
byId('consent').addEventListener('change', (event) => {
  state.consent = event.target.checked;
  byId('start-camera').disabled = !state.consent;
});
byId('start-camera').addEventListener('click', () => {
  if (state.consent) beginLive(false);
});
byId('start-demo').addEventListener('click', () => beginLive(true));
byId('fallback-demo').addEventListener('click', () => beginLive(true));
byId('restart-live').addEventListener('click', () => {
  if (!live || byId('restart-live').disabled) return;
  state.retries++;
  newAttempt(live);
});
byId('simulate-failure').addEventListener('click', () => {
  if (!live || live.phase === 'error') return;
  state.retries += MAX_ATTEMPTS - state.attempt;
  state.timeouts = MAX_ATTEMPTS;
  state.failures = MAX_ATTEMPTS;
  state.attempt = MAX_ATTEMPTS;
  renderDots();
  liveError(live, 'timeout');
});

methods.addEventListener('change', (event) => {
  if (!methodInputs.includes(event.target)) return;
  state.fallbackMethod = event.target.value;
  fallbackStage = 'ready';
  renderFallback();
});
byId('start-method').addEventListener('click', startAlternative);
byId('continue-method').addEventListener('click', () => {
  if (fallbackStage === 'success') finish(state.fallbackMethod);
});
byId('retry-camera').addEventListener('click', () => beginLive(false));
byId('save-later').addEventListener('click', () => saveDialog.showModal());
byId('confirm-save').addEventListener('click', () => {
  saveDraft();
  saveDialog.close();
  goIntro();
});
byId('resume').addEventListener('click', () => {
  const draft = readDraft();
  if (!draft) {
    byId('resume-row').hidden = true;
    return;
  }
  state.demo = Boolean(draft.demo);
  state.startedAt = draft.startedAt;
  state.failures = draft.failures;
  state.retries = draft.retries;
  enterFallback(draft.reason, Object.hasOwn(alternatives, draft.selection) ? draft.selection : null);
});

byId('go-next').addEventListener('click', () => showScreen('next'));
byId('start-over').addEventListener('click', goIntro);
pin.addEventListener('input', renderPin);
nextForm.addEventListener('submit', (event) => {
  event.preventDefault();
  pin.value = '';
  renderPin();
  byId('prototype-end').hidden = false;
  byId('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { byId('toast').hidden = true; }, 1800);
});

document.addEventListener('visibilitychange', () => {
  const session = live;
  if (!session || session.phase === 'error') return;
  if (document.hidden) {
    pauseFrames(session);
    if (!state.demo) video.pause();
  } else if (state.demo || !video.srcObject) {
    scheduleFrame(session);
  } else {
    video.play().then(() => scheduleFrame(session)).catch((error) => {
      if (!document.hidden && !session.controller.signal.aborted) liveError(session, cameraErrorCode(error));
    });
  }
});

window.addEventListener('pagehide', () => {
  if (state.screen === 'live' && !state.demo && live?.phase !== 'error') goIntro();
  else pauseFrames(live);
  if (state.screen === 'next') resetNext();
});
window.addEventListener('pageshow', () => {
  if (live) scheduleFrame(live);
});

if (new URLSearchParams(location.search).get('demo') === '1') beginLive(true);
else showScreen('intro');
