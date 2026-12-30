/* global Zotero, Services, IOUtils, PathUtils, ChromeUtils, Cc, Ci */
const PLUGIN_ID = "paper-reading-log@local.invalid";
let dataPath;
let overviewHTML;
const HTML_NS = "http://www.w3.org/1999/xhtml";
let paneID;
let bridge;
let overviewURL;
let state;
let writeQueue = Promise.resolve();
const panels = new Map();

function uuid() {
  return Services.uuid.generateUUID().toString().slice(1, -1);
}

function names(values) {
  const unique = new Map();
  for (const input of values ?? []) {
    if (typeof input !== "string") continue;
    const name = input.trim();
    if (name && !unique.has(name.toLowerCase())) unique.set(name.toLowerCase(), name);
  }
  return [...unique.values()];
}

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

function timestamp(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString() : null;
}

function formatTime(value) {
  const time = timestamp(value);
  return time
    ? new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" }).format(new Date(time))
    : "未记录";
}

function notes(input) {
  return {
    title: text(input.title),
    authors: text(input.authors),
    year: text(input.year),
    doi: text(input.doi),
    question: text(input.question),
    method: text(input.method),
    critique: text(input.critique),
    benchmarks: names(Array.isArray(input.benchmarks)
      ? input.benchmarks : text(input.benchmark).split(/\r?\n/)),
  };
}

