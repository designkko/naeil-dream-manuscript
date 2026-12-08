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
const DEFAULT_CATEGORIES = ["커버스토리", "에세이", "인터뷰", "칼럼", "책소개", "기타"];
const LS_FB_KEY = "td_firebase_config";
const SS_SESSION_KEY = "td_unlocked_session";

const state = {
  db: null,
  connected: false,
  session: loadLocalSession(),
  issues: [],
  categories: [...DEFAULT_CATEGORIES],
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
  el("inlineWithSpaces").textContent = withSpaces.toLocaleString();
  el("inlineWithoutSpaces").textContent = withoutSpaces.toLocaleString();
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

  // Ensure categories doc
  const catRef = doc(db, "settings", "categories");
  const catSnap = await getDoc(catRef);
  if (!catSnap.exists()) {
    await setDoc(catRef, {
      items: DEFAULT_CATEGORIES,
      updated_at: now,
    });
    state.categories = [...DEFAULT_CATEGORIES];
  } else {
    const items = catSnap.data().items;
    state.categories = Array.isArray(items) && items.length > 0 ? items : [...DEFAULT_CATEGORIES];
  }
  populateAllCategorySelects();
}

// UI Session state
function renderSessionUI() {
  const isEditor = state.session.editor;
  el("editorBadge").classList.toggle("hidden", !isEditor);
  el("fbStatusBadge").classList.toggle("hidden", !isEditor);
  el("manageCategoriesBtn").classList.toggle("hidden", !isEditor || !state.connected);
  el("fbConfigBtn").classList.toggle("hidden", !isEditor);
  el("changeEditorPwBtn").classList.toggle("hidden", !isEditor || !state.connected);
  el("addIssueBtn").classList.toggle("hidden", !isEditor || !state.connected);
  el("emptyAddIssueBtn").classList.toggle("hidden", !isEditor || !state.connected);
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
    el("emptyIssues").classList.remove("hidden");
    return;
  }
  el("emptyIssues").classList.add("hidden");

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
  populateCategorySelect(el("artCategoryInput"), data.category || "");
  el("artAuthorInput").value = data.author_name || "";
  el("artStatusSelect").value = data.status || "draft";
  el("artContentInput").value = data.content || "";
  el("artNoteInput").value = data.editor_note || "";

  updateCounterUI();
  setDirty(false);
  if (typeof setEditorMode === "function") setEditorMode("edit");
  if (typeof loadAttachments === "function") loadAttachments(articleId);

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
  populateCategorySelect(el("newArtCategory"), state.categories[0] || "");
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
function openNewIssueModal() {
  state.editingIssueId = null;
  el("issueModalTitle").textContent = "새 회차(호수) 등록";
  el("issueTitleInput").value = "";
  el("issueDescInput").value = "";
  el("issueDeadlineInput").value = "";
  el("issueTargetInput").value = "";
  el("deleteIssueBtn").classList.add("hidden");
  el("issueError").classList.add("hidden");
  openModal("issueModal");
  setTimeout(() => el("issueTitleInput").focus(), 50);
}

el("addIssueBtn").addEventListener("click", openNewIssueModal);
el("emptyAddIssueBtn").addEventListener("click", openNewIssueModal);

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

