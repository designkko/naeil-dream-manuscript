import { initializeApp, getApps, deleteApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getFirestore,
  collection,
  doc,
  getDoc,
  getDocs,
  addDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  query,
  where,
  orderBy,
  writeBatch
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

const DEFAULT_EDITOR_PASSWORD = "dream2026";
const LS_FB_KEY = "td_firebase_config";
const SS_SESSION_KEY = "td_unlocked_session";

const state = {
  db: null,
  connected: false,
  session: loadLocalSession(),
  issues: [],
  currentIssueId: null,
  currentIssue: null,
  articles: [],
  currentArticle: null,
  pendingUnlockArticle: null,
  editingIssueId: null,
  isDirty: false,
};

const el = (id) => document.getElementById(id);

function loadLocalSession() {
  try {
    const raw = sessionStorage.getItem(SS_SESSION_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        editor: Boolean(parsed.editor),
        articles: Array.isArray(parsed.articles) ? parsed.articles : [],
      };
    }
  } catch {}
  return { editor: false, articles: [] };
}

function saveLocalSession() {
  sessionStorage.setItem(SS_SESSION_KEY, JSON.stringify(state.session));
}

// Toast
let toastTimer = null;
function showToast(msg) {
  const toast = el("toast");
  toast.textContent = msg;
  toast.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.add("hidden"), 2600);
}

// Modal helpers
function openModal(modalId) {
  el(modalId).classList.remove("hidden");
}

function closeAllModals() {
  document.querySelectorAll(".modal").forEach((m) => m.classList.add("hidden"));
}

document.querySelectorAll(".modal-close, .modal-backdrop").forEach((node) => {
  node.addEventListener("click", closeAllModals);
});

// Web Crypto password hashing (SHA-256 + random salt)
function randomHex(bytes = 16) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(text) {
  const data = new TextEncoder().encode(text);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hashBuffer), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function hashPassword(password, salt = null) {
  const s = salt || randomHex(16);
  const digest = await sha256Hex(`${s}:${password}`);
  return `${s}$${digest}`;
}

async function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes("$")) return false;
  const [salt, expected] = storedHash.split("$", 2);
  const digest = await sha256Hex(`${salt}:${password}`);
  return digest === expected;
}

// Character counter
function computeCounts(text) {
  const withSpaces = text.length;
  const withoutSpaces = text.replace(/[\s\r\n\t]/g, "").length;
  const lines = text.length === 0 ? 0 : text.split(/\r\n|\r|\n/).length;
  const pages200 = (withSpaces / 200).toFixed(1);
  return { withSpaces, withoutSpaces, lines, pages200 };
}

function updateCounterUI() {
  const text = el("artContentInput").value;
  const { withSpaces, withoutSpaces, lines, pages200 } = computeCounts(text);

  el("countWithSpaces").textContent = withSpaces.toLocaleString();
  el("countWithoutSpaces").textContent = withoutSpaces.toLocaleString();
  el("countManuscriptPages").textContent = `${pages200} 매`;
  el("countLines").textContent = `${lines.toLocaleString()} 줄`;

  const target = state.currentIssue?.target_chars || 0;
  const wrap = el("targetProgressWrap");
  if (target > 0) {
    wrap.classList.remove("hidden");
    const pct = Math.min(100, Math.round((withSpaces / target) * 100));
    el("targetCharsLabel").textContent = target.toLocaleString();
    el("targetPercentLabel").textContent = `${pct}%`;
    el("targetProgressBar").style.width = `${pct}%`;
    const diff = target - withSpaces;
    el("targetRemainText").textContent =
      diff >= 0
        ? `목표까지 ${diff.toLocaleString()}자 남았습니다.`
        : `목표보다 ${Math.abs(diff).toLocaleString()}자 초과했습니다.`;
  } else {
    wrap.classList.add("hidden");
  }
}

