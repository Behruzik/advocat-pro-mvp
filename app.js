import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth, createUserWithEmailAndPassword, signInWithEmailAndPassword,
  onAuthStateChanged, signOut
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getFirestore, doc, setDoc, getDoc, addDoc, updateDoc, collection,
  query, where, onSnapshot, serverTimestamp, runTransaction, getDocs
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

let currentUser = null;
let currentProfile = null;
let allLawyers = [];
let myClients = [];
let myCases = [];
let activeChatId = null;
let activePeerUid = null;
let unsubMessages = null;

// WebRTC state
let pc = null;
let localStream = null;
let activeCallId = null;
const rtcConfig = { iceServers: [{ urls: "stun:stun.l.google.com:19302" }] };

const $ = (id) => document.getElementById(id);

// --- AUTH UI ---
let isRegisterMode = false;
$("tab-login").onclick = () => {
  isRegisterMode = false;
  $("tab-login").classList.add("active");
  $("tab-reg").classList.remove("active");
  $("reg-fields").classList.add("hidden");
  $("auth-submit").textContent = "Войти";
};
$("tab-reg").onclick = () => {
  isRegisterMode = true;
  $("tab-reg").classList.add("active");
  $("tab-login").classList.remove("active");
  $("reg-fields").classList.remove("hidden");
  $("auth-submit").textContent = "Зарегистрироваться";
};
$("reg-role").onchange = (e) => {
  $("lawyer-only-fields").classList.toggle("hidden", e.target.value !== "lawyer");
};

// Генерация ADV-000001
async function generateAdvocatId() {
  const counterRef = doc(db, "meta", "counters");
  const nextNum = await runTransaction(db, async (tx) => {
    const snap = await tx.get(counterRef);
    const val = (snap.exists() ? snap.data().lawyers || 0 : 0) + 1;
    tx.set(counterRef, { lawyers: val }, { merge: true });
    return val;
  });
  return "ADV-" + String(nextNum).padStart(6, "0");
}

$("auth-form").onsubmit = async (e) => {
  e.preventDefault();
  $("auth-error").textContent = "";
  const email = $("auth-email").value.trim();
  const pass = $("auth-pass").value;

  try {
    if (!isRegisterMode) {
      await signInWithEmailAndPassword(auth, email, pass);
    } else {
      const role = $("reg-role").value;
      const fullName = $("reg-name").value.trim() || email;
      const cred = await createUserWithEmailAndPassword(auth, email, pass);
      const profile = {
        uid: cred.user.uid,
        email,
        role,
        fullName,
        createdAt: serverTimestamp()
      };
      if (role === "lawyer") {
        profile.advocatId = await generateAdvocatId();
        profile.login = "@" + ($("reg-login").value.trim().replace(/^@/, "") || "lawyer_" + Date.now().toString().slice(-4));
        profile.region = $("reg-region").value.trim() || "Узбекистан";
        profile.specialty = $("reg-spec").value.trim() || "Общая практика";
      }
      await setDoc(doc(db, "users", cred.user.uid), profile);
    }
  } catch (err) {
    $("auth-error").textContent = err.message;
  }
};

$("logout-btn").onclick = () => signOut(auth);

// --- INIT SESSION ---
onAuthStateChanged(auth, async (user) => {
  if (!user) {
    currentUser = null;
    $("auth-view").classList.remove("hidden");
    $("app-view").classList.add("hidden");
    return;
  }
  currentUser = user;
  const snap = await getDoc(doc(db, "users", user.uid));
  currentProfile = snap.data() || { uid: user.uid, email: user.email, role: "lawyer", fullName: user.email };

  $("auth-view").classList.add("hidden");
  $("app-view").classList.remove("hidden");
  setupNavigation();
  startListeners();
});

