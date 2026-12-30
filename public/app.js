"use strict";

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const ALLOWED_EXTENSIONS = ["pdf", "docx", "xlsx", "pptx", "jpg", "jpeg", "png"];

const EMAIL_KEY = "cms-email";

const ICONS = {
  back: ["M20 12H4", "M10 6l-6 6 6 6"],
  close: ["M6 6l12 12", "M18 6L6 18"],
  file: ["M6 3h8l5 5v13H6z", "M14 3v5h5"],
  download: ["M12 3v12", "M7 10l5 5 5-5", "M4 20h16"],
  upload: ["M12 16V4", "M7 9l5-5 5 5", "M4 20h16"],
  trash: ["M4 7h16", "M9 7V4h6v3", "M6 7l1 13h10l1-13", "M10 11v5", "M14 11v5"],
  share: [
    "M6 9.5a2.5 2.5 0 1 0 0 5a2.5 2.5 0 1 0 0-5",
    "M18 3.5a2.5 2.5 0 1 0 0 5a2.5 2.5 0 1 0 0-5",
    "M18 15.5a2.5 2.5 0 1 0 0 5a2.5 2.5 0 1 0 0-5",
    "M8.2 10.8l7.6-3.6",
    "M8.2 13.2l7.6 3.6",
  ],
  logout: ["M10 4H5v16h5", "M15 8l4 4-4 4", "M19 12H9"],
};

const FALLBACK_MESSAGES = {
  401: "Please log in.",
  403: "This request was blocked because it did not come from this site.",
  404: "Not found. The file may have been deleted or is no longer shared with you.",
  413: "The file is larger than 10 MB.",
  429: "Too many requests. Please wait a few minutes and try again.",
};

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function goToLogin() {
  if (document.body.dataset.page !== "login") window.location.replace("index.html");
}

async function api(path, options = {}) {
  let res;
  try {
    res = await fetch(path, { credentials: "same-origin", ...options });
  } catch {
    throw new ApiError(0, "Could not reach the server. Please check your connection and try again.");
  }

  let body = null;
  if ((res.headers.get("content-type") || "").includes("application/json")) {
    body = await res.json().catch(() => null);
  }

  // there is no "who am I" route, so a 401 anywhere except the login form means the session is gone
  if (res.status === 401) goToLogin();

  if (!res.ok) {
    // Nginx answers 413 with an HTML page, so the status decides when there is no JSON
    const serverMessage = body && typeof body.error === "string" ? body.error : null;
    const fallback = FALLBACK_MESSAGES[res.status] || (res.status >= 500 ? "Something went wrong. Please try again." : "The request failed.");
    throw new ApiError(res.status, serverMessage || fallback);
  }
  return body;
}

function postJson(path, data) {
  return api(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
}

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = String(text);
  if (className) node.className = className;
  return node;
}