function setDirty(dirty) {
  state.isDirty = dirty;
  const label = el("saveStateText");
  if (dirty) {
    label.textContent = "수정됨 (저장 필요)";
    label.classList.add("unsaved");
  } else {
    label.textContent = "저장됨";
    label.classList.remove("unsaved");
  }
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Firebase config resolution
function getActiveFirebaseConfig() {
  try {
    const saved = localStorage.getItem(LS_FB_KEY);
    if (saved) {
      const parsed = JSON.parse(saved);
      if (parsed?.apiKey && parsed?.projectId) return parsed;
    }
  } catch {}

  const globalCfg = window.FIREBASE_CONFIG;
  if (globalCfg && globalCfg.apiKey && globalCfg.projectId) {
    return globalCfg;
  }
  return null;
}

function parseFirebaseConfigInput(rawText) {
  const cleaned = rawText.trim();
  try {
    const parsed = JSON.parse(cleaned);
    if (parsed?.apiKey && parsed?.projectId) return parsed;
  } catch {}

  // Extract key-value pairs from JS object literal snippet
  const keys = ["apiKey", "authDomain", "projectId", "storageBucket", "messagingSenderId", "appId", "measurementId"];
  const result = {};
  for (const k of keys) {
    const re = new RegExp(`${k}\\s*:\\s*["'\`]([^"'\`]+)["'\`]`);
    const m = cleaned.match(re);
    if (m) result[k] = m[1];
  }
  if (result.apiKey && result.projectId) return result;
  return null;
}

async function connectFirebase(cfg) {
  for (const existing of getApps()) {
    await deleteApp(existing);
  }
  const app = initializeApp(cfg);
  state.db = getFirestore(app);
  await ensureSeedData();
  state.connected = true;
  el("setupBanner").classList.add("hidden");
  el("fbStatusBadge").textContent = `Firebase: ${cfg.projectId}`;
  el("fbStatusBadge").style.background = "var(--success-soft)";
  el("fbStatusBadge").style.color = "var(--success)";
}

async function ensureSeedData() {
  const db = state.db;
  const now = new Date().toISOString();

  // Ensure editor password doc
  const editorRef = doc(db, "settings", "editor");
  const editorSnap = await getDoc(editorRef);
  if (!editorSnap.exists()) {
    await setDoc(editorRef, {
      password_hash: await hashPassword(DEFAULT_EDITOR_PASSWORD),
      updated_at: now,
    });
  }

  // Seed sample issue + article if no issues exist
  const issuesSnap = await getDocs(collection(db, "issues"));
  if (issuesSnap.empty) {
    const issueRef = await addDoc(collection(db, "issues"), {
      title: "제1호 (창간호)",
      description: "내일의꿈 창간호 원고 접수 공간입니다.",
      deadline: "2026-12-31",
      target_chars: 2000,
      sort_order: 1,
      created_at: now,
    });

    await addDoc(collection(db, "articles"), {
      issue_id: issueRef.id,
      title: "내일을 여는 이야기 (예시)",
      author_name: "홍길동",
      category: "커버스토리",
      content: "이 글은 예시 원고입니다. 암호(1234)를 입력하여 내용을 수정하거나 새 글을 등록해 보세요.",
      editor_note: "",
      status: "draft",
      password_hash: await hashPassword("1234"),
      created_at: now,
      updated_at: now,
    });
  }
}

// UI Session state
function renderSessionUI() {
  const isEditor = state.session.editor;
  el("editorBadge").classList.toggle("hidden", !isEditor);
  el("addIssueBtn").classList.toggle("hidden", !isEditor || !state.connected);
  el("editIssueBtn").classList.toggle("hidden", !isEditor);
  el("exportIssueBtn").classList.toggle("hidden", !isEditor);
  el("editorAuthBtn").textContent = isEditor ? "편집자 로그아웃" : "편집자 로그인";
}

// Load issues & articles
async function loadIssues(selectIssueId = null) {
  if (!state.connected) return;
  const qIssues = query(collection(state.db, "issues"), orderBy("sort_order", "asc"));
  const snap = await getDocs(qIssues);
  const allArticlesSnap = await getDocs(collection(state.db, "articles"));

  const countsByIssue = {};
  allArticlesSnap.forEach((d) => {
    const iid = d.data().issue_id;
    countsByIssue[iid] = (countsByIssue[iid] || 0) + 1;
  });

  state.issues = snap.docs.map((d) => ({
    id: d.id,
    ...d.data(),
    article_count: countsByIssue[d.id] || 0,
  }));

  const tabs = el("issueTabs");
  tabs.innerHTML = "";

  if (state.issues.length === 0) {
    state.currentIssueId = null;
    state.currentIssue = null;
    el("issueInfoCard").classList.add("hidden");
    el("articleList").innerHTML = "";
    el("emptyArticles").classList.add("hidden");
    return;
  }

  const targetId =
    selectIssueId && state.issues.some((i) => i.id === selectIssueId)
      ? selectIssueId
      : state.currentIssueId && state.issues.some((i) => i.id === state.currentIssueId)
      ? state.currentIssueId
      : state.issues[0].id;

  state.issues.forEach((issue) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `issue-tab ${issue.id === targetId ? "active" : ""}`;
    btn.textContent = `${issue.title} (${issue.article_count})`;
    btn.addEventListener("click", () => selectIssue(issue.id));
    tabs.appendChild(btn);
  });

  await selectIssue(targetId);
}

