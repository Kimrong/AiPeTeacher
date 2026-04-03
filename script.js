import { initializeApp } from "https://www.gstatic.com/firebasejs/10.8.1/firebase-app.js";
import { getFirestore, collection, addDoc, getDocs, query, orderBy, limit } from "https://www.gstatic.com/firebasejs/10.8.1/firebase-firestore.js";
import { PoseLandmarker, FilesetResolver, DrawingUtils } from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.3/vision_bundle.mjs";

const firebaseConfig = {
  apiKey: "AIzaSyByBrCX8XYzc-5QEz6QP-czZEIepuHResg",
  authDomain: "aipeteacher.firebaseapp.com",
  projectId: "aipeteacher",
  storageBucket: "aipeteacher.firebasestorage.app",
  messagingSenderId: "706744065368",
  appId: "1:706744065368:web:481123473cab046c16592d"
};
const app = initializeApp(firebaseConfig);
const db = getFirestore(app);

// =====================================================================
// ★ 스쿼트 판정 기준 (여기서 각도를 수정하세요!) ★
// 숫자가 커질수록(180에 가까울수록) 펴진 상태, 작아질수록 굽혀진 상태입니다.
// =====================================================================
const STAND_ANGLE = 150; // 일어섰을 때 인정되는 최소 각도 (기존 150 -> 140으로 완화. 이 각도 이상 펴면 1개 인정)
const SQUAT_ANGLE = 115; // 앉았을 때 인정되는 최대 각도 (기존 100 -> 110으로 완화. 이 각도 이하로 앉아야 진행도가 찹니다)
const BOWING_LIMIT = 70; // 상체가 너무 기울어졌는지(인사하듯) 판단하는 고관절 각도 기준. 이 이하면 조언 발생.
// =====================================================================

let poseLandmarker;
let video = document.getElementById("webcam");
let activePage = "test-page";
let webcamActive = false;
let selectedCamId = null;

// 관절 사이의 각도를 구하는 함수
function getAngle(p1, p2, p3) {
  const radians = Math.atan2(p3.y - p2.y, p3.x - p2.x) - Math.atan2(p1.y - p2.y, p1.x - p2.x);
  let angle = Math.abs(radians * 180.0 / Math.PI);
  if (angle > 180.0) angle = 360 - angle;
  return angle;
}

// 텍스트 보안 필터링
const sanitize = (str) => {
  if (!str) return "";
  return str.replace(/[^a-zA-Z0-9가-힣ㄱ-ㅎㅏ-ㅣ\s]/g, '').trim();
};

class ExerciseSession {
  constructor() { this.reset(); }
  reset() { 
    this.count = 0; 
    this.progress = 0; 
    this.stage = 'up'; 
    this.feedback = ''; // UI에 표시될 조언 텍스트
  }
  
  isValid(lm) {
    if(!lm) return false;
    const essentialPoints = [23, 24, 25, 26, 27, 28]; 
    const visibilitySum = essentialPoints.reduce((sum, i) => sum + (lm[i].visibility !== undefined ? lm[i].visibility : 1), 0);
    const avgVisibility = visibilitySum / essentialPoints.length;
    const bodyHeight = Math.abs(lm[0].y - lm[27].y);
    return avgVisibility > 0.4 && bodyHeight > 0.2; 
  }

  update(lm) {
    if(!this.isValid(lm)) {
      this.feedback = "전신이 카메라에 보이도록 서주세요.";
      return;
    }

    // 무릎 각도 (스쿼트 판단)
    const leftKneeAngle = getAngle(lm[23], lm[25], lm[27]);
    const rightKneeAngle = getAngle(lm[24], lm[26], lm[28]);
    const a = (leftKneeAngle + rightKneeAngle) / 2;

    // 고관절 각도 (어깨-골반-무릎) : 상체가 얼마나 펴져 있는지 판단
    const leftHipAngle = getAngle(lm[11], lm[23], lm[25]);
    const rightHipAngle = getAngle(lm[12], lm[24], lm[26]);
    const hipAngle = (leftHipAngle + rightHipAngle) / 2;

    this.feedback = ""; // 기본적으로 초기화

    // 상체 기울임 경고 (무릎은 안굽혔는데 인사하듯 고관절만 접히는 경우)
    if (hipAngle < BOWING_LIMIT && a > SQUAT_ANGLE) {
      this.feedback = "가슴이 너무 앞으로 기울어졌습니다! 허리를 펴세요.";
    }

    if(this.stage === 'up') {
      // 내려가는 단계
      let p = (STAND_ANGLE + 20 - a) / (STAND_ANGLE + 20 - SQUAT_ANGLE) * 50; 
      this.progress = Math.max(0, Math.min(p, 50));
      
      if(this.progress >= 45 && a <= SQUAT_ANGLE) {
        this.stage = 'down';
      } else if (p > 10 && a > SQUAT_ANGLE && !this.feedback) {
        this.feedback = "조금 더 깊게 앉아주세요!";
      }

    } else {
      // 올라오는 단계
      let p = (a - SQUAT_ANGLE) / (STAND_ANGLE - SQUAT_ANGLE) * 50; 
      this.progress = 50 + Math.max(0, Math.min(p, 50));
      
      if(this.progress >= 95 && a >= STAND_ANGLE) { 
        this.count++; 
        this.stage = 'up'; 
        this.progress = 0; 
        this.feedback = "완벽한 자세입니다! 👍";
      } else if (p > 10 && a < STAND_ANGLE && !this.feedback) {
        this.feedback = "무릎을 완전히 펴면서 일어나주세요!";
      }
    }
  }
}