// ==========================================
// 한국어 맞춤법 · 띄어쓰기 · 문장 교정 검사기
// ==========================================
const SPELL_RULES = [
  { pattern: /되요/g, replace: "돼요", reason: "'되어요'의 준말은 '돼요'입니다." },
  { pattern: /안되(?!는|고|면|니|서|어|었|겠|지)/g, replace: "안 돼", reason: "부정 부사 '안'은 띄어 쓰고, '되어'의 준말은 '돼'입니다." },
  { pattern: /안됀/g, replace: "안 된", reason: "'안 되-'의 어간에는 '된'을 씁니다." },
  { pattern: /됬/g, replace: "됐", reason: "'되었'의 준말은 '됐'입니다." },
  { pattern: /몇일/g, replace: "며칠", reason: "'몇 날'을 뜻할 때는 항상 '며칠'로 적습니다." },
  { pattern: /어떻해/g, replace: "어떡해", reason: "'어떻게 해'의 준말은 '어떡해'입니다." },
  { pattern: /금새/g, replace: "금세", reason: "'금시에'의 준말은 '금세'입니다." },
  { pattern: /오랫만/g, replace: "오랜만", reason: "'오래간만'의 준말은 '오랜만'입니다." },
  { pattern: /웬지/g, replace: "왠지", reason: "'왜인지'의 준말은 '왠지'입니다." },
  { pattern: /왠일/g, replace: "웬일", reason: "'어찌 된 일'은 '웬일'로 적습니다." },
  { pattern: /왠만/g, replace: "웬만", reason: "'웬만하다'가 표준어입니다." },
  { pattern: /일일히/g, replace: "일일이", reason: "부사는 '일일이'로 적습니다." },
  { pattern: /설레임/g, replace: "설렘", reason: "'설레다'의 명사형은 '설렘'입니다." },
  { pattern: /설레였/g, replace: "설레었", reason: "'설레-'에 '-었-'이 결합해 '설레었다(설렜다)'가 됩니다." },
  { pattern: /바램/g, replace: "바람", reason: "'바라다'의 명사형은 '바람'입니다." },
  { pattern: /거에요/g, replace: "거예요", reason: "'것이어요'의 준말은 '거예요'입니다." },
  { pattern: /할께/g, replace: "할게", reason: "의지를 나타내는 어미는 '-(으)ㄹ게'입니다." },
  { pattern: /갈께/g, replace: "갈게", reason: "의지를 나타내는 어미는 '-(으)ㄹ게'입니다." },
  { pattern: /볼께/g, replace: "볼게", reason: "의지를 나타내는 어미는 '-(으)ㄹ게'입니다." },
  { pattern: /깨끗히/g, replace: "깨끗이", reason: "'ㅅ' 받침 뒤에는 '-이'를 적습니다." },
  { pattern: /곰곰히/g, replace: "곰곰이", reason: "부사 '곰곰이'가 표준어입니다." },
  { pattern: /우연히/g, replace: "우연히", skip: true },
  { pattern: /희안/g, replace: "희한", reason: "'희한하다'가 올바른 표기입니다." },
  { pattern: /역활/g, replace: "역할", reason: "'역할'이 올바른 표기입니다." },
  { pattern: /댓가/g, replace: "대가", reason: "한자어 합성어로 사이시옷 없이 '대가'로 적습니다." },
  { pattern: /갯수/g, replace: "개수", reason: "한자어 결합으로 '개수'로 적습니다." },
  { pattern: /촛점/g, replace: "초점", reason: "'초점'이 올바른 표기입니다." },
  { pattern: /윗층/g, replace: "위층", reason: "거센소리 앞에서는 '위층'으로 적습니다." },
  { pattern: /아랫층/g, replace: "아래층", reason: "거센소리 앞에서는 '아래층'으로 적습니다." },
  { pattern: /어의없/g, replace: "어이없", reason: "'어이없다'가 올바른 표기입니다." },
  { pattern: /문안하/g, replace: "무난하", reason: "'어려움이 없다'는 뜻은 '무난하다'입니다." },
  { pattern: /생각컨대/g, replace: "생각건대", reason: "울림소리 뒤에서는 '생각건대'로 적습니다." },
  { pattern: /요컨데/g, replace: "요컨대", reason: "'요컨대'가 올바른 표기입니다." },
  { pattern: /그러므로써/g, replace: "그럼으로써", reason: "수단·도구를 뜻할 때는 '그럼으로써'를 씁니다." },
  { pattern: /명예회손/g, replace: "명예훼손", reason: "'명예훼손'이 올바른 표기입니다." },
  { pattern: /십시요/g, replace: "십시오", reason: "존칭 종결어미는 '-십시오'입니다." },
  { pattern: /할수있/g, replace: "할 수 있", reason: "의존명사 '수'는 앞말과 띄어 씁니다." },
  { pattern: /할수없/g, replace: "할 수 없", reason: "의존명사 '수'는 앞말과 띄어 씁니다." },
  { pattern: /될수있/g, replace: "될 수 있", reason: "의존명사 '수'는 앞말과 띄어 씁니다." },
  { pattern: /있을수/g, replace: "있을 수", reason: "의존명사 '수'는 앞말과 띄어 씁니다." },
  { pattern: /없는것/g, replace: "없는 것", reason: "의존명사 '것'은 앞말과 띄어 씁니다." },
  { pattern: /있는것/g, replace: "있는 것", reason: "의존명사 '것'은 앞말과 띄어 씁니다." },
  { pattern: /하는것/g, replace: "하는 것", reason: "의존명사 '것'은 앞말과 띄어 씁니다." },
  { pattern: /할것/g, replace: "할 것", reason: "의존명사 '것'은 앞말과 띄어 씁니다." },
  { pattern: /같은경우/g, replace: "같은 경우", reason: "관형어 '같은'과 명사 '경우'는 띄어 씁니다." },
  { pattern: / {2,}/g, replace: " ", reason: "연속된 불필요한 공백이 있습니다." },
  { pattern: /\s+([,.!?])/g, replace: "$1", reason: "문장부호 앞에는 공백을 두지 않습니다." }
];

