const VISION_URL = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs';
const WASM_URL = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm';
const MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';

export const TIME_LIMIT = 10_000;
export const GUIDE_DELAY = 800;
export const MAX_ATTEMPTS = 3;
const FRAME_INTERVAL = 50;
const BRIGHTNESS_INTERVAL = 400;

export const challenges = {
  blink: { label: '눈 깜빡임', title: '눈을 깜빡여 주세요', copy: '카메라를 똑바로 봐 주세요', icon: 'i-blink' },
  'turn-left': { label: '왼쪽', title: '고개를 왼쪽으로 돌려 주세요', copy: '천천히 45도 정도', icon: 'i-turn-left' },
  'turn-right': { label: '오른쪽', title: '고개를 오른쪽으로 돌려 주세요', copy: '천천히 45도 정도', icon: 'i-turn-right' },
  smile: { label: '미소', title: '활짝 웃어 주세요', copy: '이를 보이며 살짝 웃어 주세요', icon: 'i-smile' },
};

export const guides = {
  initializing: { text: '얼굴 분석을 준비하고 있어요' },
  camera: { text: '전면 카메라를 준비하고 있어요' },
  absent: { text: '얼굴을 화면 안에 맞춰 주세요' },
  far: { text: '조금 더 가까이 와 주세요', emphasis: '조금 더 가까이' },
  near: { text: '조금 더 멀리서 맞춰 주세요' },
  offCenter: { text: '얼굴을 원 안 가운데로 맞춰 주세요' },
  dark: { text: '주변이 어두워요 · 빛을 정면으로 받아 주세요', tone: 'warn' },
  bright: { text: '빛이 너무 강해요 · 화면을 살짝 가려 주세요', tone: 'warn' },
  ready: { text: '좋아요, 그대로 유지해 주세요', tone: 'success' },
  retry: { text: '시간이 조금 지났어요. 다시 시도할게요', tone: 'warn' },
};

const cameraErrors = {
  NotAllowedError: 'permission',
  SecurityError: 'permission',
  NotFoundError: 'nocamera',
  OverconstrainedError: 'nocamera',
  NotReadableError: 'busy',
  AbortError: 'busy',
  NotSupportedError: 'unsupported',
};

export function cameraErrorCode(error) {
  return cameraErrors[error?.name] ?? 'busy';
}

function assertActive(signal) {
  if (signal.aborted) throw new DOMException('요청이 종료되었습니다.', 'AbortError');
}

export function canUseCamera() {
  return window.isSecureContext && typeof navigator.mediaDevices?.getUserMedia === 'function';
}

export async function startCamera(video, signal) {
  // 첫 await 전에 요청을 호출해 카메라 시작 버튼의 사용자 제스처를 이어간다.
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: 'user', width: { ideal: 720 }, height: { ideal: 1280 } },
    audio: false,
  });
  if (signal.aborted) {
    stream.getTracks().forEach((track) => track.stop());
    assertActive(signal);
  }
  video.srcObject = stream;
  video.muted = true;
  video.playsInline = true;
  if (!document.hidden) {
    try {
      await video.play();
    } catch (error) {
      if (!document.hidden && !signal.aborted) throw error;
    }
  }
  assertActive(signal);
  return stream;
}

export function stopCamera(video) {
  video.pause();
  video.srcObject?.getTracks().forEach((track) => track.stop());
  video.srcObject = null;
}

export async function loadFaceDetector(signal) {
  const { FilesetResolver, FaceLandmarker } = await import(VISION_URL);
  assertActive(signal);
  const vision = await FilesetResolver.forVisionTasks(WASM_URL);
  assertActive(signal);

  const create = (delegate) => FaceLandmarker.createFromOptions(vision, {
    baseOptions: { modelAssetPath: MODEL_URL, delegate },
    runningMode: 'VIDEO',
    numFaces: 1,
    outputFaceBlendshapes: true,
    outputFacialTransformationMatrixes: false,
  });

  let landmarker;
  try {
    landmarker = await create('GPU');
  } catch {
    assertActive(signal);
    landmarker = await create('CPU');
  }
  if (signal.aborted) {
    landmarker.close();
    assertActive(signal);
  }
  try {
    return createDetector(landmarker);
  } catch (error) {
    landmarker.close();
    throw error;
  }
}