function icon(name) {
  const svgNs = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNs, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  for (const d of ICONS[name]) {
    const path = document.createElementNS(svgNs, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

function button(text, className, iconName, onClick) {
  const b = el("button", text, className);
  b.type = "button";
  b.prepend(icon(iconName));
  b.addEventListener("click", onClick);
  return b;
}

function setMessage(target, text, kind = "error") {
  target.textContent = text || "";
  target.className = text ? `message ${kind}` : "message";
}

function errorText(err) {
  return err instanceof ApiError ? err.message : "Something went wrong. Please try again.";
}

async function whileBusy(btn, work) {
  btn.disabled = true;
  try {
    await work();
  } finally {
    btn.disabled = false;
  }
}

function formatSize(bytes) {
  if (bytes === null || bytes === undefined) return "-";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDate(value) {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "-" : d.toLocaleString();
}

function extensionOf(name) {
  return name.includes(".") ? name.split(".").pop().toLowerCase() : "";
}

function showType(node, fileName) {
  const ext = extensionOf(fileName);
  const known = ALLOWED_EXTENSIONS.includes(ext);
  node.textContent = known ? ext.toUpperCase() : "FILE";
  node.className = known ? `type type-${ext}` : "type";
}

function checkChosenFile(input) {
  const file = input.files && input.files[0];
  if (!file) return "Please choose a file to upload.";
  const ext = extensionOf(file.name);
  if (!ALLOWED_EXTENSIONS.includes(ext)) return "Allowed types are pdf, docx, xlsx, pptx, jpg, jpeg and png.";
  if (file.size > MAX_FILE_BYTES) return "The file is larger than 10 MB.";
  if (file.size === 0) return "The file is empty.";
  return null;
}

function showChosenFile(input) {
  const file = input.files[0];
  const name = input.form.querySelector(".picker-name");
  name.textContent = file ? file.name : "No file chosen";
  name.title = file ? file.name : "";
  input.form.querySelector(".picker-clear").hidden = !file;
}

function setupPicker(input) {
  input.addEventListener("change", () => showChosenFile(input));
  input.form.querySelector(".picker-clear").addEventListener("click", () => {
    input.value = "";
    showChosenFile(input);
    input.focus();
  });
}

function fileForm(input) {
  const form = new FormData();
  form.append("file", input.files[0]);
  return form;
}

async function startDownload(fileId, versionNo) {
  const query = versionNo ? `?version=${encodeURIComponent(versionNo)}` : "";
  const data = await api(`/api/files/${encodeURIComponent(fileId)}/download${query}`);
  const url = new URL(data.url);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new ApiError(0, "The download link was not valid.");
  // assign() and not window.open(): after an await the browser may block a new window
  window.location.assign(url.href);
}

function setupHeader() {
  const email = localStorage.getItem(EMAIL_KEY);
  if (email) {
    document.getElementById("user-letter").textContent = email[0].toUpperCase();
    document.getElementById("user-email").textContent = email;
    const chip = document.getElementById("user-chip");
    chip.title = email;
    chip.hidden = false;
  }

  const btn = document.getElementById("logout-btn");
  btn.addEventListener("click", () =>
    whileBusy(btn, async () => {
      try {
        await api("/api/auth/logout", { method: "POST" });
      } catch {
        // already logged out or the server is down, either way go back to the login page
      }
      localStorage.removeItem(EMAIL_KEY);
      window.location.replace("index.html");
    }),
  );
}

function initLogin() {
  const form = document.getElementById("auth-form");
  const email = document.getElementById("email");
  const password = document.getElementById("password");
  const title = document.getElementById("form-title");
  const submit = document.getElementById("submit-btn");
  const hint = document.getElementById("password-hint");
  const switchText = document.getElementById("switch-text");
  const switchBtn = document.getElementById("switch-btn");
  const message = document.getElementById("message");
  let signingUp = false;

  function showMode() {
    title.textContent = signingUp ? "Sign up" : "Log in";
    submit.textContent = signingUp ? "Create account" : "Log in";
    switchText.textContent = signingUp ? "Already have an account?" : "No account yet?";
    switchBtn.textContent = signingUp ? "Log in" : "Sign up";
    password.autocomplete = signingUp ? "new-password" : "current-password";
    hint.hidden = !signingUp;
    setMessage(message, "");
  }

  switchBtn.addEventListener("click", () => {
    signingUp = !signingUp;
    showMode();
  });

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const credentials = { email: email.value.trim(), password: password.value };
    if (credentials.email === "" || credentials.password === "") {
      setMessage(message, "Please enter your email and password.");
      return;
    }
    if (signingUp && (credentials.password.length < 8 || credentials.password.length > 72)) {
      setMessage(message, "Password must be 8 to 72 characters.");
      return;
    }

    whileBusy(submit, async () => {
      try {
        if (signingUp) await postJson("/api/auth/signup", credentials);
        const user = await postJson("/api/auth/login", credentials);
        localStorage.setItem(EMAIL_KEY, user.email);
        window.location.replace("files.html");
      } catch (err) {
        setMessage(message, errorText(err));
      }
    });
  });

  // skip the form if the cookie is still valid
  api("/api/files")
    .then(() => window.location.replace("files.html"))
    .catch(() => {});

  showMode();
}

function initFiles() {
  setupHeader();

  const uploadForm = document.getElementById("upload-form");
  const uploadInput = document.getElementById("upload-input");
  const uploadBtn = document.getElementById("upload-btn");
  const uploadMessage = document.getElementById("upload-message");
  const searchForm = document.getElementById("search-form");
  const searchInput = document.getElementById("search-input");
  const clearSearch = document.getElementById("clear-search");
  const tabs = document.getElementById("tabs");
  const listTitle = document.getElementById("list-title");
  const listMessage = document.getElementById("list-message");
  const rows = document.getElementById("file-rows");
  const emptyText = document.getElementById("empty-text");

  let tab = "mine";
  let searchText = "";

  function fileRow(file, ownerLabel) {
    const tr = el("tr");

    const nameCell = el("td");
    const link = el("a", file.originalName);
    link.href = `file.html?id=${encodeURIComponent(file.id)}`;
    const type = el("span");
    showType(type, file.originalName);
    const name = el("div", null, "file-name");
    name.append(type, link);
    nameCell.append(name);

    tr.addEventListener("click", (event) => {
      if (!event.target.closest("a, .actions")) window.location.assign(link.href);
    });

    const actions = el("td", null, "actions");
    const dl = button("Download", "secondary", "download", () =>
      whileBusy(dl, async () => {
        setMessage(listMessage, "");
        try {
          await startDownload(file.id);
        } catch (err) {
          setMessage(listMessage, errorText(err));
        }
      }),
    );
    actions.append(dl);

    tr.append(
      nameCell,
      el("td", ownerLabel),
      el("td", file.latestVersion ? `v${file.latestVersion}` : "-"),
      el("td", formatSize(file.sizeBytes)),
      el("td", formatDate(file.updatedAt)),
      actions,
    );
    return tr;
  }

  async function loadList() {
    setMessage(listMessage, "");
    tabs.hidden = searchText !== "";
    listTitle.hidden = searchText === "";
    clearSearch.hidden = searchText === "";
    for (const t of tabs.querySelectorAll(".tab")) t.classList.toggle("active", t.dataset.tab === tab);

    let files;
    let empty;
    try {
      if (searchText !== "") {
        files = (await api(`/api/search?q=${encodeURIComponent(searchText)}`)).files;
        empty = "No files match your search.";
      } else if (tab === "mine") {
        files = (await api("/api/files")).files;
        empty = "You have not uploaded any files yet.";
      } else {
        files = (await api("/api/shared")).files;
        empty = "Nothing has been shared with you yet.";
      }
    } catch (err) {
      rows.replaceChildren();
      emptyText.hidden = true;
      setMessage(listMessage, errorText(err));
      return;
    }

    rows.replaceChildren(
      ...files.map((f) => {
        const mine = searchText !== "" ? f.access === "owner" : tab === "mine";
        return fileRow(f, mine ? "You" : f.ownerEmail);
      }),
    );
    emptyText.textContent = empty;
    emptyText.hidden = files.length > 0;
  }

  tabs.addEventListener("click", (event) => {
    const target = event.target.closest(".tab");
    if (!target) return;
    tab = target.dataset.tab;
    loadList();
  });

  searchForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const text = searchInput.value.trim();
    if (text.length > 100) {
      setMessage(listMessage, "Search text must be 1 to 100 characters.");
      return;
    }
    searchText = text;
    loadList();
  });

  clearSearch.addEventListener("click", () => {
    searchInput.value = "";
    searchText = "";
    loadList();
  });

  setupPicker(uploadInput);

  uploadForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const problem = checkChosenFile(uploadInput);
    if (problem) {
      setMessage(uploadMessage, problem);
      return;
    }
    whileBusy(uploadBtn, async () => {
      setMessage(uploadMessage, "Uploading...", "info");
      try {
        const file = await api("/api/files", { method: "POST", body: fileForm(uploadInput) });
        setMessage(uploadMessage, `Uploaded ${file.originalName}.`, "ok");
        uploadForm.reset();
        showChosenFile(uploadInput);
        tab = "mine";
        searchText = "";
        searchInput.value = "";
        await loadList();
      } catch (err) {
        setMessage(uploadMessage, errorText(err));
      }
    });
  });

  loadList();
}