function analyzeSpellIssues(text) {
  const issues = [];
  for (const rule of SPELL_RULES) {
    if (rule.skip) continue;
    const regex = new RegExp(rule.pattern.source, rule.pattern.flags);
    let match;
    while ((match = regex.exec(text)) !== null) {
      const original = match[0];
      const suggestion = original.replace(new RegExp(rule.pattern.source), rule.replace);
      if (original !== suggestion) {
        issues.push({
          index: match.index,
          original,
          suggestion,
          reason: rule.reason,
        });
      }
      if (match.index === regex.lastIndex) regex.lastIndex++;
    }
  }
  return issues.sort((a, b) => a.index - b.index);
}

function renderSpellCheckPanel() {
  const text = el("artContentInput").value;
  const panel = el("spellCheckPanel");
  const list = el("spellCheckList");
  const summary = el("spellCheckSummary");
  const applyAllBtn = el("applyAllSpellBtn");

  if (!text.trim()) {
    showToast("검사할 원고 내용을 먼저 입력해 주세요.");
    return;
  }

  const issues = analyzeSpellIssues(text);
  panel.classList.remove("hidden");
  list.innerHTML = "";

  if (issues.length === 0) {
    summary.textContent = "맞춤법 검사 결과 (0건)";
    applyAllBtn.classList.add("hidden");
    list.innerHTML = `<div class="spell-ok">✅ 기본 맞춤법·띄어쓰기 오류가 발견되지 않았습니다. (정밀 문맥 검사가 필요하면 '부산대 검사기 열기'를 이용해 보세요.)</div>`;
    return;
  }

  summary.textContent = `맞춤법·띄어쓰기 교정 제안 (${issues.length}건)`;
  applyAllBtn.classList.remove("hidden");

  issues.forEach((item) => {
    const row = document.createElement("div");
    row.className = "spell-item";
    const wrongDisplay = item.original === "  " || /^ +$/.test(item.original) ? "(중복 공백)" : item.original;
    const rightDisplay = item.suggestion === " " ? "(공백 1칸)" : item.suggestion;

    row.innerHTML = `
      <div class="spell-item-main">
        <div class="spell-diff">
          <span class="spell-wrong">${escapeHtml(wrongDisplay)}</span>
          <span class="spell-arrow">→</span>
          <span class="spell-right">${escapeHtml(rightDisplay)}</span>
        </div>
        <div class="spell-reason">${escapeHtml(item.reason)}</div>
      </div>
      <button type="button" class="btn btn-outline btn-sm spell-fix-one">수정 적용</button>
    `;

    row.querySelector(".spell-fix-one").addEventListener("click", () => {
      const current = el("artContentInput").value;
      const before = current.slice(0, item.index);
      const after = current.slice(item.index + item.original.length);
      if (current.slice(item.index, item.index + item.original.length) === item.original) {
        el("artContentInput").value = before + item.suggestion + after;
      } else {
        el("artContentInput").value = current.replace(item.original, item.suggestion);
      }
      updateCounterUI();
      setDirty(true);
      renderSpellCheckPanel();
      showToast(`'${rightDisplay}'(으)로 수정했습니다.`);
    });

    list.appendChild(row);
  });
}