const sessions = { 
  practice: { p1: new ExerciseSession(), p2: new ExerciseSession() }, 
  exam: { p1: new ExerciseSession(), p2: new ExerciseSession() }, 
  rank: { p1: new ExerciseSession(), p2: new ExerciseSession() } 
};
let examHistory = [];

window.changePage = (id) => {
  document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
  document.getElementById(id).classList.add('active');
  const btn = Array.from(document.querySelectorAll('.nav-btn')).find(b => b.getAttribute('onclick').includes(id));
  if(btn) btn.classList.add('active');
  activePage = id;
  if(id === 'leaderboard-page') loadRanks();
};

window.openWebcam = async () => {
  const constraints = { video: selectedCamId ? { deviceId: { exact: selectedCamId } } : { width: 1280, height: 720 } };
  try {
    if (video.srcObject) { video.srcObject.getTracks().forEach(track => track.stop()); }
    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    video.srcObject = stream;
    video.onloadedmetadata = () => { video.play(); webcamActive = true; predictLoop(); };
    document.getElementById("dot-cam").classList.add("on");
  } catch (e) { alert("카메라 접근 권한을 허용해주세요."); }
};

function assignPoses(landmarksList) {
  if (!landmarksList || landmarksList.length === 0) return { p1: null, p2: null };
  if (landmarksList.length === 1) return { p1: landmarksList[0], p2: null };
  
  const getCenterX = (lm) => (lm[23].x + lm[24].x) / 2;
  landmarksList.sort((a, b) => getCenterX(b) - getCenterX(a));
  return { p1: landmarksList[0], p2: landmarksList[1] };
}

async function predictLoop() {
  if (!webcamActive || video.videoWidth === 0) { requestAnimationFrame(predictLoop); return; }
  const results = poseLandmarker.detectForVideo(video, performance.now());
  const canvas = document.querySelector(`#${activePage} canvas`);
  if (!canvas) { requestAnimationFrame(predictLoop); return; }

  const ctx = canvas.getContext("2d");
  canvas.width = video.videoWidth; canvas.height = video.videoHeight;

  ctx.save(); ctx.clearRect(0,0, canvas.width, canvas.height); ctx.scale(-1, 1); ctx.translate(-canvas.width, 0);
  if (video.readyState >= 2) ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

  if (results.landmarks && results.landmarks.length > 0) {
    document.getElementById("dot-pose").classList.add("on");
    document.querySelectorAll('.nav-btn').forEach(b => b.disabled = false);
    
    const assigned = assignPoses(results.landmarks);
    
    const dUtils = new DrawingUtils(ctx);
    if(assigned.p1) dUtils.drawConnectors(assigned.p1, PoseLandmarker.POSE_CONNECTIONS, {color: '#2ed573', lineWidth: 4});
    if(assigned.p2) dUtils.drawConnectors(assigned.p2, PoseLandmarker.POSE_CONNECTIONS, {color: '#ffa502', lineWidth: 4});

    if (activePage === 'practice-page') {
      sessions.practice.p1.update(assigned.p1); sessions.practice.p2.update(assigned.p2);
    }
    if (activePage === 'exam-page' && isExamRunning) {
      sessions.exam.p1.update(assigned.p1); sessions.exam.p2.update(assigned.p2);
    }
    if (activePage === 'rank-page' && isRankRunning) {
      sessions.rank.p1.update(assigned.p1); sessions.rank.p2.update(assigned.p2);
    }
    syncUI();
  } else {
    document.getElementById("dot-pose").classList.remove("on");
  }
  ctx.restore();
  requestAnimationFrame(predictLoop);
}