async function selectIssue(issueId) {
  state.currentIssueId = issueId;
  state.currentIssue = state.issues.find((i) => i.id === issueId) || null;

  document.querySelectorAll(".issue-tab").forEach((btn, idx) => {
    const issue = state.issues[idx];
    btn.classList.toggle("active", issue && issue.id === issueId);
  });

  const qArt = query(collection(state.db, "articles"), where("issue_id", "==", issueId));
  const snap = await getDocs(qArt);
  state.articles = snap.docs
    .map((d) => {
      const data = d.data();
      const counts = computeCounts(data.content || "");
      const unlocked = state.session.editor || state.session.articles.includes(d.id);
      return {
        id: d.id,
        ...data,
        char_with_spaces: counts.withSpaces,
        char_without_spaces: counts.withoutSpaces,
        unlocked,
      };
    })
    .sort((a, b) => (a.created_at || "").localeCompare(b.created_at || ""));

  renderIssueInfo();
  renderArticleList();
}

function renderIssueInfo() {
  const issue = state.currentIssue;
  if (!issue) return;

  el("issueInfoCard").classList.remove("hidden");
  el("issueTitleDisplay").textContent = issue.title;
  el("issueDescDisplay").textContent = issue.description || "이 회차에 등록된 원고 목록입니다.";

  const deadlineBadge = el("issueDeadlineBadge");
  if (issue.deadline) {
    deadlineBadge.textContent = `마감 ${issue.deadline}`;
    deadlineBadge.classList.remove("hidden");
  } else {
    deadlineBadge.classList.add("hidden");
  }

  const targetBadge = el("issueTargetBadge");
  if (issue.target_chars > 0) {
    targetBadge.textContent = `권장 ${Number(issue.target_chars).toLocaleString()}자`;
    targetBadge.classList.remove("hidden");
  } else {
    targetBadge.classList.add("hidden");
  }

  const total = state.articles.length;
  const submitted = state.articles.filter((a) => a.status === "submitted").length;
  el("issueCountBadge").textContent = `총 ${total}편 · 제출완료 ${submitted}편`;
}

function renderArticleList() {
  const grid = el("articleList");
  const empty = el("emptyArticles");
  grid.innerHTML = "";

  if (state.articles.length === 0) {
    empty.classList.remove("hidden");
    return;
  }
  empty.classList.add("hidden");

  state.articles.forEach((art) => {
    const card = document.createElement("article");
    card.className = "article-card";
    card.addEventListener("click", () => handleArticleClick(art));

    const statusLabel = art.status === "submitted" ? "제출완료" : "작성중";
    const statusClass = art.status === "submitted" ? "status-submitted" : "status-draft";
    const lockText = art.unlocked ? "🔓 열람 가능" : "🔒 암호 필요";
    const lockClass = art.unlocked ? "unlocked" : "";

    card.innerHTML = `
      <div>
        <div class="article-card-top">
          <span class="category-tag">${escapeHtml(art.category || "일반 원고")}</span>
          <span class="status-badge ${statusClass}">${statusLabel}</span>
        </div>
        <h3 class="article-title">${escapeHtml(art.title)}</h3>
        <p class="article-author">등록자: ${escapeHtml(art.author_name)}</p>
      </div>
      <div class="article-card-bottom">
        <span>${art.char_with_spaces.toLocaleString()}자 (공백제외 ${art.char_without_spaces.toLocaleString()}자)</span>
        <span class="lock-indicator ${lockClass}">${lockText}</span>
      </div>
    `;
    grid.appendChild(card);
  });
}