el("spellCheckBtn").addEventListener("click", renderSpellCheckPanel);
el("sidebarSpellBtn").addEventListener("click", renderSpellCheckPanel);
el("closeSpellPanelBtn").addEventListener("click", () => el("spellCheckPanel").classList.add("hidden"));

el("applyAllSpellBtn").addEventListener("click", () => {
  let text = el("artContentInput").value;
  let fixedCount = 0;
  for (const rule of SPELL_RULES) {
    if (rule.skip) continue;
    const regex = new RegExp(rule.pattern.source, rule.pattern.flags);
    const next = text.replace(regex, (...args) => {
      fixedCount++;
      return args[0].replace(new RegExp(rule.pattern.source), rule.replace);
    });
    text = next;
  }
  el("artContentInput").value = text;
  updateCounterUI();
  setDirty(true);
  renderSpellCheckPanel();
  showToast(`교정 제안 ${fixedCount}건을 일괄 적용했습니다.`);
});

el("openExternalSpellerBtn").addEventListener("click", async () => {
  const text = el("artContentInput").value;
  try {
    await navigator.clipboard.writeText(text);
    showToast("원고 본문을 복사했습니다. 열린 검사기에 붙여넣기(Ctrl+V)하세요.");
  } catch {}
  window.open("https://nara-speller.co.kr/speller/", "_blank", "noopener");
});

// ==========================================
// 편집자 암호 변경
// ==========================================
el("changeEditorPwBtn").addEventListener("click", () => {
  if (!state.session.editor) return;
  el("newEditorPwInput").value = "";
  el("confirmEditorPwInput").value = "";
  el("editorPwError").classList.add("hidden");
  openModal("editorPwModal");
  setTimeout(() => el("newEditorPwInput").focus(), 50);
});

el("editorPwForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = el("editorPwError");
  errEl.classList.add("hidden");

  const pw1 = el("newEditorPwInput").value.trim();
  const pw2 = el("confirmEditorPwInput").value.trim();

  if (pw1.length < 4) {
    errEl.textContent = "암호는 4자 이상이어야 합니다.";
    errEl.classList.remove("hidden");
    return;
  }
  if (pw1 !== pw2) {
    errEl.textContent = "두 암호가 일치하지 않습니다.";
    errEl.classList.remove("hidden");
    return;
  }

  try {
    await setDoc(doc(state.db, "settings", "editor"), {
      password_hash: await hashPassword(pw1),
      updated_at: new Date().toISOString(),
    });
    closeAllModals();
    showToast("편집자 암호가 변경되었습니다.");
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove("hidden");
  }
});