// UI 업데이트 및 피드백 텍스트 렌더링
function syncUI() {
  const update = (m) => {
    // 1P 업데이트
    const c1 = document.getElementById(`${m}-count-p1`), f1 = document.getElementById(`${m}-fill-p1`), fb1 = document.getElementById(`${m}-feedback-p1`);
    if(c1) c1.innerText = sessions[m].p1.count;
    if(f1) f1.style.width = sessions[m].p1.progress + "%";
    if(fb1) fb1.innerText = sessions[m].p1.feedback;
    
    // 2P 업데이트
    const c2 = document.getElementById(`${m}-count-p2`), f2 = document.getElementById(`${m}-fill-p2`), fb2 = document.getElementById(`${m}-feedback-p2`);
    if(c2) c2.innerText = sessions[m].p2.count;
    if(f2) f2.style.width = sessions[m].p2.progress + "%";
    if(fb2) fb2.innerText = sessions[m].p2.feedback;
  };
  ['practice', 'exam', 'rank'].forEach(update);
}

// [시험 관리]
let isExamRunning = false, examInt;
window.startExam = () => {
  sessions.exam.p1.reset(); sessions.exam.p2.reset(); syncUI();
  isExamRunning = true;
  let left = parseInt(document.getElementById("exam-time").value);
  document.getElementById("exam-start-btn").style.display = "none";
  document.getElementById("exam-stop-btn").style.display = "inline-block";
  document.getElementById("exam-timer-val").innerText = left;
  examInt = setInterval(() => {
    left--; document.getElementById("exam-timer-val").innerText = left;
    if(left <= 0) stopExam();
  }, 1000);
};

window.stopExam = () => {
  clearInterval(examInt); isExamRunning = false;
  document.getElementById("exam-start-btn").style.display = "inline-block";
  document.getElementById("exam-stop-btn").style.display = "none";
  
  if(confirm("시험 측정이 종료되었습니다. 기록을 저장하시겠습니까?")) {
    const num1 = prompt(`[1P 초록색] 학생의 번호를 입력하세요 (측정 기록: ${sessions.exam.p1.count}개)\n(취소를 누르면 저장하지 않습니다)`);
    if(num1) {
      const name1 = prompt("[1P 초록색] 학생의 이름을 입력하세요");
      if(name1) examHistory.push({ num: sanitize(num1), name: sanitize(name1), count: sessions.exam.p1.count });
    }
    
    const num2 = prompt(`[2P 주황색] 학생의 번호를 입력하세요 (측정 기록: ${sessions.exam.p2.count}개)\n(취소를 누르면 저장하지 않습니다)`);
    if(num2) {
      const name2 = prompt("[2P 주황색] 학생의 이름을 입력하세요");
      if(name2) examHistory.push({ num: sanitize(num2), name: sanitize(name2), count: sessions.exam.p2.count });
    }
    
    renderExamTable();
    sessions.exam.p1.reset(); sessions.exam.p2.reset(); syncUI();
  }
};

function renderExamTable() {
  const tbody = document.getElementById("exam-tbody");
  tbody.innerHTML = examHistory.map((item, index) => `
    <tr><td>${item.num}</td><td>${item.name}</td><td>${item.count}</td>
    <td><button class="btn btn-main btn-small" onclick="editExam(${index})">수정</button>
    <button class="btn btn-danger btn-small" onclick="deleteExam(${index})">삭제</button></td></tr>`).join("");
}

window.editExam = (idx) => {
  const item = examHistory[idx];
  const newNum = prompt("수정할 번호를 입력하세요", item.num); if(newNum === null) return;
  const newName = prompt("수정할 이름을 입력하세요", item.name); if(newName === null) return;
  const newCount = prompt("수정할 횟수를 입력하세요", item.count); if(newCount === null) return;
  examHistory[idx] = { num: sanitize(newNum), name: sanitize(newName), count: parseInt(newCount) || 0 };
  renderExamTable();
};

window.deleteExam = (idx) => { if(confirm("삭제하시겠습니까?")) { examHistory.splice(idx, 1); renderExamTable(); } };
window.resetExamHistory = () => { if(examHistory.length === 0) return alert("삭제할 기록이 없습니다."); if(confirm("모든 기록을 초기화하시겠습니까?")) { examHistory = []; renderExamTable(); } };

window.downloadExamExcel = () => {
  let csv = "\ufeff번호,이름,횟수\n" + examHistory.map(r => `${r.num},${r.name},${r.count}`).join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob);
  a.download = (sanitize(document.getElementById("exam-file-title").value) || "시험결과") + ".csv";
  a.click();
};

// [랭킹전 관리]
let isRankRunning = false, rankInt;
window.startRank = () => {
  sessions.rank.p1.reset(); sessions.rank.p2.reset(); syncUI();
  
  // 폼 버튼 초기화
  document.getElementById("btn-save-p1").disabled = false; document.getElementById("btn-save-p1").innerText = "1P 기록 등록하기";
  document.getElementById("btn-save-p2").disabled = false; document.getElementById("btn-save-p2").innerText = "2P 기록 등록하기";
  
  isRankRunning = true;
  let left = 60; 
  document.getElementById("rank-start-btn").style.display = "none";
  document.getElementById("rank-stop-btn").style.display = "inline-block";
  document.getElementById("rank-timer-val").innerText = left;
  rankInt = setInterval(() => {
    left--; document.getElementById("rank-timer-val").innerText = left;
    if(left <= 0) stopRank();
  }, 1000);
};