function averageBrightness(video, context) {
  context.drawImage(video, 0, 0, 64, 64);
  const { data } = context.getImageData(0, 0, 64, 64);
  let luminance = 0;
  for (let index = 0; index < data.length; index += 4) {
    luminance += .299 * data[index] + .587 * data[index + 1] + .114 * data[index + 2];
  }
  return luminance / (64 * 64);
}

function readFace(result, brightness) {
  const landmarks = result.faceLandmarks[0];
  if (!landmarks?.length) return { guide: 'absent' };

  let minX = Infinity;
  let maxX = -Infinity;
  for (const { x } of landmarks) {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
  }
  let guide = 'ready';
  const width = maxX - minX;
  if (width < .30) guide = 'far';
  else if (width > .72) guide = 'near';
  else if (Math.abs((minX + maxX) / 2 - .5) > .16) guide = 'offCenter';
  else if (brightness < 62) guide = 'dark';
  else if (brightness > 232) guide = 'bright';

  // 거울 미리보기의 왼쪽과 오른쪽을 기준으로 코 위치를 계산한다.
  const cheekMin = Math.min(landmarks[234].x, landmarks[454].x);
  const cheekMax = Math.max(landmarks[234].x, landmarks[454].x);
  const yaw = cheekMax > cheekMin ? 1 - (landmarks[1].x - cheekMin) / (cheekMax - cheekMin) : .5;
  const categories = result.faceBlendshapes?.[0]?.categories ?? [];
  const score = (name) => categories.find(({ categoryName }) => categoryName === name)?.score ?? 0;
  return {
    guide,
    yaw,
    blinkLeft: score('eyeBlinkLeft'),
    blinkRight: score('eyeBlinkRight'),
    smileLeft: score('mouthSmileLeft'),
    smileRight: score('mouthSmileRight'),
  };
}

function createDetector(landmarker) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('밝기를 분석할 수 없습니다.');
  let lastFrameAt = -Infinity;
  let lastVideoTime = -1;
  let brightnessAt = -Infinity;
  let brightness = 128;

  return {
    sample(video, now) {
      if (video.paused || video.readyState < 2 || video.currentTime === lastVideoTime || now - lastFrameAt < FRAME_INTERVAL) return null;
      lastVideoTime = video.currentTime;
      lastFrameAt = now;
      if (now - brightnessAt >= BRIGHTNESS_INTERVAL) {
        brightness = averageBrightness(video, context);
        brightnessAt = now;
      }
      return readFace(landmarker.detectForVideo(video, now), brightness);
    },
    close() {
      canvas.width = canvas.height = 0;
      landmarker.close();
    },
  };
}

export function createChallengeSet() {
  const types = Object.keys(challenges);
  for (let index = types.length - 1; index > 0; index--) {
    const swap = Math.floor(Math.random() * (index + 1));
    [types[index], types[swap]] = [types[swap], types[index]];
  }
  // 비복원 추출이므로 같은 방향의 회전 동작도 반복되지 않는다.
  const count = 2 + Math.floor(Math.random() * 2);
  return types.slice(0, count).map((type) => ({ type, label: challenges[type].label, done: false }));
}

export function createGestureJudge(type) {
  let heldSince = null;
  let closed = false;
  let previousAt = null;

  function reset() {
    heldSince = null;
    closed = false;
    previousAt = null;
  }

  function hold(active, now, target) {
    if (!active) {
      heldSince = null;
      return 0;
    }
    heldSince ??= now;
    return Math.min(1, (now - heldSince) / target);
  }

  return {
    reset,
    update(face, now) {
      if (face.guide !== 'ready') {
        reset();
        return 0;
      }
      if (previousAt !== null && now - previousAt > 220) reset();
      previousAt = now;
      if (type === 'blink') {
        // 두 눈을 감은 상태를 확인한 뒤, 다시 떴을 때만 통과한다.
        if (closed) return face.blinkLeft < .25 && face.blinkRight < .25 ? 1 : .75;
        const progress = hold(face.blinkLeft > .5 && face.blinkRight > .5, now, 100);
        closed = progress === 1;
        return progress * .75;
      }
      if (type === 'smile') return hold(face.smileLeft >= .30 && face.smileRight >= .30, now, 250);
      return hold(type === 'turn-left' ? face.yaw < .34 : face.yaw > .66, now, 150);
    },
  };
}