async function initFile() {
  setupHeader();

  const pageMessage = document.getElementById("page-message");
  const fileCard = document.getElementById("file-card");
  const fileName = document.getElementById("file-name");
  const fileMeta = document.getElementById("file-meta");
  const downloadBtn = document.getElementById("download-btn");
  const downloadMessage = document.getElementById("download-message");
  const fileColumns = document.getElementById("file-columns");
  const ownerSide = document.getElementById("owner-side");
  const versionsMessage = document.getElementById("versions-message");
  const versionRows = document.getElementById("version-rows");
  const uploadCard = document.getElementById("upload-card");
  const versionForm = document.getElementById("version-form");
  const versionInput = document.getElementById("version-input");
  const versionBtn = document.getElementById("version-btn");
  const versionMessage = document.getElementById("version-message");
  const shareCard = document.getElementById("share-card");
  const shareForm = document.getElementById("share-form");
  const shareEmail = document.getElementById("share-email");
  const shareMessage = document.getElementById("share-message");
  const shareList = document.getElementById("share-list");
  const shareEmpty = document.getElementById("share-empty");
  const shareCount = document.getElementById("share-count");
  const shareHeading = document.getElementById("share-heading");
  const deleteCard = document.getElementById("delete-card");
  const deleteBtn = document.getElementById("delete-btn");
  const deleteMessage = document.getElementById("delete-message");

  const fileId = new URLSearchParams(window.location.search).get("id") || "";
  const notFound = "File not found. It may have been deleted or is no longer shared with you.";

  // the owner and shared lists say which one this is, without a new API route
  let file;
  let isOwner = false;
  try {
    const [own, shared] = await Promise.all([api("/api/files"), api("/api/shared")]);
    file = own.files.find((f) => f.id === fileId);
    isOwner = file !== undefined;
    if (!file) file = shared.files.find((f) => f.id === fileId);
  } catch (err) {
    setMessage(pageMessage, errorText(err));
    return;
  }
  if (!file) {
    setMessage(pageMessage, notFound);
    return;
  }

  document.title = `CMS Platform - ${file.originalName}`;
  fileName.textContent = file.originalName;
  showType(document.getElementById("file-type"), file.originalName);
  showMeta(file.latestVersion, file.sizeBytes, file.updatedAt);
  fileCard.hidden = false;
  fileColumns.hidden = false;

  function showMeta(versionNo, sizeBytes, updatedAt) {
    fileMeta.replaceChildren(
      el("span", `Owner: ${isOwner ? "You" : file.ownerEmail}`),
      el("span", `Latest version: ${versionNo ? `v${versionNo}` : "-"}`),
      el("span", `Size: ${formatSize(sizeBytes)}`),
      el("span", `Updated: ${formatDate(updatedAt)}`),
    );
  }

  downloadBtn.addEventListener("click", () =>
    whileBusy(downloadBtn, async () => {
      setMessage(downloadMessage, "");
      try {
        await startDownload(fileId);
      } catch (err) {
        setMessage(downloadMessage, errorText(err));
      }
    }),
  );

  async function loadVersions() {
    setMessage(versionsMessage, "");
    let versions;
    try {
      versions = (await api(`/api/files/${encodeURIComponent(fileId)}/versions`)).versions;
    } catch (err) {
      versionRows.replaceChildren();
      setMessage(versionsMessage, err instanceof ApiError && err.status === 404 ? notFound : errorText(err));
      return;
    }

    if (versions.length > 0) showMeta(versions[0].versionNo, versions[0].sizeBytes, versions[0].uploadedAt);

    versionRows.replaceChildren(
      ...versions.map((v, i) => {
        const tr = el("tr");
        const label = el("td", `v${v.versionNo}`);
        if (i === 0) label.append(" ", el("span", "latest", "badge"));

        const actions = el("td", null, "actions");
        const dl = button("Download", "secondary", "download", () =>
          whileBusy(dl, async () => {
            setMessage(versionsMessage, "");
            try {
              await startDownload(fileId, v.versionNo);
            } catch (err) {
              setMessage(versionsMessage, errorText(err));
            }
          }),
        );
        actions.append(dl);

        tr.append(label, el("td", formatSize(v.sizeBytes)), el("td", formatDate(v.uploadedAt)), actions);
        return tr;
      }),
    );
  }

  async function loadShares() {
    let shares;
    try {
      shares = (await api(`/api/files/${encodeURIComponent(fileId)}/shares`)).shares;
    } catch (err) {
      shareList.replaceChildren();
      shareEmpty.hidden = true;
      shareCount.hidden = true;
      shareHeading.hidden = true;
      setMessage(shareMessage, errorText(err));
      return;
    }

    shareList.replaceChildren(
      ...shares.map((s, i) => {
        const li = el("li");
        const remove = button(null, "icon-only", "trash", () =>
          whileBusy(remove, async () => {
            try {
              await api(`/api/files/${encodeURIComponent(fileId)}/shares/${encodeURIComponent(s.userId)}`, { method: "DELETE" });
              setMessage(shareMessage, `Stopped sharing with ${s.email}.`, "ok");
              await loadShares();
            } catch (err) {
              setMessage(shareMessage, errorText(err));
            }
          }),
        );
        remove.title = `Remove access for ${s.email}`;
        remove.setAttribute("aria-label", remove.title);

        const person = el("div", null, "person");
        person.append(el("span", s.email, "person-email"), el("span", "Can view and download", "person-access"));
        li.append(el("span", i + 1, "number"), person, remove);
        return li;
      }),
    );
    shareEmpty.hidden = shares.length > 0;
    shareHeading.hidden = shares.length === 0;
    shareCount.textContent = shares.length === 1 ? "1 person" : `${shares.length} people`;
    shareCount.hidden = false;
  }

  await loadVersions();
  if (!isOwner) return;

  uploadCard.hidden = false;
  ownerSide.hidden = false;
  shareCard.hidden = false;
  deleteCard.hidden = false;
  await loadShares();

  setupPicker(versionInput);

  versionForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const problem = checkChosenFile(versionInput);
    if (problem) {
      setMessage(versionMessage, problem);
      return;
    }
    whileBusy(versionBtn, async () => {
      setMessage(versionMessage, "Uploading...", "info");
      try {
        const result = await api(`/api/files/${encodeURIComponent(fileId)}/versions`, {
          method: "POST",
          body: fileForm(versionInput),
        });
        setMessage(versionMessage, `Uploaded version ${result.versionNo}.`, "ok");
        versionForm.reset();
        showChosenFile(versionInput);
        await loadVersions();
      } catch (err) {
        setMessage(versionMessage, errorText(err));
      }
    });
  });

  shareForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const email = shareEmail.value.trim();
    if (email === "") {
      setMessage(shareMessage, "Please enter the email of the person to share with.");
      return;
    }
    const submit = shareForm.querySelector("button");
    whileBusy(submit, async () => {
      try {
        const result = await postJson(`/api/files/${encodeURIComponent(fileId)}/shares`, { email });
        setMessage(shareMessage, `Shared with ${result.email}.`, "ok");
        shareForm.reset();
        await loadShares();
      } catch (err) {
        setMessage(shareMessage, errorText(err));
      }
    });
  });

  deleteBtn.addEventListener("click", () => {
    if (!window.confirm(`Delete "${file.originalName}" and all of its versions? This cannot be undone.`)) return;
    whileBusy(deleteBtn, async () => {
      setMessage(deleteMessage, "Deleting...", "info");
      try {
        await api(`/api/files/${encodeURIComponent(fileId)}`, { method: "DELETE" });
        window.location.replace("files.html");
      } catch (err) {
        setMessage(deleteMessage, errorText(err));
      }
    });
  });
}

for (const node of document.querySelectorAll("[data-icon]")) node.prepend(icon(node.dataset.icon));

const pages = { login: initLogin, files: initFiles, file: initFile };
const start = pages[document.body.dataset.page];
if (start) start();