window.stopRank = () => { 
  clearInterval(rankInt); isRankRunning = false; 
  document.getElementById("rank-start-btn").style.display = "inline-block";
  document.getElementById("rank-stop-btn").style.display = "none";
  document.getElementById("rank-form").style.display = "flex"; 
};

window.closeRankForm = () => {
  document.getElementById("rank-form").style.display = "none";
  changePage('leaderboard-page');
}

// ★ 개선 3: 개별 플레이어 랭킹 등록
window.saveToFirebase = async (player) => { // 'p1' 또는 'p2' 인자를 받음
  const exercise = document.getElementById("sel-rank").value;
  const dateStr = new Date().toISOString();

  const n = sanitize(document.getElementById(`r-name-${player}`).value);
  const s = sanitize(document.getElementById(`r-school-${player}`).value);
  const g = sanitize(document.getElementById(`r-grade-${player}`).value);
  const score = sessions.rank[player].count;

  if (!n) return alert(`[${player.toUpperCase()}] 이름을 입력해야 등록할 수 있습니다.`);
  if (!s || !g) return alert(`[${player.toUpperCase()}] 학교와 학년을 모두 입력해야 등록할 수 있습니다.`);
  if (score <= 0) return alert(`[${player.toUpperCase()}] 기록이 0개입니다. 0개인 기록은 랭킹에 등록할 수 없습니다.`);
  
  try {
    await addDoc(collection(db, "ranks"), { school: s, grade: g, name: n, score: score, exercise: exercise, date: dateStr });
    alert(`[${player.toUpperCase()}] ${n} 학생의 기록이 등록되었습니다!`);
    
    // 등록 완료된 버튼 비활성화 및 텍스트 변경
    const btn = document.getElementById(`btn-save-${player}`);
    btn.disabled = true;
    btn.innerText = "등록 완료 ✓";
    
    // 인풋창 비우기
    document.getElementById(`r-name-${player}`).value = "";
    document.getElementById(`r-school-${player}`).value = "";
    document.getElementById(`r-grade-${player}`).value = "";
  } catch(e) {
    alert("데이터베이스 등록 중 오류가 발생했습니다.");
    console.error(e);
  }
};

window.loadRanks = async () => {
  const filter = document.getElementById("leaderboard-filter").value;
  const search = sanitize(document.getElementById("search-q").value);
  const rows = document.getElementById("rank-rows");
  rows.innerHTML = "<tr><td colspan='6'>데이터 불러오는 중...</td></tr>";

  try {
    let q = query(collection(db, "ranks"), orderBy("score", "desc"), limit(100));
    const snap = await getDocs(q);
    let data = [];
    snap.forEach(doc => data.push(doc.data()));

    data = data.filter(d => d.exercise === filter);
    if(search) data = data.filter(d => d.school && d.school.includes(search));
    data = data.slice(0, 20);

    rows.innerHTML = data.map((d, i) => {
      const dateStr = d.date ? new Date(d.date).toLocaleDateString() : '';
      return `<tr><td>${i+1}</td><td>${d.school || ''}</td><td>${d.grade || ''}</td><td>${d.name}</td><td>${d.score}회</td><td>${dateStr}</td></tr>`;
    }).join("");
    
    if(data.length === 0) rows.innerHTML = "<tr><td colspan='6'>기록이 없습니다.</td></tr>";
  } catch (e) {
    console.error(e);
    rows.innerHTML = "<tr><td colspan='6'>로딩 실패. 네트워크를 확인해주세요.</td></tr>";
  }
};

const init = async () => {
  const vision = await FilesetResolver.forVisionTasks("https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.3/wasm");
  poseLandmarker = await PoseLandmarker.createFromOptions(vision, {
    baseOptions: { modelAssetPath: `https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task`, delegate: "GPU" },
    runningMode: "VIDEO", numPoses: 2 
  });
  const devs = await navigator.mediaDevices.enumerateDevices();
  const cams = devs.filter(d => d.kind === 'videoinput');
  const camSelect = document.getElementById("cam-select");
  camSelect.innerHTML = cams.map(c => `<option value="${c.deviceId}">${c.label || '카메라 ' + c.deviceId.substring(0,5)}</option>`).join('');
  
  camSelect.addEventListener("change", (e) => {
    selectedCamId = e.target.value;
    if(webcamActive) openWebcam();
  });
};

init();
window.resetData = (m) => { sessions[m].p1.reset(); sessions[m].p2.reset(); syncUI(); };