function titleKey(title) {
  return title.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

function findRecord(ref) {
  const linked = state.papers.find(paper => paper.zoteroKey === ref.zoteroKey);
  if (linked) return linked;
  if (!ref.title) return null;
  const matches = state.papers.filter(paper => !paper.zoteroKey && titleKey(paper.title) === titleKey(ref.title));
  return matches.length === 1 ? matches[0] : null;
}

function userError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

async function readState() {
  if (!await IOUtils.exists(dataPath)) return { papers: [], catalog: [] };
  const saved = JSON.parse(await IOUtils.readUTF8(dataPath));
  if (!Array.isArray(saved.papers) || !Array.isArray(saved.catalog)) {
    throw new Error("Invalid reading log");
  }
  return saved;
}

function commit(change) {
  const operation = writeQueue.then(async () => {
    if (!state) throw userError("无法读取共享记录，请检查记录文件。", 503);
    const next = JSON.parse(JSON.stringify(await overviewState()));
    change(next);
    next.catalog = names([...next.catalog, ...next.papers.flatMap(paper => paper.benchmarks)]);
    await IOUtils.writeUTF8(dataPath, JSON.stringify(next, null, 2) + "\n", {
      tmpPath: dataPath + ".tmp",
    });
    state = next;
    for (const panel of panels.values()) {
      if (!panel.editing && panel.root.isConnected) {
        try { showPanel(panel); } catch (error) { Zotero.logError(error); }
      }
    }
    return state;
  });
  writeQueue = operation.catch(() => {});
  return operation;
}

function saveRecord(input, version, ref = null) {
  return commit(next => {
    const index = input.id ? next.papers.findIndex(paper => paper.id === input.id) : -1;
    const existing = next.papers[index];
    if ((input.id && !existing) || (existing && version !== existing.version)) {
      throw userError("这篇记录已在另一处更新，请重新打开编辑。", 409);
    }
    if (ref && next.papers.some(paper => paper !== existing && paper.zoteroKey === ref.zoteroKey)) {
      throw userError("当前论文已有记录，请重新打开编辑。", 409);
    }
    const normalized = notes(input);
    const metadata = ref ?? (existing?.zoteroKey ? {
      title: existing.title, authors: existing.authors, year: existing.year, doi: existing.doi,
    } : {});
    const now = new Date().toISOString();
    const record = {
      ...existing,
      ...normalized,
      ...metadata,
      critique: input.critique === undefined ? text(existing?.critique) : normalized.critique,
      id: existing?.id ?? uuid(),
      version: (existing?.version ?? 0) + 1,
      createdAt: existing ? timestamp(existing.createdAt) : now,
      updatedAt: now,
    };
    if (!record.title && !record.method && !record.question && !record.critique && !record.benchmarks.length) {
      throw userError("请至少填写一项内容。");
    }
    if (index < 0) next.papers.push(record);
    else next.papers[index] = record;
  });
}

function deleteRecord(id, version) {
  return commit(next => {
    const index = next.papers.findIndex(paper => paper.id === id);
    if (index < 0 || next.papers[index].version !== version) {
      throw userError("这篇记录已在另一处更新，请刷新页面。", 409);
    }
    next.papers.splice(index, 1);
  });
}

async function importLegacy(data) {
  const incoming = Array.isArray(data) ? data : data?.papers;
  if (!Array.isArray(incoming)) throw userError("请选择由论文阅读记录导出的 JSON 文件。");
  const candidates = await Promise.all(incoming.filter(input => input && typeof input === "object").map(async input => {
    const paper = notes(input);
    const ref = await referenceForRecord(input);
    const matchesSource = ref && (titleKey(ref.title) === titleKey(paper.title) ||
      (ref.doi && ref.doi.toLowerCase() === paper.doi.toLowerCase()));
    return { input, paper, ref: matchesSource ? ref : null };
  }));
  return commit(next => {
    if (Array.isArray(data.catalog)) next.catalog.push(...names(data.catalog));
    for (const { input, paper, ref } of candidates) {
      if (!paper.title && !paper.question && !paper.method && !paper.critique && !paper.benchmarks.length) continue;
      const same = next.papers.filter(existing =>
        (ref && existing.zoteroKey === ref.zoteroKey) ||
        ((!ref || !existing.zoteroKey) && titleKey(existing.title) === titleKey(paper.title)));
      if (same.some(existing =>
        existing.question === paper.question && existing.method === paper.method &&
        text(existing.critique) === paper.critique &&
        JSON.stringify(existing.benchmarks) === JSON.stringify(paper.benchmarks))) continue;
      if (same.length === 1 && same[0].zoteroKey && !same[0].question && !same[0].method &&
          !same[0].critique && !same[0].benchmarks.length) {
        Object.assign(same[0], {
          question: paper.question,
          method: paper.method,
          critique: paper.critique,
          benchmarks: paper.benchmarks,
          createdAt: timestamp(input.createdAt) ?? timestamp(same[0].createdAt),
          updatedAt: new Date().toISOString(),
          version: same[0].version + 1,
        });
      } else {
        next.papers.push({
          ...paper,
          ...(ref && !next.papers.some(existing => existing.zoteroKey === ref.zoteroKey) ? ref : {}),
          ...(input.read === true ? { read: true } : {}), id: uuid(), version: 1,
          createdAt: timestamp(input.createdAt), updatedAt: timestamp(input.updatedAt),
        });
      }
    }
  });
}

async function referenceForRecord(paper) {
  const match = /^(\d+):([A-Z0-9]+)$/.exec(paper.zoteroKey ?? "");
  if (!match) return null;
  try {
    const item = await Zotero.Items.getByLibraryAndKeyAsync(Number(match[1]), match[2]);
    return item && !item.deleted ? itemReference(item) : null;
  } catch (error) {
    Zotero.logError(error);
    return null;
  }
}

async function overviewState() {
  const snapshot = state;
  const papers = await Promise.all(snapshot.papers.map(async paper => {
    const reference = await referenceForRecord(paper);
    return reference ? { ...paper, ...reference } : paper;
  }));
  return { ...snapshot, papers };
}

function startBridge() {
  const { HttpServer } = ChromeUtils.importESModule("chrome://remote/content/server/httpd.sys.mjs");
  const { NetUtil } = ChromeUtils.importESModule("resource://gre/modules/NetUtil.sys.mjs");
  const token = uuid();
  bridge = new HttpServer();
  const origin = () => "http://localhost:" + bridge.identity.primaryPort;

  function respond(response, status, type, body) {
    response.setStatusLine("1.1", status, ({
      200: "OK", 400: "Bad Request", 403: "Forbidden", 405: "Method Not Allowed",
      409: "Conflict", 413: "Payload Too Large", 500: "Internal Server Error",
      503: "Service Unavailable",
    })[status] ?? "Error");
    response.setHeader("Content-Type", type, false);
    response.setHeader("Cache-Control", "no-store", false);
    response.setHeader("X-Content-Type-Options", "nosniff", false);
    response.setHeader("Referrer-Policy", "no-referrer", false);
    response.setHeader("Content-Security-Policy",
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'", false);
    const output = Cc["@mozilla.org/intl/converter-output-stream;1"]
      .createInstance(Ci.nsIConverterOutputStream);
    output.init(response.bodyOutputStream, "UTF-8");
    output.writeString(body);
  }

  bridge.registerPathHandler("/papers/", (request, response) => {
    response.processAsync();
    (async () => {
      try {
        if (request.method !== "GET") {
          respond(response, 405, "text/plain; charset=utf-8", "Method not allowed");
          return;
        }
        respond(response, 200, "text/html; charset=utf-8", overviewHTML);
      } catch (error) {
        Zotero.logError(error);
        respond(response, 500, "text/plain; charset=utf-8", "无法打开论文阅读记录 HTML。");
      } finally {
        response.finish();
      }
    })();
  });

  bridge.registerPathHandler("/papers/api", (request, response) => {
    const type = "application/json; charset=utf-8";
    const authorized = request.hasHeader("X-Reading-Log-Token") &&
      request.getHeader("X-Reading-Log-Token") === token &&
      (!request.hasHeader("Origin") || request.getHeader("Origin") === origin());
    if (!authorized) {
      respond(response, 403, type, JSON.stringify({ error: "请从 Zotero 重新打开总览。" }));
      return;
    }
    response.processAsync();
    (async () => {
      try {
        if (!state) throw userError("无法读取共享记录。", 503);
        if (request.method === "POST") {
          if (!request.hasHeader("Content-Type") ||
              request.getHeader("Content-Type").split(";")[0].trim() !== "application/json") {
            throw userError("需要 JSON 请求。");
          }
          const stream = request.bodyInputStream;
          const length = stream.available();
          if (length > 4 * 1024 * 1024) throw userError("记录文件超过 4 MB。", 413);
          const data = JSON.parse(NetUtil.readInputStreamToString(stream, length, { charset: "UTF-8" }));
          switch (data.action) {
            case "save": await saveRecord(data.paper, data.version); break;
            case "delete": await deleteRecord(data.id, data.version); break;
            case "import": await importLegacy(data.records); break;
            default: throw userError("未知操作。");
          }
        } else if (request.method !== "GET") {
          throw userError("不支持此请求。", 405);
        }
        respond(response, 200, type, JSON.stringify(await overviewState()));
      } catch (error) {
        if (!error.status) Zotero.logError(error);
        respond(response, error.status ?? 500, type, JSON.stringify({
          error: error.status ? error.message : "无法完成操作，请检查 Zotero 或本机记录文件。",
        }));
      } finally {
        response.finish();
      }
    })();
  });

  bridge.start(-1);
  overviewURL = origin() + "/papers/#" + token;
}

function collectionNames(item) {
  const output = [];
  for (const id of item.getCollections()) {
    let collection = Zotero.Collections.get(id);
    const path = [];
    while (collection && !collection.deleted) {
      path.unshift(collection.name);
      collection = collection.parentID ? Zotero.Collections.get(collection.parentID) : null;
    }
    if (path.length) output.push(path);
  }
  return output;
}

function itemReference(item) {
  const parent = item?.parentItem ?? item;
  if (!parent || !(parent.isRegularItem() || parent.isAttachment())) return null;
  const field = name => text(parent.getField(name));
  const authors = parent.isRegularItem() ? parent.getCreators().map(creator =>
    [creator.firstName, creator.lastName].filter(Boolean).join(" ")).filter(Boolean).join("，") : "";
  const library = Zotero.Libraries.get(parent.libraryID);
  const path = library.libraryType === "group" ? "groups/" + library.groupID : "library";
  const rawDate = parent.getField("date", true, true);
  const date = text(Zotero.Date.multipartToSQL(rawDate)).replace(/-00(?=-|$).*/, "");
  return {
    title: field("title") || "未命名论文",
    authors,
    year: field("date").match(/\b\d{4}\b/)?.[0] ?? "",
    publicationDate: /^\d{4}(?:-\d{2}){0,2}$/.test(date) && !date.startsWith("0000") ? date : "",
    collections: collectionNames(parent),
    doi: field("DOI"),
    zoteroKey: parent.libraryID + ":" + parent.key,
    zoteroLink: "zotero://select/" + path + "/items/" + parent.key,
  };
}

function element(parent, name, value) {
  const node = parent.ownerDocument.createElementNS(HTML_NS, name);
  if (value !== undefined) node.textContent = value;
  parent.append(node);
  return node;
}

function action(parent, label, handler) {
  const button = element(parent, "button", label);
  button.type = "button";
  button.addEventListener("click", handler);
  return button;
}

function panelHeader(panel) {
  const { root, ref } = panel;
  root.replaceChildren();
  const actions = element(root, "div");
  actions.style.cssText = "display:flex; flex-wrap:wrap; gap:6px; margin-bottom:8px";
  const open = action(actions, "打开总览", () => Zotero.launchURL(overviewURL));
  open.disabled = !overviewURL;
  const title = element(root, "strong", ref.title);
  title.style.overflowWrap = "anywhere";
  const metadata = [ref.authors, ref.year, ref.doi].filter(Boolean).join(" · ");
  if (metadata) element(root, "div", metadata).style.cssText = "opacity:.8; margin-top:3px";
  return actions;
}

function showPanel(panel) {
  const { root, ref } = panel;
  panel.editing = false;
  const actions = panelHeader(panel);
  if (!state) {
    element(root, "p", "无法读取共享记录。");
    return;
  }
  const paper = findRecord(ref);
  action(actions, paper ? "编辑" : "添加记录", () => editPanel(panel, findRecord(ref)));
  if (!paper) {
    element(root, "p", "这篇论文还没有阅读记录。");
    return;
  }
  const details = element(root, "dl");
  details.style.cssText = "display:grid; gap:3px; margin:8px 0";
  for (const [label, value] of [
    ["研究问题", paper.question],
    ["方法", paper.method], ["锐评", paper.critique], ["Benchmark", paper.benchmarks.join("、")],
    ["首次创建", formatTime(paper.createdAt)], ["最后编辑", formatTime(paper.updatedAt)],
  ]) {
    element(details, "dt", label).style.cssText = "font-weight:600; margin-top:5px";
    element(details, "dd", value || "—").style.cssText = "margin:0; white-space:pre-wrap; overflow-wrap:anywhere";
  }
  if (!paper.zoteroKey) {
    element(root, "p", "已找到同标题的网页记录，保存后会关联到当前 Zotero 条目。");
  }
}

function editPanel(panel, paper) {
  const { root, ref } = panel;
  panel.editing = true;
  panelHeader(panel);
  const form = element(root, "form");
  form.style.cssText = "display:grid; gap:8px; margin-top:8px";
  const textarea = (labelText, value) => {
    const label = element(form, "label", labelText);
    label.style.display = "grid";
    const input = element(label, "textarea");
    input.rows = 3;
    input.value = value ?? "";
    input.style.resize = "vertical";
    return input;
  };
  const question = textarea("研究问题", paper?.question);
  const method = textarea("方法", paper?.method);
  const critique = textarea("锐评", paper?.critique);
  const selection = [...(paper?.benchmarks ?? [])];

  const benchmark = element(form, "div");
  const selected = element(benchmark, "div");
  selected.style.cssText = "display:flex; flex-wrap:wrap; gap:4px; margin-bottom:4px";
  const searchLabel = element(benchmark, "label", "搜索或新建 Benchmark");
  searchLabel.style.display = "grid";
  const search = element(searchLabel, "input");
  search.type = "search";
  search.placeholder = "输入 Benchmark 名称";
  const suggestions = element(benchmark, "div");
  suggestions.style.cssText = "display:flex; flex-wrap:wrap; gap:4px; max-height:10em; overflow:auto";

  function addBenchmark(name) {
    if (!name) return;
    const known = state.catalog.find(item => item.toLowerCase() === name.toLowerCase());
    selection.splice(0, selection.length, ...names([...selection, known ?? name]));
    search.value = "";
    renderBenchmarks();
    search.focus();
  }

  function renderBenchmarks() {
    selected.replaceChildren();
    for (const name of selection) {
      action(selected, name + " ×", () => {
        selection.splice(selection.indexOf(name), 1);
        renderBenchmarks();
        search.focus();
      }).setAttribute("aria-label", "移除 " + name);
    }
    suggestions.replaceChildren();
    const query = search.value.trim();
    const lower = query.toLowerCase();
    const matches = state.catalog.filter(name => name.toLowerCase().includes(lower));
    for (const name of matches.filter(name => !selection.includes(name))) {
      action(suggestions, name, () => addBenchmark(name));
    }
    if (query && !matches.some(name => name.toLowerCase() === lower) &&
        !selection.some(name => name.toLowerCase() === lower)) {
      action(suggestions, "新建 " + query, () => addBenchmark(query));
    }
  }
  search.addEventListener("input", renderBenchmarks);
  search.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      addBenchmark(search.value.trim());
    }
  });
  renderBenchmarks();

  const controls = element(form, "div");
  controls.style.cssText = "display:flex; gap:6px";
  const save = element(controls, "button", "保存");
  save.type = "submit";
  action(controls, "取消", () => showPanel(panel));
  const status = element(form, "div");
  status.setAttribute("role", "status");

  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (save.disabled) return;
    if (search.value.trim()) addBenchmark(search.value.trim());
    save.disabled = true;
    try {
      await saveRecord({
        id: paper?.id, question: question.value, method: method.value, critique: critique.value, benchmarks: selection,
      }, paper?.version, ref);
      if (root.contains(form)) showPanel(panel);
    } catch (error) {
      if (!error.status) Zotero.logError(error);
      status.textContent = error.status ? error.message : "保存失败，请检查本机记录文件后重试。";
    } finally {
      save.disabled = false;
    }
  });
  question.focus();
}