// Article access & password check
async function handleArticleClick(art) {
  if (art.unlocked || state.session.editor) {
    await openArticleEditor(art.id);
    return;
  }
  state.pendingUnlockArticle = art;
  el("unlockModalDesc").textContent = `「${art.title}」 (${art.author_name}) 페이지에 접근하려면 등록 시 설정한 암호를 입력하세요.`;
  el("unlockPasswordInput").value = "";
  el("unlockError").classList.add("hidden");
  openModal("unlockModal");
  setTimeout(() => el("unlockPasswordInput").focus(), 50);
}

el("unlockForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const art = state.pendingUnlockArticle;
  if (!art) return;
  const password = el("unlockPasswordInput").value;
  const errEl = el("unlockError");
  errEl.classList.add("hidden");

  try {
    const artSnap = await getDoc(doc(state.db, "articles", art.id));
    if (!artSnap.exists()) {
      errEl.textContent = "원고를 찾을 수 없습니다.";
      errEl.classList.remove("hidden");
      return;
    }
    const isAuthor = await verifyPassword(password, artSnap.data().password_hash);
    const editorSnap = await getDoc(doc(state.db, "settings", "editor"));
    const isEditorPw = editorSnap.exists() && (await verifyPassword(password, editorSnap.data().password_hash));

    if (!isAuthor && !isEditorPw) {
      errEl.textContent = "암호가 일치하지 않습니다.";
      errEl.classList.remove("hidden");
      return;
    }

    if (isEditorPw) state.session.editor = true;
    if (!state.session.articles.includes(art.id)) {
      state.session.articles.push(art.id);
    }
    saveLocalSession();
    renderSessionUI();
    closeAllModals();
    await openArticleEditor(art.id);
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove("hidden");
  }
});

async function openArticleEditor(articleId) {
  if (!state.session.editor && !state.session.articles.includes(articleId)) {
    showToast("접근 암호 입력이 필요합니다.");
    return;
  }
  const snap = await getDoc(doc(state.db, "articles", articleId));
  if (!snap.exists()) {
    showToast("원고를 찾을 수 없습니다.");
    return;
  }
  const data = snap.data();
  state.currentArticle = { id: snap.id, ...data };

  const issue = state.issues.find((i) => i.id === data.issue_id);
  state.currentIssue = issue || state.currentIssue;

  window.location.hash = `article=${articleId}`;
  el("editorIssueLabel").textContent = `회차: ${issue ? issue.title : ""}`;
  el("artTitleInput").value = data.title || "";
  el("artCategoryInput").value = data.category || "";
  el("artAuthorInput").value = data.author_name || "";
  el("artStatusSelect").value = data.status || "draft";
  el("artContentInput").value = data.content || "";
  el("artNoteInput").value = data.editor_note || "";

  updateCounterUI();
  setDirty(false);

  el("listView").classList.add("hidden");
  el("editorView").classList.remove("hidden");
  window.scrollTo(0, 0);
}

function showListView() {
  if (state.isDirty && !confirm("저장하지 않은 변경사항이 있습니다. 목록으로 돌아갈까요?")) {
    return;
  }
  state.currentArticle = null;
  setDirty(false);
  history.replaceState(null, "", window.location.pathname);
  el("editorView").classList.add("hidden");
  el("listView").classList.remove("hidden");
  loadIssues(state.currentIssueId);
}

el("backToListBtn").addEventListener("click", showListView);
el("brandHomeBtn").addEventListener("click", () => {
  if (!el("editorView").classList.contains("hidden")) showListView();
});

["artTitleInput", "artCategoryInput", "artAuthorInput", "artStatusSelect", "artNoteInput"].forEach((id) => {
  el(id).addEventListener("input", () => setDirty(true));
});

el("artContentInput").addEventListener("input", () => {
  updateCounterUI();
  setDirty(true);
});