// ==========================================
// # 줄 진하게 미리보기 모드
// ==========================================
function renderArticlePreview() {
  const text = el("artContentInput").value || "";
  const box = el("artPreviewBox");
  box.innerHTML = "";

  if (!text.trim()) {
    box.innerHTML = `<p class="hint-text">작성된 본문이 없습니다.</p>`;
    return;
  }

  const lines = text.split(/\r\n|\r|\n/);
  lines.forEach((line) => {
    const p = document.createElement("p");
    if (/^\s*#/.test(line)) {
      p.className = "preview-line preview-bold-line";
      p.textContent = line.replace(/^\s*#+\s*/, "") || " ";
    } else {
      p.className = "preview-line";
      p.textContent = line || "\u00A0";
    }
    box.appendChild(p);
  });
}

function setEditorMode(mode) {
  const isPreview = mode === "preview";
  el("modeEditBtn").classList.toggle("active", !isPreview);
  el("modePreviewBtn").classList.toggle("active", isPreview);
  el("artContentInput").classList.toggle("hidden", isPreview);
  el("artPreviewBox").classList.toggle("hidden", !isPreview);
  if (isPreview) {
    renderArticlePreview();
  }
}

el("modeEditBtn").addEventListener("click", () => setEditorMode("edit"));
el("modePreviewBtn").addEventListener("click", () => setEditorMode("preview"));

// ==========================================
// 글 파일 첨부 (Firestore 분할 저장 · 최대 10MB)
// ==========================================
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10MB
const CHUNK_CHAR_SIZE = 700000; // Firestore 1MiB 문서 제한 안전 마진

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("파일을 읽을 수 없습니다."));
    reader.readAsDataURL(file);
  });
}

async function compressImageIfNeeded(file) {
  const dataUrl = await readFileAsDataUrl(file);
  // 4MB 이하 이미지는 원본 화질 그대로 저장
  if (file.size <= 4 * 1024 * 1024) {
    return { dataUrl, size: file.size, type: file.type };
  }

  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const maxDim = 2400;
      let { width, height } = img;
      if (width > maxDim || height > maxDim) {
        const ratio = Math.min(maxDim / width, maxDim / height);
        width = Math.round(width * ratio);
        height = Math.round(height * ratio);
      }
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(img, 0, 0, width, height);
      const compressed = canvas.toDataURL("image/jpeg", 0.88);
      const approxBytes = Math.round((compressed.length * 3) / 4);
      resolve({ dataUrl: compressed, size: approxBytes, type: "image/jpeg" });
    };
    img.onerror = () => reject(new Error("이미지 처리에 실패했습니다."));
    img.src = dataUrl;
  });
}

async function resolveAttachmentDataUrl(articleId, att) {
  if (att.dataUrl) return att.dataUrl;
  if (!att.chunk_count) return "";
  const chunksSnap = await getDocs(collection(state.db, "articles", articleId, "attachments", att.id, "chunks"));
  const ordered = chunksSnap.docs
    .map((d) => d.data())
    .sort((a, b) => (a.index || 0) - (b.index || 0));
  return ordered.map((c) => c.data || "").join("");
}