async function startup({ rootURI }) {
  dataPath = PathUtils.join(Zotero.DataDirectory.dir, "notero-reading-log.json");
  try { state = await readState(); } catch (error) { Zotero.logError(error); }
  try {
    overviewHTML = await Zotero.File.getResourceAsync(rootURI + "overview.html");
    startBridge();
  } catch (error) {
    Zotero.logError(error);
  }
  paneID = Zotero.ItemPaneManager.registerSection({
    paneID: "paper-reading-log",
    pluginID: PLUGIN_ID,
    header: { l10nID: "reading-log-header", icon: rootURI + "papers.svg" },
    sidenav: { l10nID: "reading-log-sidenav", icon: rootURI + "papers.svg" },
    onInit: ({ doc }) => doc.defaultView.MozXULElement.insertFTLIfNeeded("reading-log.ftl"),
    onDestroy: ({ body }) => panels.delete(body),
    onItemChange: ({ item, setEnabled }) => setEnabled(Boolean(itemReference(item))),
    onRender: ({ body, item }) => {
      const ref = itemReference(item);
      body.replaceChildren();
      panels.delete(body);
      if (!ref) return;
      const root = element(body, "div");
      root.style.cssText = "display:block; padding:3px 2px 8px; min-width:0; overflow-wrap:anywhere";
      const panel = { root, ref, editing: false };
      panels.set(body, panel);
      showPanel(panel);
    },
  });
}

function shutdown() {
  if (paneID) Zotero.ItemPaneManager.unregisterSection(paneID);
  if (bridge) bridge.stop(() => {});
  panels.clear();
}