async function saveCurrentArticle() {
  if (!state.currentArticle) return;
  const title = el("artTitleInput").value.trim();
  const authorName = el("artAuthorInput").value.trim();
  if (!title || !authorName) {
    showToast("글 제목과 등록자 이름을 입력해 주세요.");
    return;
  }

  const updates = {
    title,
    category: el("artCategoryInput").value.trim(),
    author_name: authorName,
    status: el("artStatusSelect").value,
    content: el("artContentInput").value,
    editor_note: el("artNoteInput").value.trim(),
    updated_at: new Date().toISOString(),
  };

  try {
    await updateDoc(doc(state.db, "articles", state.currentArticle.id), updates);
    state.currentArticle = { ...state.currentArticle, ...updates };
    setDirty(false);
    showToast("Firebase에 원고가 저장되었습니다.");
  } catch (err) {
    showToast(`저장 실패: ${err.message}`);
  }
}

el("saveArticleBtn").addEventListener("click", saveCurrentArticle);

document.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
    if (!el("editorView").classList.contains("hidden")) {
      e.preventDefault();
      saveCurrentArticle();
    }
  }
});

el("lockArticleBtn").addEventListener("click", () => {
  if (!state.currentArticle) return;
  if (state.isDirty && !confirm("저장하지 않은 내용이 있습니다. 저장 없이 잠그고 나갈까요?")) return;
  state.session.articles = state.session.articles.filter((id) => id !== state.currentArticle.id);
  saveLocalSession();
  state.isDirty = false;
  showListView();
  showToast("원고 페이지가 잠겼습니다.");
});

el("copyTextBtn").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(el("artContentInput").value);
    showToast("본문이 클립보드에 복사되었습니다.");
  } catch {
    showToast("복사에 실패했습니다.");
  }
});

el("downloadTxtBtn").addEventListener("click", () => {
  const title = el("artTitleInput").value.trim() || "원고";
  const author = el("artAuthorInput").value.trim() || "작성자";
  const content = el("artContentInput").value;
  const { withSpaces, withoutSpaces } = computeCounts(content);
  const fullText = `제목: ${title}\n작성자: ${author}\n글자수: 공백 포함 ${withSpaces}자 / 공백 제외 ${withoutSpaces}자\n\n${content}`;

  const blob = new Blob([fullText], { type: "text/plain;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${title}_${author}.txt`;
  a.click();
  URL.revokeObjectURL(a.href);
});

el("changeArtPwBtn").addEventListener("click", async () => {
  if (!state.currentArticle) return;
  const newPw = prompt("새로 설정할 접근 암호(4자 이상)를 입력하세요:");
  if (newPw === null) return;
  if (newPw.trim().length < 4) {
    showToast("암호는 4자 이상이어야 합니다.");
    return;
  }
  try {
    await updateDoc(doc(state.db, "articles", state.currentArticle.id), {
      password_hash: await hashPassword(newPw.trim()),
      updated_at: new Date().toISOString(),
    });
    showToast("접근 암호가 변경되었습니다.");
  } catch (err) {
    showToast(err.message);
  }
});

el("deleteArticleBtn").addEventListener("click", async () => {
  if (!state.currentArticle) return;
  if (!confirm(`「${state.currentArticle.title}」 원고를 정말 삭제할까요?`)) return;
  try {
    await deleteDoc(doc(state.db, "articles", state.currentArticle.id));
    state.session.articles = state.session.articles.filter((id) => id !== state.currentArticle.id);
    saveLocalSession();
    state.isDirty = false;
    showListView();
    showToast("원고가 삭제되었습니다.");
  } catch (err) {
    showToast(err.message);
  }
});

// New Article Modal
function openNewArticleModal() {
  if (!state.connected) {
    openModal("fbConfigModal");
    return;
  }
  if (!state.currentIssueId) {
    showToast("먼저 회차를 선택해 주세요.");
    return;
  }
  el("newArtTitle").value = "";
  el("newArtAuthor").value = "";
  el("newArtCategory").value = "";
  el("newArtPassword").value = "";
  el("newArtError").classList.add("hidden");
  openModal("newArticleModal");
  setTimeout(() => el("newArtTitle").focus(), 50);
}

el("newArticleBtn").addEventListener("click", openNewArticleModal);
el("emptyNewArticleBtn").addEventListener("click", openNewArticleModal);

el("newArticleForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = el("newArtError");
  errEl.classList.add("hidden");

  const title = el("newArtTitle").value.trim();
  const authorName = el("newArtAuthor").value.trim();
  const category = el("newArtCategory").value.trim();
  const password = el("newArtPassword").value;

  if (password.length < 4) {
    errEl.textContent = "접근 암호는 4자 이상이어야 합니다.";
    errEl.classList.remove("hidden");
    return;
  }

  try {
    const now = new Date().toISOString();
    const docRef = await addDoc(collection(state.db, "articles"), {
      issue_id: state.currentIssueId,
      title,
      author_name: authorName,
      category,
      content: "",
      editor_note: "",
      status: "draft",
      password_hash: await hashPassword(password),
      created_at: now,
      updated_at: now,
    });

    state.session.articles.push(docRef.id);
    saveLocalSession();
    closeAllModals();
    await openArticleEditor(docRef.id);
    showToast("새 원고가 등록되었습니다.");
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove("hidden");
  }
});

// Editor Login / Logout
el("editorAuthBtn").addEventListener("click", async () => {
  if (!state.connected) {
    openModal("fbConfigModal");
    return;
  }
  if (state.session.editor) {
    state.session.editor = false;
    saveLocalSession();
    renderSessionUI();
    if (!el("listView").classList.contains("hidden") && state.currentIssueId) {
      await selectIssue(state.currentIssueId);
    }
    showToast("편집자 로그아웃 되었습니다.");
  } else {
    el("editorPwInput").value = "";
    el("editorLoginError").classList.add("hidden");
    openModal("editorLoginModal");
    setTimeout(() => el("editorPwInput").focus(), 50);
  }
});

el("editorLoginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = el("editorLoginError");
  errEl.classList.add("hidden");
  try {
    const snap = await getDoc(doc(state.db, "settings", "editor"));
    const ok = snap.exists() && (await verifyPassword(el("editorPwInput").value, snap.data().password_hash));
    if (!ok) {
      errEl.textContent = "편집자 암호가 올바르지 않습니다.";
      errEl.classList.remove("hidden");
      return;
    }
    state.session.editor = true;
    saveLocalSession();
    renderSessionUI();
    closeAllModals();
    if (state.currentIssueId) await selectIssue(state.currentIssueId);
    showToast("편집자 모드로 전환되었습니다.");
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove("hidden");
  }
});