function setupNavigation() {
  const nav = $("nav-menu");
  nav.innerHTML = "";
  const isClient = currentProfile.role === "client";

  $("user-badge").textContent = isClient
    ? `Клиент: ${currentProfile.fullName}`
    : `${currentProfile.advocatId || "ADV"} • ${currentProfile.fullName}`;

  const items = isClient
    ? [{ id: "sec-client-portal", label: "Мой кабинет" }]
    : [
        { id: "sec-dashboard", label: "Панель управления" },
        { id: "sec-cases", label: "Клиенты и дела" },
        { id: "sec-calendar", label: "Календарь и сроки" },
        { id: "sec-connect", label: "Connect (Чаты / Звонки)" }
      ];

  items.forEach((item, idx) => {
    const btn = document.createElement("button");
    btn.className = "nav-btn" + (idx === 0 ? " active" : "");
    btn.textContent = item.label;
    btn.onclick = () => {
      document.querySelectorAll(".nav-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      document.querySelectorAll(".section").forEach((s) => s.classList.add("hidden"));
      $(item.id).classList.remove("hidden");
    };
    nav.appendChild(btn);
  });

  document.querySelectorAll(".section").forEach((s) => s.classList.add("hidden"));
  $(items[0].id).classList.remove("hidden");

  if (!isClient) {
    $("my-profile-info").textContent =
      `ID: ${currentProfile.advocatId} | Логин: ${currentProfile.login} | Регион: ${currentProfile.region} | Специализация: ${currentProfile.specialty}`;
  }
}

// --- DATA LISTENERS ---
function startListeners() {
  const uid = currentUser.uid;

  // Входящие звонки
  onSnapshot(query(collection(db, "calls"), where("calleeUid", "==", uid), where("status", "==", "ringing")), (snap) => {
    if (snap.empty) {
      $("incoming-call-bar").classList.add("hidden");
      return;
    }
    const callDoc = snap.docs[0];
    const data = callDoc.data();
    $("incoming-call-text").textContent = `Входящий ${data.mode === "video" ? "видео" : "аудио"}звонок от ${data.callerName || "коллеги"}`;
    $("incoming-call-bar").classList.remove("hidden");

    $("accept-call-btn").onclick = () => answerCall(callDoc.id, data);
    $("decline-call-btn").onclick = () => updateDoc(doc(db, "calls", callDoc.id), { status: "declined" });
  });

  if (currentProfile.role === "client") {
    initClientPortal();
    return;
  }

  // Каталог адвокатов
  onSnapshot(query(collection(db, "users"), where("role", "==", "lawyer")), (snap) => {
    allLawyers = snap.docs.map((d) => d.data());
    renderDirectory();
  });

  // Мои клиенты
  onSnapshot(query(collection(db, "clients"), where("ownerUid", "==", uid)), (snap) => {
    myClients = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    $("st-clients").textContent = myClients.length;
    const sel = $("cs-client");
    sel.innerHTML = myClients.map((c) => `<option value="${c.id}">${c.fullName}</option>`).join("");
  });

  // Мои дела и совместные дела (memberUids содержит владельца и коллег)
  onSnapshot(query(collection(db, "cases"), where("memberUids", "array-contains", uid)), (snap) => {
    myCases = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    $("st-cases").textContent = myCases.length;
    $("tk-case").innerHTML = `<option value="">Без привязки к делу</option>` +
      myCases.map((c) => `<option value="${c.id}">${c.caseNumber} — ${c.title}</option>`).join("");
    renderCases();
  });

  // Задачи / Календарь
  onSnapshot(query(collection(db, "tasks"), where("ownerUid", "==", uid)), (snap) => {
    const tasks = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    $("st-tasks").textContent = tasks.filter((t) => !t.done).length;
    $("tasks-list").innerHTML = tasks.map((t) => `
      <div class="list-item row-between">
        <div>
          <strong>${t.title}</strong> <span class="muted">(${t.type})</span><br/>
          <span class="muted">Срок: ${t.dueDate}</span>
        </div>
        <button class="btn" onclick="toggleTask('${t.id}', ${!t.done})">${t.done ? "Выполнено ✓" : "Закрыть"}</button>
      </div>
    `).join("") || "<p class='muted'>Сроков пока нет</p>";
  });

  // Безопасные уведомления
  onSnapshot(query(collection(db, "notifications"), where("recipientUid", "==", uid)), (snap) => {
    const list = snap.docs.map((d) => d.data());
    $("st-notifs").textContent = list.length;
    $("notif-list").innerHTML = list.map((n) => `<div class="list-item">${n.text}</div>`).join("") || "<p class='muted'>Нет уведомлений</p>";
  });

  // Чаты Connect
  onSnapshot(query(collection(db, "chats"), where("memberUids", "array-contains", uid)), (snap) => {
    const chats = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    renderChatTabs(chats, "chats-tabs", "messages-box");
  });
}

// --- КЛИЕНТЫ И ДЕЛА ---
$("client-form").onsubmit = async (e) => {
  e.preventDefault();
  const clientEmail = $("cl-email").value.trim().toLowerCase();
  let clientUid = null;

  if (clientEmail) {
    const uSnap = await getDocs(query(collection(db, "users"), where("email", "==", clientEmail)));
    if (!uSnap.empty) clientUid = uSnap.docs[0].id;
  }

  const clientRef = await addDoc(collection(db, "clients"), {
    ownerUid: currentUser.uid,
    clientUid,
    fullName: $("cl-name").value.trim(),
    phone: $("cl-phone").value.trim(),
    email: clientEmail,
    contract: $("cl-contract").value.trim(),
    amount: Number($("cl-amount").value || 0),
    createdAt: serverTimestamp()
  });

  // Если клиент уже зарегистрирован, создаём общий чат адвокат-клиент
  if (clientUid) {
    await addDoc(collection(db, "chats"), {
      type: "client",
      title: `Клиент: ${$("cl-name").value.trim()}`,
      memberUids: [currentUser.uid, clientUid],
      clientId: clientRef.id,
      updatedAt: serverTimestamp()
    });
  }
  e.target.reset();
};

$("case-form").onsubmit = async (e) => {
  e.preventDefault();
  const clientId = $("cs-client").value;
  const clientObj = myClients.find((c) => c.id === clientId);
  const collabRaw = $("cs-collab").value.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
  const collabUids = allLawyers.filter((l) => collabRaw.includes(l.advocatId)).map((l) => l.uid);

  const memberUids = Array.from(new Set([currentUser.uid, ...collabUids]));

  await addDoc(collection(db, "cases"), {
    ownerUid: currentUser.uid,
    clientId,
    clientUid: clientObj?.clientUid || null,
    clientName: clientObj?.fullName || "Клиент",
    memberUids,
    caseNumber: $("cs-number").value.trim(),
    title: $("cs-title").value.trim(),
    category: $("cs-category").value,
    court: $("cs-court").value.trim(),
    status: "В производстве",
    createdAt: serverTimestamp()
  });

  await addDoc(collection(db, "notifications"), {
    recipientUid: currentUser.uid,
    text: `Создано новое дело (${$("cs-category").value}). Проверьте процессуальные сроки в кабинете.`,
    createdAt: serverTimestamp()
  });

  e.target.reset();
};

function renderCases() {
  $("cases-list").innerHTML = myCases.map((c) => `
    <div class="list-item row-between">
      <div>
        <strong>${c.caseNumber} — ${c.title}</strong><br/>
        <span class="muted">Клиент: ${c.clientName} | ${c.category} | Суд: ${c.court || "-"} | Статус: <b>${c.status}</b></span>
      </div>
      <select style="width:auto;margin:0" onchange="updateCaseStatus('${c.id}', this.value)">
        <option ${c.status === "В производстве" ? "selected" : ""}>В производстве</option>
        <option ${c.status === "Назначено заседание" ? "selected" : ""}>Назначено заседание</option>
        <option ${c.status === "Апелляция" ? "selected" : ""}>Апелляция</option>
        <option ${c.status === "Завершено" ? "selected" : ""}>Завершено</option>
      </select>
    </div>
  `).join("") || "<p class='muted'>Дел пока нет</p>";
}

window.updateCaseStatus = async (caseId, status) => {
  await updateDoc(doc(db, "cases", caseId), { status });
};

// --- КАЛЕНДАРЬ ---
$("task-form").onsubmit = async (e) => {
  e.preventDefault();
  const title = $("tk-title").value.trim();
  const type = $("tk-type").value;
  const dueDate = $("tk-date").value.replace("T", " ");

  await addDoc(collection(db, "tasks"), {
    ownerUid: currentUser.uid,
    caseId: $("tk-case").value || null,
    title,
    type,
    dueDate,
    done: false,
    createdAt: serverTimestamp()
  });

  // Безопасное уведомление без ФИО клиента и деталей
  await addDoc(collection(db, "notifications"), {
    recipientUid: currentUser.uid,
    text: `Напоминание запланировано: ${type} на ${dueDate}. Подробности в защищённом кабинете.`,
    createdAt: serverTimestamp()
  });

  e.target.reset();
};

window.toggleTask = async (id, done) => {
  await updateDoc(doc(db, "tasks", id), { done });
};

// --- CONNECT: КАТАЛОГ И ЧАТЫ ---
$("dir-search").oninput = renderDirectory;

function renderDirectory() {
  const q = $("dir-search").value.trim().toLowerCase();
  const filtered = allLawyers.filter((l) =>
    l.uid !== currentUser.uid &&
    (!q || [l.fullName, l.advocatId, l.login, l.region, l.specialty].join(" ").toLowerCase().includes(q))
  );

  $("directory-list").innerHTML = filtered.map((l) => `
    <div class="list-item row-between">
      <div>
        <strong>${l.fullName}</strong> <span class="muted">(${l.advocatId} / ${l.login})</span><br/>
        <span class="muted">${l.region} • ${l.specialty}</span>
      </div>
      <button class="btn" onclick="openDirectChat('${l.uid}', '${l.fullName}')">Чат</button>
    </div>
  `).join("") || "<p class='muted'>Коллеги не найдены</p>";
}

window.openDirectChat = async (peerUid, peerName) => {
  const pair = [currentUser.uid, peerUid].sort();
  const chatId = `dm_${pair[0]}_${pair[1]}`;
  await setDoc(doc(db, "chats", chatId), {
    type: "direct",
    title: peerName,
    memberUids: pair,
    updatedAt: serverTimestamp()
  }, { merge: true });
  selectChat(chatId, peerName, peerUid, "messages-box");
};

$("group-form").onsubmit = async (e) => {
  e.preventDefault();
  const ids = $("grp-members").value.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
  const uids = allLawyers.filter((l) => ids.includes(l.advocatId)).map((l) => l.uid);
  const memberUids = Array.from(new Set([currentUser.uid, ...uids]));

  const ref = await addDoc(collection(db, "chats"), {
    type: "group",
    title: $("grp-title").value.trim(),
    memberUids,
    updatedAt: serverTimestamp()
  });
  e.target.reset();
  selectChat(ref.id, $("grp-title").value.trim(), null, "messages-box");
};

function renderChatTabs(chats, containerId, boxId) {
  const box = $(containerId);
  box.innerHTML = chats.map((c) => {
    const peer = c.type === "direct" ? c.memberUids.find((u) => u !== currentUser.uid) : null;
    return `<button class="chat-pill ${c.id === activeChatId ? "active" : ""}"
      onclick="selectChat('${c.id}', '${c.title.replace(/'/g, "")}', ${peer ? `'${peer}'` : "null"}, '${boxId}')">
      ${c.type === "group" ? "👥 " : ""}${c.title}
    </button>`;
  }).join("");
}

window.selectChat = (chatId, title, peerUid, boxId) => {
  activeChatId = chatId;
  activePeerUid = peerUid;
  if ($("active-chat-title")) $("active-chat-title").textContent = title;
  if ($("call-controls")) $("call-controls").classList.toggle("hidden", !peerUid);

  if (unsubMessages) unsubMessages();
  const msgArea = $(boxId);

  unsubMessages = onSnapshot(collection(db, "chats", chatId, "messages"), (snap) => {
    const msgs = snap.docs.map((d) => d.data()).sort((a, b) => (a.ts || 0) - (b.ts || 0));
    msgArea.innerHTML = msgs.map((m) => `
      <div class="msg ${m.senderUid === currentUser.uid ? "mine" : ""}">
        <div class="meta">${m.senderName}</div>
        <div>${m.text}</div>
      </div>
    `).join("");
    msgArea.scrollTop = msgArea.scrollHeight;
  });
};

$("msg-form").onsubmit = async (e) => {
  e.preventDefault();
  const text = $("msg-input").value.trim();
  if (!text || !activeChatId) return;
  $("msg-input").value = "";
  await addDoc(collection(db, "chats", activeChatId, "messages"), {
    senderUid: currentUser.uid,
    senderName: currentProfile.fullName,
    text,
    ts: Date.now()
  });
};

// --- КАБИНЕТ КЛИЕНТА ---
function initClientPortal() {
  const uid = currentUser.uid;
  onSnapshot(query(collection(db, "cases"), where("clientUid", "==", uid)), (snap) => {
    const list = snap.docs.map((d) => d.data());
    $("client-cases-list").innerHTML = list.map((c) => `
      <div class="list-item">
        <strong>${c.caseNumber} — ${c.title}</strong><br/>
        <span class="muted">Категория: ${c.category} | Суд: ${c.court || "-"} | Статус: <b>${c.status}</b></span>
      </div>
    `).join("") || "<p class='muted'>Адвокат ещё не привязал ваши дела (убедитесь, что указан ваш email в карточке клиента).</p>";
  });

  onSnapshot(query(collection(db, "chats"), where("memberUids", "array-contains", uid)), (snap) => {
    const chats = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    renderChatTabs(chats, "client-chats-list", "client-messages-box");
    if (chats.length && !activeChatId) {
      selectChat(chats[0].id, chats[0].title, null, "client-messages-box");
    }
  });

  $("client-msg-form").onsubmit = async (e) => {
    e.preventDefault();
    const text = $("client-msg-input").value.trim();
    if (!text || !activeChatId) return;
    $("client-msg-input").value = "";
    await addDoc(collection(db, "chats", activeChatId, "messages"), {
      senderUid: currentUser.uid,
      senderName: currentProfile.fullName,
      text,
      ts: Date.now()
    });
  };
}

// --- WEBRTC ЗВОНКИ 1-НА-1 ---
$("start-audio-btn").onclick = () => startCall("audio");
$("start-video-btn").onclick = () => startCall("video");
$("hangup-call-btn").onclick = endCall;

async function startCall(mode) {
  if (!activePeerUid) return;
  $("active-call-panel").classList.remove("hidden");
  $("call-status-label").textContent = "Вызов...";

  localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: mode === "video" });
  $("local-video").srcObject = localStream;

  pc = new RTCPeerConnection(rtcConfig);
  localStream.getTracks().forEach((t) => pc.addTrack(t, localStream));
  pc.ontrack = (e) => { $("remote-video").srcObject = e.streams[0]; };

  const callRef = await addDoc(collection(db, "calls"), {
    callerUid: currentUser.uid,
    callerName: currentProfile.fullName,
    calleeUid: activePeerUid,
    mode,
    status: "ringing"
  });
  activeCallId = callRef.id;

  pc.onicecandidate = (e) => {
    if (e.candidate) addDoc(collection(db, "calls", activeCallId, "callerCandidates"), e.candidate.toJSON());
  };

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await updateDoc(callRef, { offer: { type: offer.type, sdp: offer.sdp } });

  onSnapshot(callRef, async (snap) => {
    const data = snap.data();
    if (!data) return;
    if (data.answer && !pc.currentRemoteDescription) {
      $("call-status-label").textContent = "Идёт разговор";
      await pc.setRemoteDescription(new RTCSessionDescription(data.answer));
    }
    if (data.status === "ended" || data.status === "declined") endCall(false);
  });

  onSnapshot(collection(db, "calls", activeCallId, "calleeCandidates"), (snap) => {
    snap.docChanges().forEach((ch) => {
      if (ch.type === "added") pc.addIceCandidate(new RTCIceCandidate(ch.doc.data()));
    });
  });
}