async function loadAttachments(articleId) {
  const listEl = el("attachmentList");
  const statusEl = el("attachmentStatus");
  listEl.innerHTML = "";
  statusEl.textContent = "";

  if (!state.connected || !articleId) return;

  try {
    const snap = await getDocs(collection(state.db, "articles", articleId, "attachments"));
    const items = snap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (a.created_at || "").localeCompare(b.created_at || ""));

    if (items.length === 0) {
      listEl.innerHTML = `<span class="hint-text">첨부된 파일이 없습니다.</span>`;
      return;
    }

    for (const att of items) {
      const row = document.createElement("div");
      row.className = "attachment-item";
      const isImg = (att.type || "").startsWith("image/");
      const thumbSrc = att.thumbDataUrl || att.dataUrl || "";
      const thumbHtml = isImg && thumbSrc
        ? `<img src="${thumbSrc}" alt="${escapeHtml(att.name)}" class="attachment-thumb" />`
        : `<span>${isImg ? "🖼️" : "📄"}</span>`;

      row.innerHTML = `
        <div class="attachment-info">
          ${thumbHtml}
          <span class="attachment-name">${escapeHtml(att.name)}</span>
          <span class="attachment-size">(${formatBytes(att.size || 0)})</span>
        </div>
        <div class="attachment-actions">
          <button type="button" class="btn btn-outline btn-sm att-download-btn">받기</button>
          <button type="button" class="btn btn-danger-outline btn-sm att-delete-btn">삭제</button>
        </div>
      `;

      row.querySelector(".att-download-btn").addEventListener("click", async () => {
        try {
          statusEl.textContent = `'${att.name}' 다운로드 준비 중...`;
          const fullUrl = await resolveAttachmentDataUrl(articleId, att);
          if (!fullUrl) {
            showToast("파일 데이터를 불러올 수 없습니다.");
            return;
          }
          const a = document.createElement("a");
          a.href = fullUrl;
          a.download = att.name;
          a.click();
        } catch (err) {
          showToast(`다운로드 실패: ${err.message}`);
        } finally {
          statusEl.textContent = "";
        }
      });

      row.querySelector(".att-delete-btn").addEventListener("click", async () => {
        if (!confirm(`'${att.name}' 첨부 파일을 삭제할까요?`)) return;
        const chunksSnap = await getDocs(collection(state.db, "articles", articleId, "attachments", att.id, "chunks"));
        const batch = writeBatch(state.db);
        chunksSnap.forEach((cDoc) => batch.delete(cDoc.ref));
        batch.delete(doc(state.db, "articles", articleId, "attachments", att.id));
        await batch.commit();
        await loadAttachments(articleId);
        showToast("첨부 파일이 삭제되었습니다.");
      });

      listEl.appendChild(row);
    }
  } catch (err) {
    statusEl.textContent = `첨부 파일 불러오기 실패: ${err.message}`;
  }
}

el("addAttachmentBtn").addEventListener("click", () => {
  if (!state.currentArticle) return;
  el("artFileInput").value = "";
  el("artFileInput").click();
});

el("artFileInput").addEventListener("change", async (e) => {
  const files = Array.from(e.target.files || []);
  if (!files.length || !state.currentArticle) return;

  const statusEl = el("attachmentStatus");
  statusEl.textContent = "파일 업로드 중...";

  try {
    for (const file of files) {
      if (file.size > MAX_ATTACHMENT_BYTES) {
        showToast(`'${file.name}'은(는) 10MB를 초과하여 첨부할 수 없습니다.`);
        continue;
      }

      let prepared;
      if (file.type.startsWith("image/")) {
        prepared = await compressImageIfNeeded(file);
      } else {
        prepared = {
          dataUrl: await readFileAsDataUrl(file),
          size: file.size,
          type: file.type || "application/octet-stream",
        };
      }

      const now = new Date().toISOString();
      const attCol = collection(state.db, "articles", state.currentArticle.id, "attachments");

      if (prepared.dataUrl.length <= CHUNK_CHAR_SIZE) {
        await addDoc(attCol, {
          name: file.name,
          type: prepared.type,
          size: prepared.size,
          dataUrl: prepared.dataUrl,
          chunk_count: 0,
          created_at: now,
        });
      } else {
        // 큰 파일은 700KB 단위로 분할 저장
        const totalChunks = Math.ceil(prepared.dataUrl.length / CHUNK_CHAR_SIZE);
        const attRef = await addDoc(attCol, {
          name: file.name,
          type: prepared.type,
          size: prepared.size,
          chunk_count: totalChunks,
          created_at: now,
        });

        for (let i = 0; i < totalChunks; i++) {
          statusEl.textContent = `'${file.name}' 업로드 중... (${i + 1}/${totalChunks})`;
          const slice = prepared.dataUrl.slice(i * CHUNK_CHAR_SIZE, (i + 1) * CHUNK_CHAR_SIZE);
          await setDoc(doc(state.db, "articles", state.currentArticle.id, "attachments", attRef.id, "chunks", String(i)), {
            index: i,
            data: slice,
          });
        }
      }
    }
    await loadAttachments(state.currentArticle.id);
    showToast("파일이 첨부되었습니다.");
  } catch (err) {
    showToast(`첨부 실패: ${err.message}`);
  } finally {
    statusEl.textContent = "";
  }
});