// Issue Create / Edit / Delete / Export
el("addIssueBtn").addEventListener("click", () => {
  state.editingIssueId = null;
  el("issueModalTitle").textContent = "새 회차 등록";
  el("issueTitleInput").value = "";
  el("issueDescInput").value = "";
  el("issueDeadlineInput").value = "";
  el("issueTargetInput").value = "";
  el("deleteIssueBtn").classList.add("hidden");
  el("issueError").classList.add("hidden");
  openModal("issueModal");
  setTimeout(() => el("issueTitleInput").focus(), 50);
});

el("editIssueBtn").addEventListener("click", () => {
  if (!state.currentIssue) return;
  state.editingIssueId = state.currentIssue.id;
  el("issueModalTitle").textContent = "회차 정보 수정";
  el("issueTitleInput").value = state.currentIssue.title;
  el("issueDescInput").value = state.currentIssue.description || "";
  el("issueDeadlineInput").value = state.currentIssue.deadline || "";
  el("issueTargetInput").value = state.currentIssue.target_chars || "";
  el("deleteIssueBtn").classList.remove("hidden");
  el("issueError").classList.add("hidden");
  openModal("issueModal");
});

el("issueForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = el("issueError");
  errEl.classList.add("hidden");
  const payload = {
    title: el("issueTitleInput").value.trim(),
    description: el("issueDescInput").value.trim(),
    deadline: el("issueDeadlineInput").value,
    target_chars: Number(el("issueTargetInput").value || 0),
  };

  try {
    if (state.editingIssueId) {
      await updateDoc(doc(state.db, "issues", state.editingIssueId), payload);
      closeAllModals();
      await loadIssues(state.editingIssueId);
      showToast("회차 정보가 수정되었습니다.");
    } else {
      const maxOrder = state.issues.reduce((m, i) => Math.max(m, i.sort_order || 0), 0);
      const docRef = await addDoc(collection(state.db, "issues"), {
        ...payload,
        sort_order: maxOrder + 1,
        created_at: new Date().toISOString(),
      });
      closeAllModals();
      await loadIssues(docRef.id);
      showToast("새 회차가 등록되었습니다.");
    }
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove("hidden");
  }
});