async function answerCall(callId, data) {
  activeCallId = callId;
  $("incoming-call-bar").classList.add("hidden");
  $("active-call-panel").classList.remove("hidden");
  $("call-status-label").textContent = "Идёт разговор";

  localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: data.mode === "video" });
  $("local-video").srcObject = localStream;

  pc = new RTCPeerConnection(rtcConfig);
  localStream.getTracks().forEach((t) => pc.addTrack(t, localStream));
  pc.ontrack = (e) => { $("remote-video").srcObject = e.streams[0]; };

  pc.onicecandidate = (e) => {
    if (e.candidate) addDoc(collection(db, "calls", callId, "calleeCandidates"), e.candidate.toJSON());
  };

  await pc.setRemoteDescription(new RTCSessionDescription(data.offer));
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  await updateDoc(doc(db, "calls", callId), {
    answer: { type: answer.type, sdp: answer.sdp },
    status: "active"
  });

  onSnapshot(collection(db, "calls", callId, "callerCandidates"), (snap) => {
    snap.docChanges().forEach((ch) => {
      if (ch.type === "added") pc.addIceCandidate(new RTCIceCandidate(ch.doc.data()));
    });
  });
  onSnapshot(doc(db, "calls", callId), (snap) => {
    if (snap.data()?.status === "ended") endCall(false);
  });
}

async function endCall(notifyRemote = true) {
  if (notifyRemote && activeCallId) {
    await updateDoc(doc(db, "calls", activeCallId), { status: "ended" }).catch(() => {});
  }
  if (localStream) localStream.getTracks().forEach((t) => t.stop());
  if (pc) pc.close();
  localStream = null;
  pc = null;
  activeCallId = null;
  $("active-call-panel").classList.add("hidden");
  $("incoming-call-bar").classList.add("hidden");
}