// ==========================================
// 코너 / 분야 드롭다운 및 편집자 관리
// ==========================================
function populateCategorySelect(selectEl, selectedValue = "") {
  if (!selectEl) return;
  selectEl.innerHTML = "";
  const list = [...state.categories];
  if (selectedValue && !list.includes(selectedValue)) {
    list.push(selectedValue);
  }
  if (list.length === 0) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "일반 원고";
    selectEl.appendChild(opt);
    return;
  }
  list.forEach((cat) => {
    const opt = document.createElement("option");
    opt.value = cat;
    opt.textContent = cat;
    selectEl.appendChild(opt);
  });
  selectEl.value = selectedValue && list.includes(selectedValue) ? selectedValue : list[0];
}

function populateAllCategorySelects() {
  populateCategorySelect(el("newArtCategory"), el("newArtCategory")?.value || state.categories[0] || "");
  populateCategorySelect(el("artCategoryInput"), el("artCategoryInput")?.value || state.currentArticle?.category || "");
}

let editingCategoriesDraft = [];

function renderCategoryEditList() {
  const listEl = el("categoryEditList");
  listEl.innerHTML = "";

  if (editingCategoriesDraft.length === 0) {
    listEl.innerHTML = `<span class="hint-text">등록된 코너가 없습니다. 위에서 새 코너를 추가해 주세요.</span>`;
    return;
  }

  editingCategoriesDraft.forEach((cat, idx) => {
    const row = document.createElement("div");
    row.className = "category-edit-item";

    const input = document.createElement("input");
    input.type = "text";
    input.value = cat;
    input.addEventListener("input", () => {
      editingCategoriesDraft[idx] = input.value;
    });

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "btn btn-danger-outline btn-sm";
    delBtn.textContent = "삭제";
    delBtn.addEventListener("click", () => {
      editingCategoriesDraft.splice(idx, 1);
      renderCategoryEditList();
    });

    row.appendChild(input);
    row.appendChild(delBtn);
    listEl.appendChild(row);
  });
}

el("manageCategoriesBtn").addEventListener("click", () => {
  if (!state.session.editor) return;
  editingCategoriesDraft = [...state.categories];
  el("newCategoryItemInput").value = "";
  el("categoryError").classList.add("hidden");
  renderCategoryEditList();
  openModal("categoryModal");
});

function addDraftCategory() {
  const val = el("newCategoryItemInput").value.trim();
  if (!val) return;
  if (editingCategoriesDraft.includes(val)) {
    el("categoryError").textContent = "이미 등록된 코너 이름입니다.";
    el("categoryError").classList.remove("hidden");
    return;
  }
  el("categoryError").classList.add("hidden");
  editingCategoriesDraft.push(val);
  el("newCategoryItemInput").value = "";
  renderCategoryEditList();
}

el("addCategoryItemBtn").addEventListener("click", addDraftCategory);
el("newCategoryItemInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    addDraftCategory();
  }
});

el("saveCategoriesBtn").addEventListener("click", async () => {
  const cleaned = editingCategoriesDraft.map((s) => s.trim()).filter(Boolean);
  const unique = [...new Set(cleaned)];
  const errEl = el("categoryError");
  errEl.classList.add("hidden");

  if (unique.length === 0) {
    errEl.textContent = "최소 1개 이상의 코너/분야를 남겨 주세요.";
    errEl.classList.remove("hidden");
    return;
  }

  try {
    await setDoc(doc(state.db, "settings", "categories"), {
      items: unique,
      updated_at: new Date().toISOString(),
    });
    state.categories = unique;
    populateAllCategorySelects();
    closeAllModals();
    showToast("코너/분야 목록이 저장되었습니다.");
  } catch (err) {
    errEl.textContent = `저장 실패: ${err.message}`;
    errEl.classList.remove("hidden");
  }
});