el("deleteIssueBtn").addEventListener("click", async () => {
  if (!state.editingIssueId) return;
  if (!confirm("이 회차와 포함된 모든 원고를 삭제할까요? 이 작업은 되돌릴 수 없습니다.")) return;
  try {
    const qArt = query(collection(state.db, "articles"), where("issue_id", "==", state.editingIssueId));
    const snap = await getDocs(qArt);
    const batch = writeBatch(state.db);
    snap.forEach((d) => batch.delete(d.ref));
    batch.delete(doc(state.db, "issues", state.editingIssueId));
    await batch.commit();

    closeAllModals();
    state.currentIssueId = null;
    await loadIssues();
    showToast("회차가 삭제되었습니다.");
  } catch (err) {
    showToast(err.message);
  }
});

el("exportIssueBtn").addEventListener("click", async () => {
  if (!state.currentIssue) return;
  const lines = [`=== ${state.currentIssue.title} 원고 모음 ===\n`];
  state.articles.forEach((a, idx) => {
    const c = computeCounts(a.content || "");
    lines.push(`----------------------------------------`);
    lines.push(`[${idx + 1}] ${a.title} (${a.category || "일반"})`);
    lines.push(`작성자: ${a.author_name} | 상태: ${a.status === "submitted" ? "제출완료" : "작성중"}`);
    lines.push(`글자수: 공백 포함 ${c.withSpaces}자 / 공백 제외 ${c.withoutSpaces}자`);
    if (a.editor_note) lines.push(`전달 메모: ${a.editor_note}`);
    lines.push(`\n${a.content || "(내용 없음)"}\n`);
  });

  const blob = new Blob([lines.join("\n")], { type: "text/plain;charset=utf-8" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = `${state.currentIssue.title}_전체원고.txt`;
  link.click();
  URL.revokeObjectURL(link.href);
});

// Firebase Config Modal handlers
function openFbConfigModal() {
  const existing = getActiveFirebaseConfig();
  el("fbConfigInput").value = existing ? JSON.stringify(existing, null, 2) : "";
  el("fbConfigError").classList.add("hidden");
  openModal("fbConfigModal");
}

el("fbConfigBtn").addEventListener("click", openFbConfigModal);
el("openSetupBtn").addEventListener("click", openFbConfigModal);

el("fbConfigForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = el("fbConfigError");
  errEl.classList.add("hidden");

  const parsed = parseFirebaseConfigInput(el("fbConfigInput").value);
  if (!parsed) {
    errEl.textContent = "올바른 firebaseConfig(apiKey, projectId 포함)를 입력해 주세요.";
    errEl.classList.remove("hidden");
    return;
  }

  try {
    localStorage.setItem(LS_FB_KEY, JSON.stringify(parsed));
    await connectFirebase(parsed);
    renderSessionUI();
    closeAllModals();
    await loadIssues();
    showToast("Firebase에 연결되었습니다.");
  } catch (err) {
    errEl.textContent = `연결 실패: ${err.message}`;
    errEl.classList.remove("hidden");
  }
});

el("fbConfigClearBtn").addEventListener("click", () => {
  localStorage.removeItem(LS_FB_KEY);
  window.location.reload();
});

// Init
async function init() {
  renderSessionUI();
  const cfg = getActiveFirebaseConfig();
  if (!cfg) {
    el("setupBanner").classList.remove("hidden");
    return;
  }

  try {
    await connectFirebase(cfg);
    renderSessionUI();
    await loadIssues();

    const match = window.location.hash.match(/^#article=([A-Za-z0-9_-]+)$/);
    if (match) {
      const aid = match[1];
      const art = state.articles.find((a) => a.id === aid);
      if (art) {
        await handleArticleClick(art);
      } else if (state.session.editor || state.session.articles.includes(aid)) {
        await openArticleEditor(aid);
      }
    }
  } catch (err) {
    el("setupBanner").classList.remove("hidden");
    showToast(`Firebase 연결 오류: ${err.message}`);
  }
}

init();
